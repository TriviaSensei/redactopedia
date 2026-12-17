import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { OAuth2Client } from 'google-auth-library';
import { config } from './config.js';
import { db, ObjectId } from './db.js';
import { today, yesterday } from './util/time.js';

export const SESSION_COOKIE = 'rp_session';
export const ADMIN_COOKIE = 'rp_admin';
export const AVATARS = ['🕵️', '🦉', '🦊', '🐈‍⬛', '🐺', '🦅', '🐙', '🦎', '🐝', '🐢', '🦝', '🐧', '🗝️', '📁', '🔍', '🛰️'];
export const DEFAULT_ELO = 1200;
const NAME_RE = /^[A-Za-z0-9_-]{3,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WEEK_MS = 7 * 24 * 3600 * 1000;

const cookieOpts = (maxAgeMs) => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: config.isProduction,
  maxAge: maxAgeMs,
  path: '/',
});

export function setSession(res, userId) {
  const token = jwt.sign({ uid: String(userId) }, config.jwtSecret, { expiresIn: '60d' });
  res.cookie(SESSION_COOKIE, token, cookieOpts(60 * 24 * 3600 * 1000));
}

/** Reads the user id from a session token, or null. */
export function userIdFromToken(token) {
  if (!token) return null;
  try {
    const { uid } = jwt.verify(token, config.jwtSecret);
    return ObjectId.isValid(uid) ? new ObjectId(uid) : null;
  } catch {
    return null;
  }
}

export function isAdminToken(token) {
  if (!token) return false;
  try {
    return jwt.verify(token, config.jwtSecret).admin === true;
  } catch {
    return false;
  }
}

/** Attaches req.user (or null) from the session cookie. */
export async function attachUser(req, _res, next) {
  try {
    const uid = userIdFromToken(req.cookies?.[SESSION_COOKIE]);
    req.user = uid ? await db.users.findOne({ _id: uid }) : null;
    next();
  } catch (e) {
    next(e);
  }
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  next();
}

export function requireAdmin(req, res, next) {
  if (!isAdminToken(req.cookies?.[ADMIN_COOKIE])) return res.status(401).json({ error: 'Admin login required.' });
  next();
}

export async function subscriptionFor(user) {
  if (!user?.subscriptionId) return null;
  return db.subscriptions.findOne({ _id: user.subscriptionId });
}

export async function isPaid(user) {
  const sub = await subscriptionFor(user);
  return !!sub && sub.expirationDate > new Date();
}

/** Streaks only count if the player kept them going through yesterday. */
function liveStreak(count, lastDate) {
  return lastDate && lastDate >= yesterday() ? count : 0;
}

export async function publicUser(user) {
  if (!user) return null;
  const sub = await subscriptionFor(user);
  const active = !!sub && sub.expirationDate > new Date();
  const nextNameChange = user.displayNameLastChanged
    ? new Date(user.displayNameLastChanged.getTime() + WEEK_MS)
    : null;
  return {
    id: String(user._id),
    emailAddress: user.emailAddress,
    displayName: user.displayName,
    canChangeName: !nextNameChange || nextNameChange <= new Date(),
    nextNameChange,
    avatar: user.avatar,
    createdDate: user.createdDate,
    subscription: {
      type: active ? 'Paid' : 'Free',
      expirationDate: sub?.expirationDate || null,
    },
    dailyGamesPlayed: user.dailyGamesPlayed,
    playStreak: liveStreak(user.playStreak, user.lastPlayDate),
    dailyGamesWon: user.dailyGamesWon,
    winStreak: liveStreak(user.winStreak, user.lastWinDate),
    winPercentage: user.dailyGamesPlayed ? Math.round((100 * user.dailyGamesWon) / user.dailyGamesPlayed) : 0,
    standardELO: Math.round(user.standardELO),
    blitzELO: Math.round(user.blitzELO),
    standardWins: user.standardWins,
    standardLosses: user.standardLosses,
    standardDraws: user.standardDraws,
    blitzWins: user.blitzWins,
    blitzLosses: user.blitzLosses,
    blitzDraws: user.blitzDraws,
  };
}

function newUserDoc({ emailAddress, displayName, passwordHash, googleId }) {
  return {
    emailAddress,
    displayName,
    displayNameLower: displayName.toLowerCase(),
    displayNameLastChanged: null,
    subscriptionId: null,
    createdDate: new Date(),
    dailyGamesPlayed: 0,
    playStreak: 0,
    lastPlayDate: null,
    dailyGamesWon: 0,
    winStreak: 0,
    lastWinDate: null,
    standardELO: DEFAULT_ELO,
    blitzELO: DEFAULT_ELO,
    standardWins: 0,
    standardLosses: 0,
    standardDraws: 0,
    blitzWins: 0,
    blitzLosses: 0,
    blitzDraws: 0,
    avatar: AVATARS[Math.floor(Math.random() * AVATARS.length)],
    ...(passwordHash ? { passwordHash } : {}),
    ...(googleId ? { googleId } : {}),
  };
}

async function uniqueAgentName() {
  for (let i = 0; i < 20; i++) {
    const name = `Agent${Math.floor(1000 + Math.random() * 900000)}`;
    if (!(await db.users.findOne({ displayNameLower: name.toLowerCase() }))) return name;
  }
  throw new Error('Could not pick a display name');
}

const google = config.googleClientId ? new OAuth2Client(config.googleClientId) : null;
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });

