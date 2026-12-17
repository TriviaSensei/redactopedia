import express from 'express';
import { db } from '../db.js';
import { isPaid, recordDailyFinish, recordDailyStart } from '../auth.js';
import { DailyGame } from '../game/daily.js';
import { ensureTodayPuzzle } from '../game/schedule.js';
import { msUntilNextPuzzle, today } from '../util/time.js';

export const dailyRouter = express.Router();

async function todaysPuzzle() {
  const p = await db.puzzles.findOne({ approved: true, date: today() });
  if (p) return p;
  // Nothing scheduled: approve one from the queue now rather than show an empty day.
  return ensureTodayPuzzle().then(() => db.puzzles.findOne({ approved: true, date: today() }));
}

dailyRouter.get('/daily', async (req, res) => {
  const p = await todaysPuzzle();
  const archiveCount = await db.puzzles.countDocuments({ approved: true, date: { $lt: today() } });
  let result = null;
  if (p && req.user) {
    const r = await db.dailyResults.findOne({ userId: req.user._id, puzzleId: p._id });
    if (r) result = { finished: !!r.completed, score: r.score };
  }
  res.json({
    today: p ? { id: p._id, category: p.category, date: p.date } : null,
    result,
    archiveCount,
    msUntilNext: msUntilNextPuzzle(),
    paid: req.user ? await isPaid(req.user) : false,
  });
});

dailyRouter.get('/archive', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Log in with a paid account to play the archive.' });
  if (!(await isPaid(req.user))) return res.status(402).json({ error: 'The archive is available to paid subscribers.' });
  const puzzles = await db.puzzles
    .find({ approved: true, date: { $lt: today() } }, { projection: { category: 1, date: 1 } })
    .sort({ _id: -1 })
    .toArray();
  const results = await db.dailyResults
    .find({ userId: req.user._id, puzzleId: { $in: puzzles.map((p) => p._id) } })
    .toArray();
  const byId = new Map(results.map((r) => [r.puzzleId, r]));
  res.json({
    puzzles: puzzles.map((p) => {
      const r = byId.get(p._id);
      return {
        id: p._id,
        category: p.category,
        date: p.date,
        status: !r ? 'new' : r.completed ? 'done' : 'started',
        score: r?.completed ? r.score : null,
      };
    }),
  });
});

/** Loads a puzzle the requester may play, or sends an error. */
async function playablePuzzle(req, res) {
  const id = Number(req.params.id);
  const p = Number.isInteger(id) ? await db.puzzles.findOne({ _id: id, approved: true }) : null;
  if (!p || !p.date || p.date > today()) {
    res.status(404).json({ error: 'Puzzle not found.' });
    return null;
  }
  if (p.date < today()) {
    if (!req.user) {
      res.status(401).json({ error: 'Log in with a paid account to play archived puzzles.' });
      return null;
    }
    if (!(await isPaid(req.user))) {
      res.status(402).json({ error: 'Archived puzzles are available to paid subscribers.' });
      return null;
    }
  }
  return p;
}

function cleanActions(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 1000).filter((a) => a && typeof a === 'object' && typeof a.type === 'string');
}

dailyRouter.post('/puzzles/:id/state', async (req, res) => {
  const p = await playablePuzzle(req, res);
  if (!p) return;
  if (req.user) {
    const r = await db.dailyResults.findOne({ userId: req.user._id, puzzleId: p._id });
    return res.json({ view: DailyGame.replay(p, r?.actions).view(), saved: true });
  }
  // Signed-out players keep their action log in the browser; the server replays it.
  const g = DailyGame.replay(p, cleanActions(req.body.actions));
  res.json({ view: g.view(), actions: g.actions, saved: false });
});

const LEADERBOARD_SIZE = 10;

/**
 * Today's leaderboard, shown only to players who have finished today's puzzle.
 * Logged-in players are ranked from their saved result; guests (whose results
 * are not stored) get the rank their replayed score would have.
 * Equal scores share a rank; among them, whoever finished first is listed first.
 */
