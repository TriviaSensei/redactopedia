import crypto from 'node:crypto';
import { db } from '../db.js';
import { SESSION_COOKIE, userIdFromToken } from '../auth.js';
import { CATEGORIES } from '../game/categories.js';
import { Match } from './match.js';
import { eloUpdate } from './elo.js';

const DISCONNECT_FORFEIT_MS = 45_000;
const WAITING_HOST_GRACE_MS = 15_000;
const FINISHED_TTL_MS = 10 * 60_000;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O

const matches = new Map(); // id -> Match
const byIdentity = new Map(); // identity -> match id (active games only)
const sockets = new Map(); // identity -> Set<socket>
let io;

export function onlineCount() {
  return sockets.size;
}

function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function newCode() {
  const used = new Set([...matches.values()].map((m) => m.code));
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
    if (!used.has(code)) return code;
  }
}

const RECENT_MS = 14 * 24 * 3600 * 1000;

/** Head-to-head puzzles either player has played in the last two weeks. */
async function recentlyPlayed(players = []) {
  const identities = players.map((p) => p.identity).filter(Boolean);
  if (!identities.length) return [];
  const games = await db.h2hGames
    .find(
      // Only games recorded with head-to-head puzzle numbers (older records used daily numbers).
      { puzzlePool: 'h2h', 'players.identity': { $in: identities }, finishedAt: { $gte: new Date(Date.now() - RECENT_MS) } },
      { projection: { puzzleIds: 1 } },
    )
    .toArray();
  return [...new Set(games.flatMap((g) => g.puzzleIds || []))];
}

/**
 * Head-to-head uses only its own group of puzzles, never daily puzzles. It avoids
 * puzzles either player has seen in head-to-head in the last two weeks, unless
 * the category has nothing else left.
 */
async function loadPuzzle(category, usedIds, players) {
  const pick = async (exclude) =>
    (await db.h2hPuzzles
      .aggregate([{ $match: { approved: true, category, _id: { $nin: exclude } } }, { $sample: { size: 1 } }])
      .toArray())[0] || null;
  const recent = await recentlyPlayed(players);
  return (recent.length && (await pick([...usedIds, ...recent]))) || pick(usedIds);
}

// Categories change only when the admin approves puzzles, so a short cache saves a
// database query every time a game is created.
const CATEGORY_CACHE_MS = 60_000;
let categoryCache = { at: 0, list: null };
async function availableCategories() {
  if (categoryCache.list && Date.now() - categoryCache.at < CATEGORY_CACHE_MS) return categoryCache.list;
  const cats = await db.h2hPuzzles.distinct('category', { approved: true });
  const list = CATEGORIES.filter((c) => cats.includes(c));
  categoryCache = { at: Date.now(), list };
  return list;
}

/** The lobby shows only the newest open games, so a busy lobby stays small to send. */
export const LOBBY_LIMIT = 100;
const LOBBY_PUSH_MS = 1000; // at most one lobby update a second
const ONLINE_PUSH_MS = 5000; // at most one online-count update every 5 seconds

function lobbyList() {
  const open = [...matches.values()].filter((m) => m.status === 'waiting' && m.isPublic);
  const games = open
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, LOBBY_LIMIT)
    .map((m) => ({
      id: m.id,
      host: { name: m.players[0].name, avatar: m.players[0].avatar, rating: m.players[0].rating, guest: !m.players[0].userId },
      rated: m.rated,
      mode: m.mode,
      turnSeconds: m.mode === 'standard' ? m.turnSeconds : null,
      rounds: m.rounds,
      categories: m.categories,
      createdAt: m.createdAt,
    }));
  return { games, total: open.length };
}

/**
 * Runs `send` at most once per `ms`: the first call after a quiet spell goes out at
 * once, and calls during the wait are merged into one send at the end of it.
 */
function throttled(ms, send) {
  let timer = null;
  let last = 0;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      last = Date.now();
      send();
    }, Math.max(0, last + ms - Date.now()));
  };
}

const pushLobby = throttled(LOBBY_PUSH_MS, () => io.to('lobby').emit('lobby:games', lobbyList()));
const pushOnline = throttled(ONLINE_PUSH_MS, () => io.emit('online', onlineCount()));

function emitTo(identity, event, data) {
  for (const s of sockets.get(identity) || []) s.emit(event, data);
}

const hooks = {
  allCategories: CATEGORIES,
  loadPuzzle,
  broadcast(match) {
    match.players.forEach((p, i) => emitTo(p.identity, 'game:state', match.viewFor(i)));
  },
  finished: saveResult,
};

function hooksFor(match) {
  return { ...hooks, notify: (i, message) => emitTo(match.players[i].identity, 'game:notice', { message }) };
}

