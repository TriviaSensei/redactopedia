import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { config } from '../config.js';
import { db, ObjectId } from '../db.js';
import { ADMIN_COOKIE, requireAdmin } from '../auth.js';
import { CATEGORIES } from '../game/categories.js';
import { PuzzleModel } from '../game/puzzle.js';
import { addTitle, fillQueue } from '../generator/wikipedia.js';
import { rearrangeSchedule } from '../game/schedule.js';
import { approveInto, DAILY_SHARE, moveDailyToH2h, moveH2hToDaily, poolCounts } from '../game/pools.js';
import { today } from '../util/time.js';

export const adminRouter = express.Router();
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

adminRouter.post('/login', loginLimiter, (req, res) => {
  if (!config.adminPassword) return res.status(503).json({ error: 'ADMIN_PASSWORD is not configured.' });
  if (!safeEqual(req.body.password || '', config.adminPassword)) {
    return res.status(401).json({ error: 'Wrong password.' });
  }
  const token = jwt.sign({ admin: true }, config.jwtSecret, { expiresIn: '12h' });
  res.cookie(ADMIN_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.isProduction,
    maxAge: 12 * 3600 * 1000,
    path: '/',
  });
  res.json({ ok: true });
});

adminRouter.post('/logout', (_req, res) => {
  res.clearCookie(ADMIN_COOKIE, { path: '/' });
  res.json({ ok: true });
});

adminRouter.use(requireAdmin);

adminRouter.get('/session', (_req, res) => res.json({ ok: true, categories: CATEGORIES }));

function cleanOverrides(o = {}) {
  const list = (v) =>
    (Array.isArray(v) ? v : String(v || '').split(','))
      .map((w) => String(w).trim())
      .filter(Boolean)
      .slice(0, 200);
  const out = { forceRedact: list(o.forceRedact), forceReveal: list(o.forceReveal) };
  // Left out (rather than empty) means "detect important words automatically".
  if (o.important !== undefined && o.important !== null) out.important = list(o.important);
  return out;
}

function editable(body, { title = false } = {}) {
  const out = {};
  // Only queue candidates can be renamed: a released puzzle's saved games depend on its title.
  if (title && typeof body.title === 'string') {
    const t = body.title.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (t) Object.assign(out, { title: t, titleLower: t.toLowerCase() });
  }
  if (typeof body.text === 'string') out.text = body.text.replace(/\r/g, '').trim().slice(0, 4000);
  if (CATEGORIES.includes(body.category)) out.category = body.category;
  if (body.overrides) out.overrides = cleanOverrides(body.overrides);
  return out;
}

/** Shows how a puzzle will start: which words are redacted and which are title words. */
adminRouter.post('/preview', (req, res) => {
  const m = new PuzzleModel({
    title: String(req.body.title || ''),
    text: String(req.body.text || ''),
    overrides: cleanOverrides(req.body.overrides),
  });
  const out = { title: [], text: [] };
  for (const t of m.tokens) {
    if (t.sep !== undefined) out[t.src].push({ s: t.sep });
    else if (t.tag !== undefined) out[t.src].push({ g: t.tag });
    else out[t.src].push({ w: t.word, r: t.redactable ? 1 : 0, t: t.isTitle ? 1 : 0, m: t.isImportant ? 1 : 0 });
  }
  res.json({ ...out, letters: m.totalLetters, important: m.importantWords, autoImportant: m.autoImportant });
});

adminRouter.get('/queue', async (_req, res) => {
  const items = await db.candidates.find({}).sort({ createdAt: 1 }).limit(100).toArray();
  res.json({ items, categories: CATEGORIES });
});

adminRouter.post('/queue/fill', async (req, res) => {
  const count = Math.min(100, Math.max(1, Number(req.body.count) || 20));
  try {
    res.json(await fillQueue(count));
  } catch (e) {
    res.status(502).json({ error: `Could not reach Wikipedia: ${e.message}` });
  }
});

