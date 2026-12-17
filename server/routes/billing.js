import express from 'express';
import Stripe from 'stripe';
import { config } from '../config.js';
import { db, ObjectId } from '../db.js';
import { requireUser } from '../auth.js';

/*
 * Paid subscriptions through Stripe Checkout. Needs STRIPE_SECRET_KEY,
 * STRIPE_PRICE_ID (a recurring price) and STRIPE_WEBHOOK_SECRET. Without them
 * the subscribe button reports that subscriptions are not available yet.
 */
const stripe = config.stripe.secretKey ? new Stripe(config.stripe.secretKey) : null;
export const billingEnabled = !!(stripe && config.stripe.priceId);

export const billingRouter = express.Router();

billingRouter.post('/subscribe', requireUser, async (req, res) => {
  if (!billingEnabled) return res.status(501).json({ error: 'Subscriptions are not available yet.' });
  const origin = `${req.protocol}://${req.get('host')}`;
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    line_items: [{ price: config.stripe.priceId, quantity: 1 }],
    customer_email: req.user.emailAddress,
    client_reference_id: String(req.user._id),
    success_url: `${origin}/#/profile?subscribed=1`,
    cancel_url: `${origin}/#/profile`,
  });
  res.json({ url: session.url });
});

billingRouter.post('/portal', requireUser, async (req, res) => {
  if (!billingEnabled) return res.status(501).json({ error: 'Subscriptions are not available yet.' });
  const sub = req.user.subscriptionId ? await db.subscriptions.findOne({ _id: req.user.subscriptionId }) : null;
  if (!sub?.customerId) return res.status(404).json({ error: 'No subscription found.' });
  const portal = await stripe.billingPortal.sessions.create({
    customer: sub.customerId,
    return_url: `${req.protocol}://${req.get('host')}/#/profile`,
  });
  res.json({ url: portal.url });
});

function periodEnd(sub) {
  const end = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
  return end ? new Date(end * 1000) : new Date();
}

async function saveSubscription(userId, stripeSub) {
  const fields = {
    subscriptionId: stripeSub.id,
    customerId: typeof stripeSub.customer === 'string' ? stripeSub.customer : stripeSub.customer?.id,
    status: stripeSub.status,
    expirationDate: periodEnd(stripeSub),
    updatedAt: new Date(),
  };
  // One Subscriptions document per user; re-subscribing updates it in place, so
  // Users.subscriptionId never needs to change once set.
  const doc = await db.subscriptions.findOneAndUpdate(
    { userId },
    { $set: fields, $setOnInsert: { userId, createdAt: new Date() } },
    { upsert: true, returnDocument: 'after' },
  );
  await db.users.updateOne({ _id: userId, subscriptionId: null }, { $set: { subscriptionId: doc._id } });
}

/** Mounted before express.json(): Stripe signs the raw body. */
export const stripeWebhook = [
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    if (!stripe || !config.stripe.webhookSecret) return res.status(501).end();
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], config.stripe.webhookSecret);
    } catch {
      return res.status(400).send('Bad signature');
    }
    const obj = event.data.object;
    if (event.type === 'checkout.session.completed' && obj.mode === 'subscription') {
      if (ObjectId.isValid(obj.client_reference_id)) {
        const sub = await stripe.subscriptions.retrieve(obj.subscription);
        await saveSubscription(new ObjectId(obj.client_reference_id), sub);
      }
    } else if (event.type.startsWith('customer.subscription.')) {
      await db.subscriptions.updateOne(
        { subscriptionId: obj.id },
        { $set: { status: obj.status, expirationDate: periodEnd(obj), updatedAt: new Date() } },
      );
    }
    res.json({ received: true });
  },
];
