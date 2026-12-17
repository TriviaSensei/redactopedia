// Load test: many simulated players at once against a real server process with
// an in-memory MongoDB (never the real database). It measures how quickly moves
// and guesses are answered, and how busy the server is.
//
//   node test/load.mjs                      defaults (about 1,000 connections)
//   node test/load.mjs --h2h=1000 --daily=500 --duration=120
//
// Options (defaults in brackets):
//   --h2h       players in head-to-head games, in pairs              [400]
//   --daily     players solving the daily puzzle at once             [200]
//   --watchers  players sitting on the head-to-head lobby page       [100]
//   --idle      open public games nobody joins (fills the lobby)     [150]
//   --think     average milliseconds a player waits before a move    [3000]
//   --blitz     share of head-to-head games played in blitz mode     [0.25]
//   --duration  seconds to measure after everyone has arrived        [60]
//   --ramp      seconds over which players arrive                    [15]
//   --profile=1 save a CPU profile of the server (open it in Chrome DevTools)
//
// The simulated players run in this process and the server runs in its own,
// like on a real host. On one machine they share the CPU, so the numbers are a
// little pessimistic.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import jwt from 'jsonwebtoken';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as ioc } from 'socket.io-client';
import { CATEGORIES } from '../server/game/categories.js';

// ---------------- settings ----------------

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, Number(v)];
  }),
);
const opt = (name, dflt) => (Number.isFinite(args[name]) ? args[name] : dflt);
const H2H = Math.floor(opt('h2h', 400) / 2) * 2;
const DAILY = opt('daily', 200);
const WATCHERS = opt('watchers', 100);
const IDLE = opt('idle', 150);
const THINK = opt('think', 3000);
const BLITZ = opt('blitz', 0.25);
const DURATION = opt('duration', 60);
const RAMP = opt('ramp', 15);
const LOGGED_IN_DAILY = 0.5; // share of daily players who are logged in (their games are saved)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3998;
const BASE = `http://localhost:${PORT}`;
const JWT_SECRET = 'load-test-secret';
const PROFILE_DIR = path.join(ROOT, 'test', 'profiles');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const think = () => rand(THINK * 0.4, THINK * 1.6);

// ---------------- made-up puzzles ----------------

const BANK = `river mountain castle engine harbor garden village market painter novel season empire
desert island temple bridge forest valley museum theater orchestra symphony canvas sculpture
railway factory cotton silver copper marble granite glacier volcano canyon meadow prairie
festival carnival parade lantern compass telescope microscope formula theorem equation
merchant voyage treaty rebellion monarch senate council republic dynasty colony harvest
recipe kitchen bakery cheese pepper ginger saffron cinnamon olive vineyard orchard
league stadium champion trophy tournament referee goalkeeper sprinter marathon cyclist
studio camera director actor sitcom episode broadcast premiere script soundtrack
journal chapter author poet sonnet ballad legend fable saga epic manuscript library
company founder investor market shares profit brand retail franchise startup
atom molecule planet comet orbit gravity magnet crystal fossil species`
  .split(/\s+/)
  .filter(Boolean);
const TITLE_WORDS = `Velmora Quintar Ostrava Brindle Kestrel Halvard Marrow Solenne Tavish Corvane
Ilsabet Dunmere Penrith Ardent Lorcan Saffiro Emberly Nolwenn Ravelle Thornby`.split(/\s+/);

function article(title) {
  const t = title.split(' ');
  const sentences = [];
  for (let s = 0; s < 9; s++) {
    const words = Array.from({ length: 10 + Math.floor(Math.random() * 6) }, () => pick(BANK));
    if (s % 3 === 0) words.splice(2, 0, pick(t)); // title words appear a few times
    sentences.push(`${words.join(' ')}.`.replace(/^./, (c) => c.toUpperCase()));
  }
  return `${title} is a ${sentences.join(' ')}`;
}
const makeTitle = () => `${pick(TITLE_WORDS)} ${pick(TITLE_WORDS)}`;

// ---------------- statistics ----------------

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN);
function summary(list) {
  const s = [...list].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s.at(-1) ?? NaN };
}
const fmt = (ms) => (Number.isFinite(ms) ? `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms` : '-');

