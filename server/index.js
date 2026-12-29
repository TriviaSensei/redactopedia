import http from 'node:http';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { Server as SocketServer } from 'socket.io';
import { ROOT, config } from './config.js';
import { connectDb } from './db.js';
import { attachUser, authRouter, meRouter } from './auth.js';
import { dailyRouter } from './routes/daily.js';
import { adminRouter } from './routes/admin.js';
import { billingEnabled, billingRouter, stripeWebhook } from './routes/billing.js';
import { attachLobby, onlineCount } from './h2h/lobby.js';
import { CATEGORIES } from './game/categories.js';
import { rearrangeSchedule, startDailyScheduler } from './game/schedule.js';
import { msUntilNextPuzzle } from './util/time.js';

await connectDb();

const app = express();
app.set('trust proxy', 1); // behind a load balancer on AWS
app.disable('x-powered-by');

app.post('/api/stripe/webhook', ...stripeWebhook);
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());
app.use(attachUser);

app.get('/api/config', (_req, res) => {
  res.json({
    googleClientId: config.googleClientId || null,
    donateLink: config.donateLink || null,
    billingEnabled,
    categories: CATEGORIES,
    online: onlineCount(),
  });
});
app.use('/api/auth', authRouter);
app.use('/api/me', meRouter);
app.use('/api/billing', billingRouter);
app.use('/api/admin', adminRouter);
app.use('/api', dailyRouter);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));

const publicDir = path.join(ROOT, 'public');
app.use(express.static(publicDir, { extensions: ['html'] }));
app.get('/admin', (_req, res) => res.sendFile(path.join(publicDir, 'admin.html')));

// The game's pages (/daily, /puzzle/12, ...) are drawn in the browser by public/js/app.js,
// so each one is served index.html. Keep this list in step with the routes there.
const PAGES = /^\/(?:daily|archive|profile|h2h|puzzle\/\d+)\/?$/;
const indexFile = path.join(publicDir, 'index.html');
app.get(PAGES, (_req, res) => res.sendFile(indexFile));
// Any other page shows the app's "File not found" screen, with a real 404 status.
app.use((req, res, next) => {
  if (req.method !== 'GET' || path.extname(req.path) || !req.accepts('html')) return next();
  res.status(404).sendFile(indexFile);
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong.' });
});

const server = http.createServer(app);
attachLobby(new SocketServer(server));
server.listen(config.port, () => {
  console.log(`Redactopedia listening on http://localhost:${config.port}`);
  rearrangeSchedule()
    .then((r) => r.moved && console.log(`Rearranged the schedule so the category changes every day (${r.moved} puzzles moved).`))
    .catch((e) => console.error('Schedule check failed:', e))
    .finally(() => startDailyScheduler(msUntilNextPuzzle));
});