async function saveResult(match) {
  for (const p of match.players) {
    if (byIdentity.get(p.identity) === match.id) byIdentity.delete(p.identity);
    clearTimeout(p.forfeitTimer);
  }
  setTimeout(() => matches.delete(match.id), FINISHED_TTL_MS);
  const res = match.result;
  if (res.aborted || match.players.length < 2) return;
  const [a, b] = match.players;
  const scoreA = res.draw ? 0.5 : res.winner === 0 ? 1 : 0;
  const mode = match.mode; // 'standard' | 'blitz'
  const ratingField = `${mode}ELO`;
  const changes = [0, 0];
  if (match.rated && a.userId && b.userId) {
    const [ua, ub] = await Promise.all([db.users.findOne({ _id: a.userId }), db.users.findOne({ _id: b.userId })]);
    const [na, nb] = eloUpdate(ua[ratingField], ub[ratingField], scoreA);
    changes[0] = Math.round(na) - Math.round(ua[ratingField]);
    changes[1] = Math.round(nb) - Math.round(ub[ratingField]);
    await db.users.updateOne({ _id: a.userId }, { $set: { [ratingField]: na } });
    await db.users.updateOne({ _id: b.userId }, { $set: { [ratingField]: nb } });
  }
  for (const [i, p] of match.players.entries()) {
    if (!p.userId) continue;
    const outcome = res.draw ? 'Draws' : res.winner === i ? 'Wins' : 'Losses';
    await db.users.updateOne({ _id: p.userId }, { $inc: { [`${mode}${outcome}`]: 1 } });
  }
  match.result = { ...res, ratingChanges: match.rated ? changes : null };
  await db.h2hGames.insertOne({
    mode,
    rated: match.rated,
    rounds: match.rounds,
    turnSeconds: match.mode === 'standard' ? match.turnSeconds : null,
    puzzlePool: 'h2h', // puzzleIds are HeadToHeadPuzzles ids
    puzzleIds: match.usedPuzzleIds,
    players: match.players.map((p) => ({ userId: p.userId || null, identity: p.identity, name: p.name, score: p.score })),
    result: match.result,
    finishedAt: new Date(),
  });
}

function parseCookie(header) {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore malformed cookie */
    }
  }
  return out;
}

async function identify(socket) {
  const cookies = parseCookie(socket.handshake.headers.cookie || '');
  const uid = userIdFromToken(cookies[SESSION_COOKIE]);
  const user = uid ? await db.users.findOne({ _id: uid }) : null;
  if (user) {
    return {
      identity: `u:${user._id}`,
      userId: user._id,
      name: user.displayName,
      avatar: user.avatar,
      ratings: { standard: Math.round(user.standardELO), blitz: Math.round(user.blitzELO) },
    };
  }
  const auth = socket.handshake.auth || {};
  const guestId = /^[a-z0-9]{8,40}$/i.test(auth.guestId || '') ? auth.guestId : newId();
  return {
    identity: `g:${guestId}`,
    userId: null,
    name: `Guest-${guestId.slice(-4).toUpperCase()}`,
    avatar: '👤',
    ratings: { standard: null, blitz: null },
  };
}

function playerFrom(me, mode) {
  return {
    identity: me.identity,
    userId: me.userId,
    name: me.name,
    avatar: me.avatar,
    rating: me.ratings[mode],
    connected: true,
    score: 0,
    strikes: 0,
  };
}

function activeMatchOf(identity) {
  const id = byIdentity.get(identity);
  const m = id && matches.get(id);
  return m && m.status !== 'finished' ? m : null;
}

