// Uses an in-memory MongoDB. The database URL must be set before anything loads
// server/config.js, so the server modules are imported dynamically below.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.DATABASE = `${mongo.getUri()}redactopedia_sched`;
const { config } = await import('../server/config.js');
if (!/^mongodb:\/\/127\.0\.0\.1:/.test(config.databaseUrl)) throw new Error('Refusing to run: not the in-memory test database.');
const dbModule = await import('../server/db.js');
await dbModule.connectDb();
const { db } = dbModule;
const schedule = await import('../server/game/schedule.js');
const time = await import('../server/util/time.js');
const { arrangeOrder, clashes } = schedule;

const cats = (list) => list.map((p) => p.category).join('');
const items = (s) => [...s].map((category, i) => ({ id: i, category }));

test('arrangeOrder: no repeats, minimal changes, respects the previous day', () => {
  assert.equal(cats(arrangeOrder(items('ABCD'), 'X')), 'ABCD', 'already fine: unchanged');
  assert.equal(cats(arrangeOrder(items('AABC'), 'X')), 'ABAC');
  assert.equal(cats(arrangeOrder(items('ABC'), 'A')), 'BAC', 'first day differs from today');
  const tricky = arrangeOrder(items('AAABBC'), 'A');
  assert.equal(clashes(tricky, 'A'), 0);
  assert.equal(tricky.length, 6);
  // Impossible (too many As): best effort, nothing lost.
  const imp = arrangeOrder(items('AAAB'), null);
  assert.equal(imp.length, 4);
  assert.equal(clashes(imp), 1);
});

after(async () => {
  await dbModule.closeDb();
  await mongo.stop();
});

const puzzle = (id, date, category, title = `P${id}`) => ({
  _id: id, date, category, title, titleLower: title.toLowerCase(), text: `${title} text.`, approved: true,
  overrides: { forceRedact: [], forceReveal: [] }, approvedAt: new Date(id), updatedAt: new Date(),
});

test('rearrangeSchedule keeps ids and dates paired, never touches today', async () => {
  const t = time.today();
  const d = (n) => time.addDays(t, n);
  await db.puzzles.insertMany([
    puzzle(1, d(-1), 'Arts'),
    puzzle(2, d(0), 'Arts'), // today: stays even though it repeats yesterday
    puzzle(3, d(1), 'Arts'),
    puzzle(4, d(2), 'History'),
    puzzle(5, d(3), 'History'),
    puzzle(6, d(4), 'Lifestyle'),
  ]);
  await db.counters.insertOne({ _id: 'puzzle', seq: 6 });
  const r = await schedule.rearrangeSchedule();
  const all = await db.puzzles.find({}).sort({ _id: 1 }).toArray();
  assert.deepEqual(all.map((p) => p.title), ['P1', 'P2', 'P4', 'P3', 'P5', 'P6']);
  assert.deepEqual(all.map((p) => p.date), [d(-1), d(0), d(1), d(2), d(3), d(4)]);
  assert.equal(r.clashes, 0);

  // Removing a scheduled puzzle closes the gap and frees the last number.
  await schedule.rearrangeSchedule({ remove: 4 });
  const left = await db.puzzles.find({}).sort({ _id: 1 }).toArray();
  assert.deepEqual(left.map((p) => p._id), [1, 2, 3, 4, 5]);
  assert.equal(clashes(left.slice(2), left[1].category), 0);
  assert.equal((await db.counters.findOne({ _id: 'puzzle' })).seq, 5);
});

test('ensureTodayPuzzle auto-approves a candidate of a different category', async () => {
  await db.puzzles.deleteMany({});
  await db.counters.updateOne({ _id: 'puzzle' }, { $set: { seq: 1 } });
  const t = time.today();
  await db.puzzles.insertOne(puzzle(1, time.addDays(t, -1), 'Arts'));
  await db.candidates.insertMany([
    { title: 'Ballet', titleLower: 'ballet', category: 'Arts', text: 'Ballet text.', createdAt: new Date(1) },
    { title: 'Sushi', titleLower: 'sushi', category: 'Lifestyle', text: 'Sushi text.', createdAt: new Date(2) },
  ]);
  const p = await schedule.ensureTodayPuzzle();
  assert.equal(p.title, 'Sushi');
  assert.equal(p._id, 2);
  assert.equal(p.date, t);
  assert.equal(p.autoApproved, true);
  assert.equal(await db.candidates.countDocuments(), 1);
  assert.equal(await schedule.ensureTodayPuzzle(), null, 'nothing to do once today has a puzzle');
});

test('choosePool keeps about 1 daily for every 3 head-to-head, per category', async () => {
  const { choosePool } = await import('../server/game/pools.js');
  const counts = { daily: {}, h2h: {} };
  const seq = [];
  for (let i = 0; i < 12; i++) {
    const pool = choosePool(counts, 'Arts', 0.25);
    counts[pool].Arts = (counts[pool].Arts || 0) + 1;
    seq.push(pool === 'daily' ? 'D' : 'H');
  }
  assert.equal(counts.daily.Arts, 3);
  assert.equal(counts.h2h.Arts, 9);
  assert.equal(choosePool({ daily: { Arts: 3 }, h2h: { Arts: 9 } }, 'History', 0.25), 'h2h', 'categories are independent');
});

test('planSplit + moveDailyToH2h: released stay daily, schedule closes up', async () => {
  const pools = await import('../server/game/pools.js');
  await db.puzzles.deleteMany({});
  await db.h2hPuzzles.deleteMany({});
  const t = time.today();
  const d = (n) => time.addDays(t, n);
  const cats = ['Arts', 'History', 'Arts', 'History', 'Arts', 'History', 'Arts', 'History', 'Arts', 'History'];
  await db.puzzles.insertMany(cats.map((c, i) => puzzle(i + 1, d(i - 1), c)));
  await db.counters.updateOne({ _id: 'puzzle' }, { $set: { seq: 10 } }, { upsert: true });
  const plan = await pools.planSplit(0.25);
  // 5 per category -> round(1.25) = 1 daily each; #1 (yesterday, Arts) and #2 (today, History) are released and stay.
  assert.deepEqual(plan.map((p) => p._id).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10]);
  const r = await pools.moveDailyToH2h(plan.map((p) => p._id));
  assert.equal(r.moved, 8);
  assert.deepEqual((await db.puzzles.find({}).sort({ _id: 1 }).toArray()).map((p) => p._id), [1, 2]);
  assert.equal(await db.h2hPuzzles.countDocuments(), 8);
  assert.equal((await db.counters.findOne({ _id: 'puzzle' })).seq, 2, 'daily numbering continues from #3');
  const back = await pools.moveH2hToDaily((await db.h2hPuzzles.findOne({ category: 'Arts' }))._id);
  assert.equal(back.puzzle._id, 3);
  assert.equal(back.puzzle.date, d(1));
  assert.equal(await db.h2hPuzzles.countDocuments(), 7);
});
