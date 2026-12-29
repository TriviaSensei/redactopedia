// End-to-end smoke test against an in-memory MongoDB (never touches the real
// database). Needs network access to Wikipedia. Run: node test/smoke.mjs
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as ioc } from 'socket.io-client';

const mongo = await MongoMemoryServer.create();
process.env.DATABASE = `${mongo.getUri()}redactopedia_test`;
process.env.PORT = '3999';
process.env.ADMIN_PASSWORD = 'smoke-admin';
process.env.AUTO_APPROVE_DAILY = 'false'; // the test approves its own puzzles
process.env.GOOGLE_CLIENT_ID = '';
process.env.STRIPE_SECRET_KEY = '';
const BASE = 'http://localhost:3999';

await import('../server/index.js');
await new Promise((r) => setTimeout(r, 300));
const { db } = await import('../server/db.js');
const { today, addDays } = await import('../server/util/time.js');

function client() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(path, body, method = body ? 'POST' : 'GET') {
      const res = await fetch(BASE + path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie },
        body: body ? JSON.stringify(body) : undefined,
      });
      const set = res.headers.getSetCookie();
      for (const c of set) {
        const [pair] = c.split(';');
        const [name] = pair.split('=');
        cookie = [...cookie.split('; ').filter((p) => p && !p.startsWith(`${name}=`)), pair].join('; ');
      }
      const data = await res.json().catch(() => ({}));
      return { status: res.status, ...data };
    },
  };
}

const step = (s) => console.log(`• ${s}`);

// ---- pages (no "#" in the address) ----
step('pages');
const page = (p) => fetch(BASE + p, { headers: { accept: 'text/html' } });
for (const p of ['/', '/daily', '/archive', '/profile', '/h2h', '/puzzle/3', '/daily/']) {
  const r = await page(p);
  assert.equal(r.status, 200, p);
  assert.match(await r.text(), /<script type="module" src="\/js\/app.js">/, `${p} serves the app`);
}
assert.equal((await page('/no-such-page')).status, 404);
assert.match(await (await page('/admin')).text(), /js\/admin.js/, '/admin still serves the admin page');
assert.equal((await page('/js/missing.js')).status, 404, 'missing files are not the app page');
assert.equal((await fetch(`${BASE}/api/nope`)).status, 404);

// ---- admin ----
const admin = client();
assert.equal((await admin.call('/api/admin/queue')).status, 401);
assert.equal((await admin.call('/api/admin/login', { password: 'nope' })).status, 401);
assert.equal((await admin.call('/api/admin/login', { password: 'smoke-admin' })).ok, true);
step('admin login');

const add = await admin.call('/api/admin/queue/add', { title: 'Frida Kahlo', category: 'Arts' });
assert.ok(add.item, JSON.stringify(add));
const add2 = await admin.call('/api/admin/queue/add', { title: 'Taj Mahal', category: 'Geography/Culture' });
assert.ok(add2.item);
step(`added candidates: ${add.item.text.length} and ${add2.item.text.length} chars`);

const fill = await admin.call('/api/admin/queue/fill', { count: 5 });
step(`fill queue: ${fill.message}`);
const q = await admin.call('/api/admin/queue');
assert.ok(q.items.length >= 2);

const prev = await admin.call('/api/admin/preview', { title: 'Frida Kahlo', text: add.item.text, overrides: { forceReveal: ['painter'] } });
const painter = prev.text.find((t) => t.w === 'painter');
assert.equal(painter.r, 0, 'override reveal works');
step('preview + overrides');

const ap1 = await admin.call(`/api/admin/queue/${add.item._id}/approve`, { text: add.item.text, category: 'Arts', pool: 'daily' });
assert.equal(ap1.puzzle._id, 1);
assert.equal(ap1.puzzle.date, today());
const ren = await admin.call(`/api/admin/queue/${add2.item._id}`, { title: '  The  Taj Mahal ' }, 'PUT');
assert.equal(ren.item.title, 'The Taj Mahal');
assert.equal(ren.item.wikiTitle, 'Taj Mahal', 'original Wikipedia title kept');
const ap2 = await admin.call(`/api/admin/queue/${add2.item._id}/approve`, { pool: 'daily' });
assert.equal(ap2.puzzle.title, 'The Taj Mahal');
assert.equal(ap2.puzzle.wikiTitle, 'Taj Mahal');
assert.equal(ap2.puzzle._id, 2);
assert.equal(ap2.puzzle.date, addDays(today(), 1));
step('approve: #1 today, #2 tomorrow (renamed, Wikipedia title kept)');

