import { config } from '../config.js';
import { db, nextSequence } from '../db.js';
import { fillQueue } from '../generator/wikipedia.js';
import { addDays, today } from '../util/time.js';

/*
 * The daily schedule. Puzzle numbers (_id) and dates stay paired - #1 is the
 * first day, #2 the next, and so on - so rearranging the schedule moves a
 * puzzle's *content* between future slots rather than changing ids or dates.
 * Today's and past puzzles are never moved. Rule: two consecutive days never
 * share a category.
 */

/** Can `items` be ordered with no two neighbours sharing a category, the first differing from `prev`? */
function feasible(items, prev) {
  const counts = new Map();
  for (const it of items) counts.set(it.category, (counts.get(it.category) || 0) + 1);
  const n = items.length;
  for (const [cat, c] of counts) {
    if (c > (cat === prev ? Math.floor(n / 2) : Math.ceil(n / 2))) return false;
  }
  return true;
}

/**
 * Reorders puzzles so no two in a row share a category, starting after a day of
 * category `prev`. Keeps the existing order wherever it can: each day takes the
 * earliest puzzle that still leaves a valid arrangement for the rest. If no valid
 * arrangement exists (too many of one category), it does the best it can.
 */
export function arrangeOrder(items, prev = null) {
  const rest = [...items];
  const out = [];
  let last = prev;
  while (rest.length) {
    let pick = -1;
    for (let i = 0; i < rest.length && pick < 0; i++) {
      if (rest[i].category === last) continue;
      if (feasible(rest.filter((_, j) => j !== i), rest[i].category)) pick = i;
    }
    if (pick < 0) pick = Math.max(0, rest.findIndex((r) => r.category !== last));
    out.push(rest.splice(pick, 1)[0]);
    last = out.at(-1).category;
  }
  return out;
}

/** Number of places where two consecutive days share a category. */
export function clashes(list, prev = null) {
  let n = 0;
  let last = prev;
  for (const it of list) {
    if (it.category === last) n++;
    last = it.category;
  }
  return n;
}

async function lastCategoryUpTo(date) {
  const [p] = await db.puzzles.find({ approved: true, date: { $ne: null, $lte: date } }).sort({ date: -1 }).limit(1).toArray();
  return p?.category ?? null;
}

const contentOf = ({ _id, date, ...rest }) => rest;

/**
 * Rearranges future approved puzzles (tomorrow onwards) so the category changes
 * every day. `remove` (one id or a list) drops puzzles from the schedule; later
 * puzzles move up to close the gaps and the freed slots at the end are deleted.
 * Returns { moved, clashes }.
 */
export async function rearrangeSchedule({ remove = null } = {}) {
  const t = today();
  const removed = new Set([].concat(remove ?? []));
  const slots = await db.puzzles.find({ approved: true, date: { $gt: t } }).sort({ date: 1 }).toArray();
  const contents = slots.filter((p) => !removed.has(p._id));
  const order = arrangeOrder(contents, await lastCategoryUpTo(t));
  const ops = [];
  order.forEach((p, i) => {
    const slot = slots[i];
    if (p._id === slot._id) return;
    ops.push({ replaceOne: { filter: { _id: slot._id }, replacement: { ...contentOf(p), date: slot.date, updatedAt: new Date() } } });
  });
  for (const slot of slots.slice(order.length)) ops.push({ deleteOne: { filter: { _id: slot._id } } });
  if (ops.length) await db.puzzles.bulkWrite(ops, { ordered: true });
  // Give back puzzle numbers freed at the end of the schedule.
  const freed = slots.slice(order.length);
  if (freed.length) {
    const top = await db.puzzles.find({}).sort({ _id: -1 }).limit(1).toArray();
    await db.counters.updateOne({ _id: 'puzzle' }, { $set: { seq: top[0]?._id ?? 0 } });
  }
  return { moved: ops.length - freed.length, clashes: clashes(order, await lastCategoryUpTo(t)) };
}

/** Next calendar date with no daily puzzle scheduled (today at the earliest). */
export async function nextOpenDate() {
  const [last] = await db.puzzles.find({ date: { $ne: null } }).sort({ date: -1 }).limit(1).toArray();
  const t = today();
  if (!last || last.date < t) return t;
  return addDays(last.date, 1);
}

/** Turns a queue candidate into the next scheduled daily puzzle. */
export async function approveCandidate(cand, edits = {}, { date, autoApproved = false } = {}) {
  const fields = { ...cand, ...edits };
  const puzzle = {
    _id: await nextSequence('puzzle'),
    category: fields.category,
    title: fields.title,
    titleLower: fields.title.toLowerCase(),
    wikiTitle: fields.wikiTitle || cand.title,
    text: fields.text,
    date: date || (await nextOpenDate()),
    approved: true,
    overrides: fields.overrides || { forceRedact: [], forceReveal: [] },
    approvedAt: new Date(),
    updatedAt: new Date(),
    ...(autoApproved ? { autoApproved: true } : {}),
  };
  await db.puzzles.insertOne(puzzle);
  await db.candidates.deleteOne({ _id: cand._id });
  return puzzle;
}

/** Picks the longest-waiting candidate whose category differs from the neighbouring days. */
async function pickCandidate(avoid) {
  const items = await db.candidates.find({}).sort({ createdAt: 1 }).toArray();
  return items.find((c) => !avoid.includes(c.category)) || items[0] || null;
}

let ensuring = null;
let emptyUntil = 0; // after finding nothing to approve, wait before asking Wikipedia again
/**
 * Makes sure today has a daily puzzle: if none is scheduled, approves one from
 * the queue automatically (filling the queue from Wikipedia first if it is empty).
 */
export function ensureTodayPuzzle() {
  ensuring ||= (async () => {
    const t = today();
    if (await db.puzzles.findOne({ approved: true, date: t })) return null;
    if (!config.autoApproveDaily || Date.now() < emptyUntil) return null;
    const neighbours = [await lastCategoryUpTo(addDays(t, -1))];
    const next = await db.puzzles.findOne({ approved: true, date: addDays(t, 1) });
    if (next) neighbours.push(next.category);
    let cand = await pickCandidate(neighbours);
    if (!cand) {
      try {
        await fillQueue(9);
      } catch (e) {
        console.error('Auto-approve: could not fill the queue from Wikipedia:', e.message);
      }
      cand = await pickCandidate(neighbours);
    }
    if (!cand) {
      console.error(`No daily puzzle for ${t}, and the approval queue is empty.`);
      emptyUntil = Date.now() + 10 * 60 * 1000;
      return null;
    }
    const puzzle = await approveCandidate(cand, {}, { date: t, autoApproved: true });
    console.log(`Auto-approved "${puzzle.title}" (#${puzzle._id}) as the daily puzzle for ${t}.`);
    return puzzle;
  })().finally(() => {
    ensuring = null;
  });
  return ensuring;
}

/** Checks for today's puzzle at startup and just after each midnight (New York time). */
export function startDailyScheduler(msUntilNext) {
  const run = () =>
    ensureTodayPuzzle()
      .then(() => rearrangeSchedule())
      .catch((e) => console.error('Daily puzzle check failed:', e));
  run();
  const loop = () => setTimeout(() => {
    run();
    loop();
  }, msUntilNext() + 5000).unref();
  loop();
}