const stats = {
  measuring: false,
  window: { moves: [], daily: [] }, // reset every report
  all: { moves: [], daily: [], delivery: [] }, // steady state only
  probes: [],
  lobbyMsgs: 0,
  lobbyBytes: 0,
  gamesFinished: 0,
  errors: 0,
  errorSamples: new Set(),
};
function error(what) {
  stats.errors++;
  if (stats.errorSamples.size < 8) stats.errorSamples.add(what);
}
function record(kind, ms) {
  stats.window[kind].push(ms);
  if (stats.measuring) stats.all[kind].push(ms);
}

// ---------------- set up a private database and server ----------------

console.log('Starting an in-memory database…');
const mongo = await MongoMemoryServer.create();
const dbUrl = `${mongo.getUri()}redactopedia_load`;
assert.ok(dbUrl.startsWith('mongodb://127.0.0.1:'), 'the load test must only use the in-memory database');
const client = new MongoClient(dbUrl);
await client.connect();
const d = client.db();

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const dailyTitle = 'Velmora Quintar';
await d.collection('Puzzles').insertOne({ _id: 1, title: dailyTitle, titleLower: dailyTitle.toLowerCase(), wikiTitle: dailyTitle, category: 'History', text: article(dailyTitle), date: today, approved: true, overrides: {} });
const h2hDocs = [];
for (const category of CATEGORIES) {
  for (let i = 0; i < 30; i++) {
    const title = makeTitle();
    h2hDocs.push({ _id: h2hDocs.length + 1, title, titleLower: title.toLowerCase(), wikiTitle: title, category, text: article(title), approved: true, pool: 'h2h', overrides: {} });
  }
}
await d.collection('HeadToHeadPuzzles').insertMany(h2hDocs);
await d.collection('Counters').insertMany([{ _id: 'puzzle', seq: 1 }, { _id: 'h2hPuzzle', seq: h2hDocs.length }]);

const userCount = H2H + IDLE + Math.ceil(DAILY * LOGGED_IN_DAILY) * 10;
const users = Array.from({ length: userCount }, (_, i) => ({
  emailAddress: `load${i}@example.com`,
  displayName: `Load${i}`,
  displayNameLower: `load${i}`,
  displayNameLastChanged: null,
  subscriptionId: null,
  createdDate: new Date(),
  dailyGamesPlayed: 0, playStreak: 0, lastPlayDate: null, dailyGamesWon: 0, winStreak: 0, lastWinDate: null,
  standardELO: 1200, blitzELO: 1200,
  standardWins: 0, standardLosses: 0, standardDraws: 0, blitzWins: 0, blitzLosses: 0, blitzDraws: 0,
  avatar: '🦉',
}));
const { insertedIds } = await d.collection('Users').insertMany(users);
const cookies = Object.values(insertedIds).map((id) => `rp_session=${jwt.sign({ uid: String(id) }, JWT_SECRET)}`);
let nextCookie = 0;
const takeCookie = () => cookies[nextCookie++] ?? null;
console.log(`Seeded ${h2hDocs.length} head-to-head puzzles, 1 daily puzzle and ${userCount} users.`);