const other = q.items.find((i) => i.title !== 'Frida Kahlo' && i.title !== 'Taj Mahal');
if (other) {
  await admin.call(`/api/admin/queue/${other._id}`, { title: 'Something else entirely' }, 'PUT');
  await admin.call(`/api/admin/queue/${other._id}/reject`, {});
  assert.equal(await db.rejected.countDocuments(), 1);
  assert.equal((await db.rejected.findOne({})).titleLower, other.title.toLowerCase(), 'rejection blocks the original article');
  step(`rejected "${other.title}"`);
}
// head-to-head group: an explicit h2h approval, and one more so every test category has one
const h2hCand = (await admin.call('/api/admin/queue')).items[0];
const apH = await admin.call(`/api/admin/queue/${h2hCand._id}/approve`, { pool: 'h2h' });
assert.equal(apH.pool, 'h2h');
assert.equal(apH.puzzle._id, 1, 'head-to-head puzzles are numbered separately');
assert.equal(await db.puzzles.countDocuments({ titleLower: h2hCand.titleLower }), 0, 'not a daily puzzle');
const lists = await admin.call('/api/admin/puzzles');
assert.equal(lists.h2h.length, 1);
assert.equal(lists.items.length, 2);
step(`approved "${h2hCand.title}" into the head-to-head group`);
// a past puzzle for the archive
await db.puzzles.insertOne({ _id: 99, title: 'Coffee', titleLower: 'coffee', category: 'Lifestyle', text: 'Coffee is a beverage brewed from roasted coffee beans. It is one of the most popular drinks in the world.', date: addDays(today(), -1), approved: true, overrides: {} });