adminRouter.post('/queue/add', async (req, res) => {
  try {
    res.json({ item: await addTitle(String(req.body.title || '').trim(), req.body.category) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

function candidateId(req, res) {
  if (!ObjectId.isValid(req.params.id)) {
    res.status(404).json({ error: 'Not found.' });
    return null;
  }
  return new ObjectId(req.params.id);
}

adminRouter.put('/queue/:id', async (req, res) => {
  const _id = candidateId(req, res);
  if (!_id) return;
  const cand = await db.candidates.findOne({ _id });
  if (!cand) return res.status(404).json({ error: 'Not found.' });
  const set = editable(req.body, { title: true });
  if (set.title && !cand.wikiTitle) set.wikiTitle = cand.title; // candidates queued before renaming existed
  // Remember a hand edit, so re-cutting the queue later leaves this candidate alone.
  const changed = (k) => k in set && JSON.stringify(set[k]) !== JSON.stringify(cand[k]);
  if (['text', 'title', 'overrides'].some(changed)) set.editedAt = new Date();
  try {
    await db.candidates.updateOne({ _id }, { $set: set });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: 'Another candidate already has that title.' });
    throw e;
  }
  res.json({ item: await db.candidates.findOne({ _id }) });
});

/** Where a puzzle ended up after the schedule was rearranged. */
function findMoved(puzzle) {
  return db.puzzles.findOne({ titleLower: puzzle.titleLower, approvedAt: puzzle.approvedAt });
}

adminRouter.post('/queue/:id/approve', async (req, res) => {
  const _id = candidateId(req, res);
  if (!_id) return;
  const cand = await db.candidates.findOne({ _id });
  if (!cand) return res.status(404).json({ error: 'Not found.' });
  // pool: 'auto' (keep the daily / head-to-head split), 'daily' or 'h2h'.
  const result = await approveInto(cand, editable(req.body, { title: true }), req.body.pool);
  res.json({ ...result, counts: await poolCounts() });
});

adminRouter.post('/queue/:id/reject', async (req, res) => {
  const _id = candidateId(req, res);
  if (!_id) return;
  const cand = await db.candidates.findOne({ _id });
  if (!cand) return res.status(404).json({ error: 'Not found.' });
  // RejectedTitles has a TTL index: the entry (and the block) expires after ~6 months.
  // Block the original Wikipedia article, whatever the candidate was renamed to.
  const source = cand.wikiTitle || cand.title;
  await db.rejected.insertOne({ title: source, titleLower: source.toLowerCase(), rejectedDate: new Date() });
  await db.candidates.deleteOne({ _id });
  res.json({ ok: true });
});

adminRouter.get('/puzzles', async (_req, res) => {
  const [items, h2h, counts] = await Promise.all([
    db.puzzles.find({}).sort({ _id: -1 }).limit(500).toArray(),
    db.h2hPuzzles.find({}).sort({ _id: -1 }).limit(1000).toArray(),
    poolCounts(),
  ]);
  res.json({ items, h2h, counts, dailyShare: DAILY_SHARE, today: today(), categories: CATEGORIES });
});

/** Moves an upcoming daily puzzle to the head-to-head group (later days move up). */
adminRouter.post('/puzzles/:id/to-h2h', async (req, res) => {
  const r = await moveDailyToH2h([Number(req.params.id)]);
  if (!r.moved) return res.status(400).json({ error: 'Only upcoming daily puzzles can be moved.' });
  res.json(r);
});

/** Moves a head-to-head puzzle into the daily schedule (placed at the end, then rearranged). */
adminRouter.post('/h2h/:id/to-daily', async (req, res) => {
  const r = await moveH2hToDaily(Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'Not found.' });
  res.json(r);
});

adminRouter.put('/h2h/:id', async (req, res) => {
  const _id = Number(req.params.id);
  const p = await db.h2hPuzzles.findOne({ _id });
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const set = { ...editable(req.body), updatedAt: new Date() };
  if (req.body.approved === false) {
    // Unapproving sends a head-to-head puzzle back to the queue.
    const { _id: _old, pool: _p, approved: _a, approvedAt: _at, updatedAt: _u, fromDaily: _f, ...rest } = { ...p, ...set };
    await db.candidates.insertOne({ ...rest, createdAt: new Date() });
    await db.h2hPuzzles.deleteOne({ _id });
    return res.json({ item: null, returnedToQueue: true });
  }
  await db.h2hPuzzles.updateOne({ _id }, { $set: set });
  res.json({ item: await db.h2hPuzzles.findOne({ _id }) });
});

adminRouter.put('/puzzles/:id', async (req, res) => {
  const _id = Number(req.params.id);
  const p = await db.puzzles.findOne({ _id });
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const set = { ...editable(req.body), updatedAt: new Date() };

  // Unapproving a puzzle that has not run yet sends it back to the queue, and
  // the puzzles after it move up a day so the schedule has no gap.
  if (req.body.approved === false && p.approved && p.date > today()) {
    const { _id: _old, date: _d, approved: _a, approvedAt: _at, updatedAt: _u, ...rest } = { ...p, ...set };
    await db.candidates.insertOne({ ...rest, createdAt: new Date() });
    const schedule = await rearrangeSchedule({ remove: _id });
    return res.json({ item: null, returnedToQueue: true, schedule });
  }

  if (typeof req.body.approved === 'boolean') set.approved = req.body.approved;
  await db.puzzles.updateOne({ _id }, { $set: set });
  const item = await db.puzzles.findOne({ _id });
  // A category change can make two days in a row share a category.
  const schedule = await rearrangeSchedule();
  res.json({ item: (await findMoved(item)) || item, schedule });
});