console.log('Starting the server…');
const server = fork(path.join(ROOT, 'server/index.js'), [], {
  cwd: ROOT,
  execArgv: [
    '--import',
    pathToFileURL(path.join(ROOT, 'test/load-probe.mjs')).href,
    ...(args.profile ? ['--cpu-prof', `--cpu-prof-dir=${PROFILE_DIR}`] : []),
  ],
  env: {
    ...process.env,
    DATABASE: dbUrl,
    DB_PASSWORD: '',
    PORT: String(PORT),
    JWT_SECRET,
    ADMIN_PASSWORD: 'load-admin',
    AUTO_APPROVE_DAILY: 'false',
    GOOGLE_CLIENT_ID: '',
    STRIPE_SECRET_KEY: '',
    NODE_ENV: 'development',
  },
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
server.on('message', (m) => m?.probe && stats.probes.push({ ...m, measuring: stats.measuring }));
// Count real error lines only (the server logs them with console.error).
server.stderr.on('data', (b) => {
  for (const line of String(b).split('\n')) if (/error|fail/i.test(line)) error(`server: ${line.trim()}`);
});
await new Promise((resolve, reject) => {
  server.stdout.on('data', (b) => String(b).includes('listening') && resolve());
  server.on('exit', (code) => reject(new Error(`server exited (${code})`)));
});

// ---------------- simulated players ----------------

let running = true;

function connect(cookie) {
  const s = ioc(BASE, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: cookie ? { cookie } : {},
    auth: { guestId: Math.random().toString(36).slice(2, 14) },
  });
  s.on('connect_error', (e) => error(`socket: ${e.message}`));
  return s;
}

/** A head-to-head player who takes its turns after a human-like pause. */
class H2HPlayer {
  constructor(cookie) {
    this.socket = connect(cookie);
    this.pending = null;
    this.lastKey = '';
    this.timer = null;
    this.guessed = new Set();
    this.round = -1;
    this.done = null;
    this.socket.on('game:state', (v) => this.onState(v));
    // A notice means the move was refused (say, a word already tried): try another.
    this.socket.on('game:notice', () => {
      this.answered();
      if (this.retry) this.later(rand(300, 1000), this.retry);
    });
  }

  answered() {
    if (!this.pending) return;
    record('moves', performance.now() - this.pending);
    this.pending = null;
  }

  send(type, payload) {
    if (!running) return;
    this.pending = performance.now();
    this.socket.emit(`game:${type}`, payload);
  }

  later(ms, fn) {
    clearTimeout(this.timer);
    this.retry = fn;
    this.timer = setTimeout(fn, ms);
  }

  word() {
    const choices = Math.random() < 0.3 ? TITLE_WORDS : BANK;
    for (let i = 0; i < 20; i++) {
      const w = pick(choices);
      if (!this.guessed.has(w)) return this.guessed.add(w), w;
    }
    return pick(BANK) + Math.floor(Math.random() * 1e6); // surely wrong
  }

  onState(v) {
    if (!v) return;
    this.answered();
    if (stats.measuring && v.serverNow) stats.all.delivery.push(Date.now() - v.serverNow);
    if (v.status === 'finished') {
      clearTimeout(this.timer);
      if (this.done) {
        stats.gamesFinished += 0.5; // both players see it
        this.done();
        this.done = null;
      }
      return;
    }
    const r = v.round;
    if (!r) return;
    if (r.index !== this.round) {
      this.round = r.index;
      this.guessed.clear();
    }
    const key = `${r.index}|${r.phase}|${r.turn}|${r.log.length}|${r.buzzer}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    clearTimeout(this.timer);
    this.retry = null;
    const me = v.you;
    if (r.phase === 'over') {
      if (r.ready && !r.ready[me]) this.later(rand(500, 3000), () => this.send('ready', {}));
    } else if (r.kind === 'standard') {
      if (r.phase === 'turn' && r.turn === me) this.later(think(), () => this.send('guess', { word: this.word() }));
      if (r.phase === 'strikeReveal' && r.turn === me) this.later(think() / 2, () => this.send('strikeReveal', { id: null }));
    } else if ((r.phase === 'buzzed' || r.phase === 'finalBuzzed') && r.buzzer === me) {
      this.later(think() / 2, () => this.send('guess', { word: pick(TITLE_WORDS) }));
    } else if ((r.phase === 'running' && r.lockedOut !== me) || (r.phase === 'final' && !r.finalUsed[me])) {
      this.later(think() * 1.5, () => this.send('buzz', {}));
    }
  }

  finished() {
    return new Promise((resolve) => {
      this.done = resolve;
    });
  }
}

/** Two players who play game after game against each other. */
async function playPair() {
  const a = new H2HPlayer(takeCookie());
  const b = new H2HPlayer(takeCookie());
  await sleep(500);
  while (running) {
    const mode = Math.random() < BLITZ ? 'blitz' : 'standard';
    const created = await a.socket.emitWithAck('game:create', { isPublic: true, rated: Math.random() < 0.5, mode, rounds: pick([1, 2, 3]), turnSeconds: 20 }).catch(() => null);
    if (!created?.ok) {
      error(`create: ${created?.error || 'no answer'}`);
      await sleep(3000);
      continue;
    }
    await sleep(rand(500, 2000)); // the game sits in the lobby for a moment
    const both = Promise.all([a.finished(), b.finished()]);
    const joined = await b.socket.emitWithAck('game:join', { id: created.id }).catch(() => null);
    if (!joined?.ok) {
      error(`join: ${joined?.error || 'no answer'}`);
      a.socket.emit('game:leave');
      await sleep(3000);
      continue;
    }
    await Promise.race([both, sleep(15 * 60_000)]);
    await sleep(rand(1000, 4000));
  }
  a.socket.close();
  b.socket.close();
}

/** Hosts an open game nobody joins, so the lobby has plenty to list. */
async function idleHost() {
  const s = connect(takeCookie());
  await sleep(500);
  await s.emitWithAck('game:create', { isPublic: true, rated: false, mode: 'standard', rounds: 3 }).catch(() => error('idle create'));
  while (running) await sleep(1000);
  s.close();
}

/** Sits on the lobby page and counts the updates it is sent. */
async function lobbyWatcher() {
  const s = connect(null);
  s.on('lobby:games', (data) => {
    if (!stats.measuring) return;
    stats.lobbyMsgs++;
    stats.lobbyBytes += JSON.stringify(data).length;
  });
  s.on('connect', () => s.emit('lobby:subscribe'));
  while (running) await sleep(1000);
  s.close();
}

async function post(urlPath, body, cookie) {
  const t = performance.now();
  try {
    const res = await fetch(BASE + urlPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    record('daily', performance.now() - t);
    if (res.status >= 500) error(`${urlPath}: HTTP ${res.status}`);
    return data;
  } catch (e) {
    error(`${urlPath}: ${e.cause?.code || e.message}`);
    return {};
  }
}

/** Solves the daily puzzle by guessing, then looks at the leaderboard and starts over. */
async function dailyPlayer(loggedIn) {
  let cookie = loggedIn ? takeCookie() : null;
  while (running) {
    let actions = [];
    const tried = new Set();
    for (let n = 0; running && n < 30; n++) {
      await sleep(think());
      let word = Math.random() < 0.15 ? pick(dailyTitle.split(' ')) : pick(BANK);
      if (tried.has(word)) word = pick(BANK) + n;
      tried.add(word);
      const res = await post('/api/puzzles/1/action', { action: { type: 'guess', word }, actions }, cookie);
      if (res.actions) actions = res.actions;
      if (res.view?.finished) break;
    }
    if (!running) break;
    await post('/api/puzzles/1/action', { action: { type: 'giveup' }, actions }, cookie);
    await post('/api/puzzles/1/leaderboard', { actions }, cookie);
    if (loggedIn) cookie = takeCookie(); // a logged-in player plays the day's puzzle only once
    await sleep(think() * 2);
  }
}

// ---------------- run ----------------

const total = H2H + DAILY + WATCHERS + IDLE;
console.log(
  `\n${total} simulated players: ${H2H} in head-to-head games (${H2H / 2} games at a time), ${DAILY} on the daily puzzle, ` +
    `${WATCHERS} watching the lobby, ${IDLE} waiting in open games.\nA move every ${(THINK / 1000).toFixed(1)} s on average. ` +
    `Arriving over ${RAMP} s, then measuring for ${DURATION} s.\n`,
);

const tasks = [];
const starters = [
  ...Array.from({ length: IDLE }, () => idleHost),
  ...Array.from({ length: WATCHERS }, () => lobbyWatcher),
  ...Array.from({ length: H2H / 2 }, () => playPair),
  ...Array.from({ length: DAILY }, (_, i) => () => dailyPlayer(i < DAILY * LOGGED_IN_DAILY)),
].sort(() => Math.random() - 0.5);
const gap = (RAMP * 1000) / Math.max(1, starters.length);
const started = performance.now();

const reporter = setInterval(() => {
  const m = summary(stats.window.moves);
  const dl = summary(stats.window.daily);
  const recent = stats.probes.slice(-5);
  const loop = Math.max(0, ...recent.map((p) => p.loopP99));
  const busy = recent.reduce((s, p) => s + p.busy, 0) / Math.max(1, recent.length);
  const rss = recent.at(-1)?.rssMb ?? 0;
  const t = Math.round((performance.now() - started) / 1000);
  console.log(
    `${String(t).padStart(4)}s  moves ${String(m.n).padStart(5)} (p95 ${fmt(m.p95)})  ` +
      `daily requests ${String(dl.n).padStart(5)} (p95 ${fmt(dl.p95)})  ` +
      `server: busy ${Math.round(busy)}%, delay p99 ${fmt(loop)}, ${Math.round(rss)} MB${stats.measuring ? '' : '  (arriving)'}`,
  );
  stats.window = { moves: [], daily: [] };
}, 5000);

for (const start of starters) {
  tasks.push(start());
  await sleep(gap);
}
await sleep(2000);
stats.measuring = true;
const measureStart = performance.now();
await sleep(DURATION * 1000);
stats.measuring = false;
const measured = (performance.now() - measureStart) / 1000;
running = false;
clearInterval(reporter);

// ---------------- report ----------------

const moves = summary(stats.all.moves);
const daily = summary(stats.all.daily);
const delivery = summary(stats.all.delivery);
const steady = stats.probes.filter((p) => p.measuring);
const loopP99 = summary(steady.map((p) => p.loopP99));
const loopMax = Math.max(0, ...steady.map((p) => p.loopMax));
const busyAvg = steady.reduce((s, p) => s + p.busy, 0) / Math.max(1, steady.length);
const busyPeak = Math.max(0, ...steady.map((p) => p.busy));
const cpuAvg = steady.reduce((s, p) => s + p.cpu, 0) / Math.max(1, steady.length);
const rssPeak = Math.max(0, ...steady.map((p) => p.rssMb));
const lobbyRate = stats.lobbyMsgs / Math.max(1, WATCHERS) / measured;
const lobbyAvg = stats.lobbyMsgs ? stats.lobbyBytes / stats.lobbyMsgs : 0;

const row = (label, s) => console.log(`  ${label.padEnd(34)} ${String(s.n).padStart(7)}  ${fmt(s.p50).padStart(8)}  ${fmt(s.p95).padStart(8)}  ${fmt(s.p99).padStart(8)}  ${fmt(s.max).padStart(8)}`);
console.log(`\nRESULTS over ${Math.round(measured)} s with ${total} players connected\n`);
console.log(`  ${'Response time'.padEnd(34)} ${'count'.padStart(7)}  ${'median'.padStart(8)}  ${'p95'.padStart(8)}  ${'p99'.padStart(8)}  ${'worst'.padStart(8)}`);
row('Head-to-head move -> new state', moves);
row('Head-to-head state delivery', delivery);
row('Daily puzzle request', daily);
console.log(`\n  Server event-loop delay: p99 per second ${fmt(loopP99.p50)} typical, ${fmt(loopP99.max)} worst; longest stall ${fmt(loopMax)}`);
console.log('    (how late the server is to react; on Windows about 15 ms of this is timer granularity, not load)');
console.log(`  Server busy: ${Math.round(busyAvg)}% of the time on average, ${Math.round(busyPeak)}% in the busiest second (Node runs game code on one core)`);
console.log(`  Server CPU: ${Math.round(cpuAvg)}% of one core, including background threads`);
console.log(`  Server memory: ${Math.round(rssPeak)} MB peak`);
console.log(`  Head-to-head: ${(moves.n / measured).toFixed(1)} moves/s, ${Math.round(stats.gamesFinished)} games finished`);
console.log(`  Daily: ${(daily.n / measured).toFixed(1)} requests/s`);
console.log(`  Lobby: ${lobbyRate.toFixed(2)} updates/s per watcher, ${(lobbyAvg / 1024).toFixed(1)} KB each`);
console.log(`  Errors: ${stats.errors}${stats.errorSamples.size ? ` (${[...stats.errorSamples].join('; ')})` : ''}`);

const ok = moves.p95 < 250 && daily.p95 < 250 && loopP99.max < 100 && busyAvg < 70 && stats.errors === 0;
console.log(
  ok
    ? '\nVERDICT: comfortable. Players would not notice any slowdown at this load.'
    : '\nVERDICT: strained. See the numbers above: a p95 over 250 ms, an event-loop delay over 100 ms, a server busy over 70% or errors mean players would notice.',
);

// Ask the server to exit by itself, so a CPU profile gets written.
const exited = new Promise((r) => server.once('exit', r));
server.send('exit');
await Promise.race([exited, sleep(10_000)]);
server.kill();
if (args.profile) console.log(`\nCPU profile saved in ${PROFILE_DIR}`);
await client.close();
await mongo.stop();
process.exit(0);
