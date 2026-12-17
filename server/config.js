import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

// Locally, settings come from config.env. On AWS, set the same names as real
// environment variables; dotenv never overrides variables that already exist.
dotenv.config({ path: path.join(ROOT, 'config.env'), quiet: true });

const env = process.env;

function databaseUrl() {
  const url = env.DATABASE || '';
  return url.replace('<PASSWORD>', encodeURIComponent(env.DB_PASSWORD || ''));
}

let jwtSecret = env.JWT_SECRET;
if (!jwtSecret) {
  // Derived so sessions survive restarts without another secret to manage.
  // Set JWT_SECRET explicitly in production.
  jwtSecret = crypto
    .createHash('sha256')
    .update(`redactopedia-jwt:${env.DB_PASSWORD || ''}:${env.ADMIN_PASSWORD || ''}`)
    .digest('hex');
}

export const config = {
  port: Number(env.PORT) || 3000,
  isProduction: env.NODE_ENV === 'production',
  databaseUrl: databaseUrl(),
  adminPassword: env.ADMIN_PASSWORD || '',
  jwtSecret,
  donateLink: env.DONATE_LINK || '',
  // When no daily puzzle is scheduled for today, approve one from the queue automatically.
  autoApproveDaily: !/^(false|0|no|off)$/i.test(env.AUTO_APPROVE_DAILY || ''),
  publicUrl: (env.PUBLIC_URL || 'https://www.redactopedia.com').replace(/\/$/, ''),
  googleClientId: env.GOOGLE_CLIENT_ID || '',
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY || '',
    priceId: env.STRIPE_PRICE_ID || '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
  },
  // The calendar day of the daily puzzle rolls over at midnight in this zone.
  timeZone: 'America/New_York',
};