// ---- anonymous daily ----
const anon = client();
const daily = await anon.call('/api/daily');
assert.equal(daily.today.id, 1);
assert.equal(daily.archiveCount, 1);
let st = await anon.call('/api/puzzles/1/state', { actions: [] });
assert.equal(st.view.score, 1000);
assert.ok(!JSON.stringify(st.view).includes('Kahlo'), 'title never leaks while redacted');
let r = await anon.call('/api/puzzles/1/action', { action: { type: 'guess', word: 'qwertyuiop' }, actions: [] });
assert.equal(r.view.score, 998);
r = await anon.call('/api/puzzles/1/action', { action: { type: 'guess', word: 'Frida' }, actions: r.actions });
r = await anon.call('/api/puzzles/1/action', { action: { type: 'guess', word: 'Kahlo' }, actions: r.actions });
assert.ok(r.view.finished && r.view.won);
assert.match(r.view.share, /^Redactopedia #1\n[A-Z][a-z]+ \d{1,2}, \d{4}\n998 points\n🟩{9}🟦\nhttps:\/\//u);
step('anonymous daily solved: 998, share text ok');
const r0 = r;
assert.equal((await anon.call('/api/puzzles/99/state', { actions: [] })).status, 401);
assert.equal((await anon.call('/api/puzzles/2/state', { actions: [] })).status, 404, 'future puzzle hidden');

// ---- accounts ----
const a = client();
let su = await a.call('/api/auth/signup', { email: 'Agent@Example.com', password: 'password123', displayName: 'AgentA' });
assert.equal(su.user.displayName, 'AgentA');
assert.equal((await client().call('/api/auth/signup', { email: 'agent@example.com', password: 'password123', displayName: 'Other' })).status, 409);
assert.equal((await client().call('/api/auth/signup', { email: 'x@example.com', password: 'password123', displayName: 'agenta' })).status, 409);
step('signup + uniqueness');

await a.call('/api/puzzles/1/action', { action: { type: 'reveal', id: st.view.text.find((t) => t.i !== undefined && !t.t).i } });
r = await a.call('/api/puzzles/1/action', { action: { type: 'giveup' } });
assert.ok(r.view.finished && !r.view.won && r.view.score === 0);
let me = (await a.call('/api/me')).user;
assert.equal(me.dailyGamesPlayed, 1);
assert.equal(me.playStreak, 1);
assert.equal(me.dailyGamesWon, 0);
step('logged-in daily: stats recorded');

// ---- daily leaderboard ----
let lb = await a.call('/api/puzzles/1/leaderboard', {});
assert.deepEqual(lb.me, { rank: 1, score: 0, players: 1, guest: false, listed: true, name: 'AgentA', avatar: lb.me.avatar });
assert.equal(lb.entries.length, 1);
assert.equal(lb.entries[0].name, 'AgentA');
assert.equal(lb.entries[0].me, true);
lb = await anon.call('/api/puzzles/1/leaderboard', { actions: r0.actions });
assert.equal(lb.me.rank, 1, 'guest 998 beats AgentA 0');
assert.equal(lb.me.players, 2);
assert.equal(lb.me.guest, true);
assert.equal(lb.entries[0].me, false);
assert.equal((await client().call('/api/puzzles/1/leaderboard', { actions: [] })).status, 403, 'hidden until finished');
step('daily leaderboard: ranks for logged-in player and guest, hidden until played');
assert.equal((await a.call('/api/archive')).status, 402);

// subscription -> archive access
const subId = (await db.subscriptions.insertOne({ userId: (await db.users.findOne({ displayName: 'AgentA' }))._id, subscriptionId: 'sub_test', expirationDate: new Date(Date.now() + 86400000) })).insertedId;
await db.users.updateOne({ displayName: 'AgentA' }, { $set: { subscriptionId: subId } });
const arc = await a.call('/api/archive');
assert.equal(arc.puzzles.length, 1);
r = await a.call('/api/puzzles/99/action', { action: { type: 'guess', word: 'coffee' } });
assert.ok(r.view.won);
me = (await a.call('/api/me')).user;
assert.equal(me.dailyGamesPlayed, 2);
assert.equal(me.dailyGamesWon, 1);
assert.equal(me.subscription.type, 'Paid');
step('archive for paid user');

let nm = await a.call('/api/me/displayName', { displayName: 'AgentAlpha' }, 'PATCH');
assert.equal(nm.user.displayName, 'AgentAlpha');
nm = await a.call('/api/me/displayName', { displayName: 'AgentBeta' }, 'PATCH');
assert.equal(nm.status, 429);
step('display name weekly limit');

const b = client();
await b.call('/api/auth/signup', { email: 'b@example.com', password: 'password123', displayName: 'AgentB' });

// ---- head-to-head ----
function sock(c) {
  const s = ioc(BASE, { extraHeaders: { cookie: c.cookie }, auth: { guestId: Math.random().toString(36).slice(2, 12) } });
  s.states = [];
  s.on('game:state', (v) => v && s.states.push(v));
  return s;
}
const sa = sock(a);
const sb = sock(b);
await new Promise((res) => setTimeout(res, 400));
const created = await sa.emitWithAck('game:create', { isPublic: false, rated: true, mode: 'standard', rounds: 1 });
assert.ok(created.ok, JSON.stringify(created));
const code = sa.states.at(-1).code;
assert.match(code, /^[A-Z]{4}$/);
const joined = await sb.emitWithAck('game:join', { code });
assert.ok(joined.ok, JSON.stringify(joined));
await new Promise((res) => setTimeout(res, 3500));
const view = sa.states.at(-1);
assert.equal(view.status, 'playing');
assert.equal(view.round.phase, 'turn');
step(`h2h started: ${view.players.map((p) => p.name).join(' vs ')}, ${view.round.category}, turn=${view.round.turn}`);
const turnSock = view.round.turn === view.you ? sa : sb;
turnSock.emit('game:guess', { word: 'zzzqqq' });
await new Promise((res) => setTimeout(res, 300));
const after = sa.states.at(-1);
assert.notEqual(after.round.turn, view.round.turn, 'wrong guess passes the turn');
assert.equal(after.players[view.round.turn].strikes, 1);
sb.emit('game:resign');
await new Promise((res) => setTimeout(res, 500));
const fin = sa.states.at(-1);
assert.equal(fin.status, 'finished');
assert.equal(fin.result.winner, 0);
assert.deepEqual(fin.result.ratingChanges, [16, -16]);
me = (await a.call('/api/me')).user;
assert.equal(me.standardELO, 1216);
assert.equal(me.standardWins, 1);
step('h2h: strike, resign, Elo 1216');

// ---- recently played puzzles are avoided ----
const firstGame = await db.h2hGames.findOne({}, { sort: { finishedAt: -1 } });
assert.equal(firstGame.puzzlePool, 'h2h');
assert.ok(firstGame.players.every((p) => p.identity));
const firstPuzzle = await db.h2hPuzzles.findOne({ _id: firstGame.puzzleIds[0] });
await db.h2hPuzzles.insertOne({ ...firstPuzzle, _id: 999, title: 'Coffee', titleLower: 'coffee', wikiTitle: 'Coffee', text: 'Coffee is a beverage brewed from roasted coffee beans. It is one of the most popular drinks in the world.' });
async function quickGame() {
  const before = await db.h2hGames.countDocuments();
  const cr = await sa.emitWithAck('game:create', { isPublic: false, rated: false, mode: 'standard', rounds: 1, categories: [firstPuzzle.category] });
  assert.ok(cr.ok, JSON.stringify(cr));
  const jn = await sb.emitWithAck('game:join', { code: sa.states.at(-1).code });
  assert.ok(jn.ok, JSON.stringify(jn));
  await new Promise((res) => setTimeout(res, 3500));
  assert.equal(sa.states.at(-1).status, 'playing');
  sb.emit('game:resign');
  for (let i = 0; i < 20 && (await db.h2hGames.countDocuments()) === before; i++) await new Promise((res) => setTimeout(res, 100));
  return (await db.h2hGames.findOne({}, { sort: { finishedAt: -1 } })).puzzleIds[0];
}
assert.equal(await quickGame(), 999, 'the puzzle these players saw last time is avoided');
assert.ok([firstPuzzle._id, 999].includes(await quickGame()), 'all seen recently: still gets a puzzle');
step('h2h: avoids puzzles either player played in the last two weeks');

sa.close();
sb.close();
console.log('\nSMOKE TEST PASSED');
await mongo.stop();
process.exit(0);
