import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config.js';
import { db, nextSequence } from '../db.js';
import { today } from '../util/time.js';
import { approveCandidate, rearrangeSchedule } from './schedule.js';

/*
 * Approved puzzles live in two separate groups:
 *   daily - the Puzzles collection; _id is the daily number, tied to its date
 *   h2h   - the HeadToHeadPuzzles collection, used only by head-to-head
 *           (and possibly free play later); numbered separately, no dates
 * New approvals are split between them so that, within every category, about
 * `dailyShare` (default 1/4) of puzzles are daily and the rest head-to-head.
 */
const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'config', 'generator.json'), 'utf8'));
export const DAILY_SHARE = Number(settings.dailyShare) > 0 && Number(settings.dailyShare) < 1 ? Number(settings.dailyShare) : 0.25;

/**
 * Which group the next puzzle of `category` belongs in. counts: { daily: {cat: n}, h2h: {cat: n} }.
 * Within each category, the daily group gets the puzzle whenever it is below its share.
 */
export function choosePool(counts, category, share = DAILY_SHARE) {
  const d = counts.daily[category] || 0;
  const x = counts.h2h[category] || 0;
  return d < Math.round((d + x + 1) * share) ? 'daily' : 'h2h';
}

async function countBy(coll) {
  const rows = await coll.aggregate([{ $match: { approved: true } }, { $group: { _id: '$category', n: { $sum: 1 } } }]).toArray();
  return Object.fromEntries(rows.map((r) => [r._id, r.n]));
}

export async function poolCounts() {
  const [daily, h2h] = await Promise.all([countBy(db.puzzles), countBy(db.h2hPuzzles)]);
  return { daily, h2h };
}

const contentOf = ({ _id, date, autoApproved, pool, ...rest }) => rest;

/** Adds a puzzle (candidate or former daily puzzle) to the head-to-head group. */
async function insertH2h(fields, extra = {}) {
  const puzzle = {
    _id: await nextSequence('h2hPuzzle'),
    pool: 'h2h',
    category: fields.category,
    title: fields.title,
    titleLower: fields.title.toLowerCase(),
    wikiTitle: fields.wikiTitle || fields.title,
    text: fields.text,
    approved: true,
    overrides: fields.overrides || { forceRedact: [], forceReveal: [] },
    approvedAt: fields.approvedAt || new Date(),
    updatedAt: new Date(),
    ...extra,
  };
  await db.h2hPuzzles.insertOne(puzzle);
  return puzzle;
}

/**
 * Approves a queue candidate into a group: 'daily', 'h2h', or 'auto' (keeps the
 * split). Returns { pool, puzzle, schedule }.
 */
export async function approveInto(cand, edits = {}, pool = 'auto') {
  const fields = { ...cand, ...edits, wikiTitle: cand.wikiTitle || cand.title };
  const chosen = pool === 'daily' || pool === 'h2h' ? pool : choosePool(await poolCounts(), fields.category);
  if (chosen === 'h2h') {
    const puzzle = await insertH2h({ ...fields, approvedAt: new Date() });
    await db.candidates.deleteOne({ _id: cand._id });
    return { pool: 'h2h', puzzle };
  }
  const puzzle = await approveCandidate(cand, edits);
  const schedule = await rearrangeSchedule();
  // The schedule may have moved the new puzzle to another day.
  const placed = (await db.puzzles.findOne({ titleLower: puzzle.titleLower, approvedAt: puzzle.approvedAt })) || puzzle;
  return { pool: 'daily', puzzle: placed, schedule };
}

/** Moves upcoming (not yet released) daily puzzles to the head-to-head group. */
export async function moveDailyToH2h(ids) {
  const docs = await db.puzzles.find({ _id: { $in: ids }, approved: true, date: { $gt: today() } }).toArray();
  for (const d of docs) await insertH2h(contentOf(d), { fromDaily: d._id });
  const schedule = docs.length ? await rearrangeSchedule({ remove: docs.map((d) => d._id) }) : null;
  return { moved: docs.length, schedule };
}

/** Moves a head-to-head puzzle into the daily group, at the end of the schedule. */
export async function moveH2hToDaily(id) {
  const doc = await db.h2hPuzzles.findOne({ _id: id });
  if (!doc) return null;
  const asCandidate = { ...contentOf(doc), _id: null };
  const puzzle = await approveCandidate(asCandidate, {});
  await db.h2hPuzzles.deleteOne({ _id: id });
  const schedule = await rearrangeSchedule();
  const placed = (await db.puzzles.findOne({ titleLower: puzzle.titleLower, approvedAt: puzzle.approvedAt })) || puzzle;
  return { puzzle: placed, schedule };
}

/**
 * Splits the existing daily schedule into the two groups. Released puzzles stay
 * daily. In each category, the earliest upcoming puzzles stay daily until the
 * category reaches its daily share; the rest move to head-to-head.
 */
export async function planSplit(share = DAILY_SHARE) {
  const t = today();
  const daily = await db.puzzles.find({ approved: true, date: { $ne: null } }).sort({ date: 1 }).toArray();
  const h2h = await countBy(db.h2hPuzzles);
  const byCat = new Map();
  for (const p of daily) {
    if (!byCat.has(p.category)) byCat.set(p.category, []);
    byCat.get(p.category).push(p);
  }
  const move = [];
  for (const [cat, list] of byCat) {
    const released = list.filter((p) => p.date <= t).length;
    const total = list.length + (h2h[cat] || 0);
    const keep = Math.max(released, Math.round(total * share));
    move.push(...list.filter((p) => p.date > t).slice(keep - released));
  }
  return move;
}
