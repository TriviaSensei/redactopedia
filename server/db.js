import { MongoClient, ObjectId } from 'mongodb';
import { config } from './config.js';

export { ObjectId };

let client;
export const db = {};

/**
 * Collections (names as specified):
 *   Users, Subscriptions, Puzzles, DailyResults
 * Supporting collections:
 *   PuzzleCandidates  - the admin approval queue (not yet numbered puzzles)
 *   RejectedTitles    - rejected Wikipedia titles; a TTL index drops each after ~6 months
 *   HeadToHeadGames   - finished head-to-head game records
 *   Counters          - integer sequences (puzzle numbers)
 */
export async function connectDb() {
  if (!config.databaseUrl) throw new Error('DATABASE is not set in config.env');
  client = new MongoClient(config.databaseUrl);
  await client.connect();
  const d = client.db(); // database name comes from the connection string
  db.client = client;
  db.users = d.collection('Users');
  db.subscriptions = d.collection('Subscriptions');
  db.puzzles = d.collection('Puzzles'); // daily puzzles: _id is the daily number
  db.h2hPuzzles = d.collection('HeadToHeadPuzzles'); // the separate head-to-head (and future free-play) group
  db.dailyResults = d.collection('DailyResults');
  db.candidates = d.collection('PuzzleCandidates');
  db.rejected = d.collection('RejectedTitles');
  db.h2hGames = d.collection('HeadToHeadGames');
  db.counters = d.collection('Counters');
  await ensureIndexes();
  return db;
}

async function ensureIndexes() {
  await Promise.all([
    db.users.createIndex({ emailAddress: 1 }, { unique: true }),
    db.users.createIndex({ displayNameLower: 1 }, { unique: true }),
    db.users.createIndex(
      { subscriptionId: 1 },
      { unique: true, partialFilterExpression: { subscriptionId: { $type: 'objectId' } } },
    ),
    db.users.createIndex({ googleId: 1 }, { unique: true, partialFilterExpression: { googleId: { $type: 'string' } } }),
    db.subscriptions.createIndex({ userId: 1 }, { unique: true }),
    db.subscriptions.createIndex({ subscriptionId: 1 }),
    db.puzzles.createIndex({ date: 1 }),
    db.puzzles.createIndex({ approved: 1, category: 1 }),
    db.puzzles.createIndex({ titleLower: 1 }),
    db.h2hPuzzles.createIndex({ approved: 1, category: 1 }),
    db.h2hPuzzles.createIndex({ titleLower: 1 }),
    db.dailyResults.createIndex({ userId: 1, puzzleId: 1 }, { unique: true }),
    db.dailyResults.createIndex({ puzzleId: 1 }),
    db.dailyResults.createIndex({ puzzleId: 1, completed: 1, score: -1, completedAt: 1 }), // leaderboards
    db.candidates.createIndex({ titleLower: 1 }, { unique: true }),
    db.rejected.createIndex({ titleLower: 1 }),
    db.rejected.createIndex({ rejectedDate: 1 }, { expireAfterSeconds: 183 * 24 * 3600 }),
    db.h2hGames.createIndex({ 'players.userId': 1, finishedAt: -1 }),
    db.h2hGames.createIndex({ 'players.identity': 1, finishedAt: -1 }), // recently played puzzles
  ]);
}

/** Atomically returns the next integer in a named sequence (starting at 1). */
export async function nextSequence(name) {
  const res = await db.counters.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  return res.seq;
}

export async function closeDb() {
  await client?.close();
}