export function attachLobby(server) {
  io = server;
  io.on('connection', async (socket) => {
    let me;
    try {
      me = await identify(socket);
    } catch (e) {
      console.error('socket identify failed', e);
      socket.disconnect();
      return;
    }
    if (!sockets.has(me.identity)) sockets.set(me.identity, new Set());
    sockets.get(me.identity).add(socket);
    socket.emit('hello', { name: me.name, guest: !me.userId, ratings: me.ratings, online: onlineCount() });
    pushOnline();

    // Reattach to a game in progress (page reload, new tab).
    const current = activeMatchOf(me.identity);
    if (current) {
      const idx = current.players.findIndex((p) => p.identity === me.identity);
      const pl = current.players[idx];
      if (!pl.connected) {
        pl.connected = true;
        clearTimeout(pl.forfeitTimer);
        clearTimeout(current.hostTimer);
        hooks.broadcast(current);
      } else {
        socket.emit('game:state', current.viewFor(idx));
      }
    }

    const reply = (ack, data) => typeof ack === 'function' && ack(data);
    const guard = (fn) => async (data, ack) => {
      try {
        await fn(data || {}, ack);
      } catch (e) {
        console.error('socket handler error', e);
        reply(ack, { error: 'Something went wrong.' });
      }
    };

    socket.on('lobby:subscribe', () => {
      socket.join('lobby');
      socket.emit('lobby:games', lobbyList());
    });
    socket.on('lobby:unsubscribe', () => socket.leave('lobby'));
    socket.on('game:sync', () => {
      const m = activeMatchOf(me.identity);
      socket.emit('game:state', m ? m.viewFor(m.players.findIndex((p) => p.identity === me.identity)) : null);
    });

    socket.on(
      'game:create',
      guard(async (opts, ack) => {
        if (activeMatchOf(me.identity)) return reply(ack, { error: 'You are already in a game.' });
        const mode = opts.mode === 'blitz' ? 'blitz' : 'standard';
        const rated = !!opts.rated;
        if (rated && !me.userId) return reply(ack, { error: 'Log in to play rated games.' });
        const rounds = Math.min(8, Math.max(1, Math.trunc(Number(opts.rounds) || 3)));
        const available = await availableCategories();
        if (!available.length) return reply(ack, { error: 'No puzzles are available for head-to-head yet.' });
        let categories = available;
        if (!rated && Array.isArray(opts.categories)) {
          categories = available.filter((c) => opts.categories.includes(c));
          if (!categories.length) return reply(ack, { error: 'None of the chosen categories have puzzles yet.' });
        }
        const match = new Match(
          {
            id: newId(),
            code: newCode(),
            isPublic: opts.isPublic !== false,
            rated,
            rounds,
            mode,
            turnSeconds: opts.turnSeconds,
            categories,
            host: playerFrom(me, mode),
          },
          null,
        );
        match.hooks = hooksFor(match);
        matches.set(match.id, match);
        byIdentity.set(me.identity, match.id);
        reply(ack, { ok: true, id: match.id });
        hooks.broadcast(match);
        pushLobby();
      }),
    );

    socket.on(
      'game:join',
      guard(async ({ id, code }, ack) => {
        if (activeMatchOf(me.identity)) return reply(ack, { error: 'You are already in a game.' });
        let match = id ? matches.get(String(id)) : null;
        if (!match && code) {
          const c = String(code).trim().toUpperCase();
          match = [...matches.values()].find((m) => m.code === c && m.status === 'waiting');
        }
        if (!match || match.status !== 'waiting') return reply(ack, { error: 'That game is no longer available.' });
        if (match.players[0].identity === me.identity) return reply(ack, { error: 'You cannot join your own game.' });
        if (match.rated && !me.userId) return reply(ack, { error: 'Log in to play rated games.' });
        match.addPlayer(playerFrom(me, match.mode));
        byIdentity.set(me.identity, match.id);
        reply(ack, { ok: true, id: match.id });
        pushLobby();
        await match.start();
      }),
    );

    socket.on('game:leave', () => {
      const m = activeMatchOf(me.identity);
      if (!m) return;
      if (m.status === 'waiting') {
        cancelWaiting(m);
      } else {
        const idx = m.players.findIndex((p) => p.identity === me.identity);
        m.resign(idx);
      }
    });

    for (const type of ['reveal', 'guess', 'pass', 'strikeReveal', 'buzz', 'resign', 'ready']) {
      socket.on(`game:${type}`, (payload) => {
        const m = activeMatchOf(me.identity);
        if (!m) return socket.emit('game:notice', { message: 'You are not in a game.' });
        const idx = m.players.findIndex((p) => p.identity === me.identity);
        try {
          m.handle(idx, type, payload || {});
        } catch (e) {
          console.error('game action failed', e);
        }
      });
    }

    socket.on('disconnect', () => {
      const set = sockets.get(me.identity);
      set?.delete(socket);
      if (set && set.size === 0) {
        sockets.delete(me.identity);
        const m = activeMatchOf(me.identity);
        if (m) {
          const idx = m.players.findIndex((p) => p.identity === me.identity);
          const pl = m.players[idx];
          pl.connected = false;
          if (m.status === 'waiting') {
            m.hostTimer = setTimeout(() => !pl.connected && cancelWaiting(m), WAITING_HOST_GRACE_MS);
          } else {
            pl.forfeitTimer = setTimeout(() => {
              if (!pl.connected && m.status !== 'finished') m.finish({ winner: 1 - idx, forfeit: idx, disconnected: true });
            }, DISCONNECT_FORFEIT_MS);
            hooks.broadcast(m);
          }
        }
      }
      pushOnline();
    });
  });
}

function cancelWaiting(m) {
  m.status = 'finished';
  m.result = { aborted: 'Game cancelled.' };
  for (const p of m.players) byIdentity.delete(p.identity);
  matches.delete(m.id);
  hooks.broadcast(m);
  pushLobby();
}