dailyRouter.post('/puzzles/:id/leaderboard', async (req, res) => {
  const p = await playablePuzzle(req, res);
  if (!p) return;
  if (p.date !== today()) return res.status(404).json({ error: 'Leaderboards are only kept for today\'s puzzle.' });

  let myScore;
  let mine = null;
  if (req.user) {
    mine = await db.dailyResults.findOne({ userId: req.user._id, puzzleId: p._id, completed: true });
    myScore = mine?.score;
  } else {
    const g = DailyGame.replay(p, cleanActions(req.body.actions));
    if (g.finished) myScore = g.finalScore();
  }
  if (typeof myScore !== 'number') return res.status(403).json({ error: 'Finish today\'s puzzle to see the leaderboard.' });

  const done = { puzzleId: p._id, completed: true };
  const [players, better, top] = await Promise.all([
    db.dailyResults.countDocuments(done),
    db.dailyResults.countDocuments({ ...done, score: { $gt: myScore } }),
    db.dailyResults
      .aggregate([
        { $match: done },
        { $sort: { score: -1, completedAt: 1 } },
        { $limit: LEADERBOARD_SIZE },
        { $lookup: { from: 'Users', localField: 'userId', foreignField: '_id', as: 'u' } },
        { $project: { score: 1, userId: 1, u: { $arrayElemAt: ['$u', 0] } } },
      ])
      .toArray(),
  ]);

  // Shared ranks: a score's rank is 1 + the number of strictly higher scores.
  const rankOf = (score) => 1 + top.filter((r) => r.score > score).length;
  const entry = (r) => ({
    rank: rankOf(r.score),
    name: r.u?.displayName || 'Former agent',
    avatar: r.u?.avatar || '',
    score: r.score,
    me: !!mine && String(r.userId) === String(req.user._id),
  });
  const entries = top.map(entry);
  res.json({
    entries,
    me: {
      rank: better + 1,
      score: myScore,
      players: req.user ? players : players + 1, // a guest's own score is not stored
      guest: !req.user,
      listed: entries.some((e) => e.me),
      name: req.user?.displayName || null,
      avatar: req.user?.avatar || null,
    },
  });
});

dailyRouter.post('/puzzles/:id/action', async (req, res) => {
  const p = await playablePuzzle(req, res);
  if (!p) return;
  const action = req.body.action;

  if (!req.user) {
    const g = DailyGame.replay(p, cleanActions(req.body.actions));
    const event = g.apply(action);
    return res.json({ view: g.view(event.ids), event, actions: g.actions, saved: false });
  }

  const existing = await db.dailyResults.findOne({ userId: req.user._id, puzzleId: p._id });
  const g = DailyGame.replay(p, existing?.actions);
  const before = g.actions.length;
  const event = g.apply(action);
  if (g.actions.length !== before) {
    const set = { actions: g.actions };
    if (g.finished) Object.assign(set, { completed: true, completedAt: new Date(), score: g.finalScore() });
    if (!existing) {
      try {
        await db.dailyResults.insertOne({
          userId: req.user._id,
          puzzleId: p._id,
          score: null,
          completed: false,
          startedAt: new Date(),
          ...set,
        });
      } catch (e) {
        if (e.code === 11000) return res.status(409).json({ error: 'This game was updated elsewhere. Reloading.' });
        throw e;
      }
      await recordDailyStart(req.user, p);
    } else {
      // Only apply if nobody else appended in the meantime (e.g. a second tab).
      const upd = await db.dailyResults.updateOne(
        { _id: existing._id, completed: { $ne: true }, actions: { $size: before } },
        { $set: set },
      );
      if (!upd.modifiedCount) return res.status(409).json({ error: 'This game was updated elsewhere. Reloading.' });
    }
    if (g.finished) await recordDailyFinish(req.user._id, p, g.won);
  }
  res.json({ view: g.view(event.ids), event, saved: true });
});