export const authRouter = express.Router();

authRouter.post('/signup', authLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const displayName = String(req.body.displayName || '').trim();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid e-mail address.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (!NAME_RE.test(displayName)) {
    return res.status(400).json({ error: 'Display name: 3-20 letters, numbers, _ or -.' });
  }
  if (await db.users.findOne({ emailAddress: email })) {
    return res.status(409).json({ error: 'An account with that e-mail already exists.' });
  }
  if (await db.users.findOne({ displayNameLower: displayName.toLowerCase() })) {
    return res.status(409).json({ error: 'That display name is taken.' });
  }
  const passwordHash = await bcrypt.hash(password, 11);
  try {
    const { insertedId } = await db.users.insertOne(newUserDoc({ emailAddress: email, displayName, passwordHash }));
    setSession(res, insertedId);
    res.json({ user: await publicUser(await db.users.findOne({ _id: insertedId })) });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: 'E-mail or display name already in use.' });
    throw e;
  }
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = await db.users.findOne({ emailAddress: email });
  const ok = user?.passwordHash && (await bcrypt.compare(String(req.body.password || ''), user.passwordHash));
  if (!ok) {
    const hint = user && !user.passwordHash ? ' This account uses Google sign-in.' : '';
    return res.status(401).json({ error: `Incorrect e-mail or password.${hint}` });
  }
  setSession(res, user._id);
  res.json({ user: await publicUser(user) });
});

authRouter.post('/google', authLimiter, async (req, res) => {
  if (!google) return res.status(501).json({ error: 'Google sign-in is not configured.' });
  let payload;
  try {
    const ticket = await google.verifyIdToken({ idToken: String(req.body.credential || ''), audience: config.googleClientId });
    payload = ticket.getPayload();
  } catch {
    return res.status(401).json({ error: 'Google sign-in failed.' });
  }
  if (!payload?.email || !payload.email_verified) return res.status(401).json({ error: 'Google account e-mail is not verified.' });
  const email = payload.email.toLowerCase();
  let user = await db.users.findOne({ $or: [{ googleId: payload.sub }, { emailAddress: email }] });
  if (user && !user.googleId) {
    await db.users.updateOne({ _id: user._id }, { $set: { googleId: payload.sub } });
  }
  if (!user) {
    const { insertedId } = await db.users.insertOne(
      newUserDoc({ emailAddress: email, displayName: await uniqueAgentName(), googleId: payload.sub }),
    );
    user = await db.users.findOne({ _id: insertedId });
  }
  setSession(res, user._id);
  res.json({ user: await publicUser(user) });
});

authRouter.post('/logout', (_req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

export const meRouter = express.Router();

meRouter.get('/', async (req, res) => {
  res.json({ user: await publicUser(req.user), avatars: AVATARS });
});

meRouter.patch('/displayName', requireUser, async (req, res) => {
  const name = String(req.body.displayName || '').trim();
  if (!NAME_RE.test(name)) return res.status(400).json({ error: 'Display name: 3-20 letters, numbers, _ or -.' });
  const u = req.user;
  if (u.displayNameLastChanged && Date.now() - u.displayNameLastChanged.getTime() < WEEK_MS) {
    return res.status(429).json({ error: 'You can change your display name once per week.' });
  }
  if (name === u.displayName) return res.status(400).json({ error: 'That is already your display name.' });
  const taken = await db.users.findOne({ displayNameLower: name.toLowerCase(), _id: { $ne: u._id } });
  if (taken) return res.status(409).json({ error: 'That display name is taken.' });
  try {
    await db.users.updateOne(
      { _id: u._id },
      { $set: { displayName: name, displayNameLower: name.toLowerCase(), displayNameLastChanged: new Date() } },
    );
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: 'That display name is taken.' });
    throw e;
  }
  res.json({ user: await publicUser(await db.users.findOne({ _id: u._id })) });
});

meRouter.patch('/avatar', requireUser, async (req, res) => {
  const avatar = String(req.body.avatar || '');
  if (!AVATARS.includes(avatar)) return res.status(400).json({ error: 'Unknown avatar.' });
  await db.users.updateOne({ _id: req.user._id }, { $set: { avatar } });
  res.json({ user: await publicUser(await db.users.findOne({ _id: req.user._id })) });
});

/** Records the start of a daily puzzle the user has never played. */
export async function recordDailyStart(user, puzzle) {
  const inc = { dailyGamesPlayed: 1 };
  const set = {};
  if (puzzle.date === today()) {
    set.playStreak = user.lastPlayDate === yesterday() ? user.playStreak + 1 : user.lastPlayDate === today() ? user.playStreak : 1;
    set.lastPlayDate = today();
  }
  await db.users.updateOne({ _id: user._id }, { $inc: inc, ...(Object.keys(set).length ? { $set: set } : {}) });
}

/** Records the end of a daily puzzle. */
export async function recordDailyFinish(userId, puzzle, won) {
  const user = await db.users.findOne({ _id: userId });
  const update = {};
  if (won) update.$inc = { dailyGamesWon: 1 };
  if (puzzle.date === today()) {
    if (won) {
      update.$set = {
        winStreak: user.lastWinDate === yesterday() ? user.winStreak + 1 : 1,
        lastWinDate: today(),
      };
    } else {
      update.$set = { winStreak: 0 };
    }
  }
  if (Object.keys(update).length) await db.users.updateOne({ _id: userId }, update);
}
