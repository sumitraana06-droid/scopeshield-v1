import { admin, getIdentityConfig } from '@netlify/identity';
import Stripe from 'stripe';
import { json, PREMIUM_ROLE } from '../lib/security.js';

const CHECKOUT_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);

async function findAccount(email) {
  const { url, token } = getIdentityConfig();
  if (!token) throw new Error('Missing Identity operator token');

  const listing = new URL(`${url}/admin/users`);
  listing.searchParams.set('filter', email);
  listing.searchParams.set('per_page', '50');
  const signal = AbortSignal.timeout(8000);

  for (let page = 1; ; page += 1) {
    listing.searchParams.set('page', String(page));
    const response = await fetch(listing, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error('Identity lookup failed');
    const { users } = await response.json();
    const account = users.find(user => user.email?.toLowerCase() === email);
    if (account) return account;
    if (users.length < 50) return null;
  }
}

export default async request => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });

  const secret = Netlify.env.get('STRIPE_WEBHOOK_SECRET');
  if (!secret) return json({ error: 'Webhook is not configured.' }, 503);

  const signature = request.headers.get('stripe-signature');
  if (!signature) return json({ error: 'Missing Stripe signature.' }, 400);

  let event;
  try {
    const body = Buffer.from(await request.arrayBuffer());
    event = Stripe.webhooks.constructEvent(body, signature, secret);
  } catch {
    return json({ error: 'Invalid Stripe event or signature.' }, 400);
  }

  if (!CHECKOUT_EVENTS.has(event.type)) return json({ received: true });
  const session = event.data.object;
  if (session.payment_status !== 'paid') return json({ received: true });

  const allowedLinks = (Netlify.env.get('STRIPE_PREMIUM_PAYMENT_LINK_IDS') ?? '')
    .split(',').map(link => link.trim()).filter(Boolean);
  if (!allowedLinks.length || allowedLinks.some(link => !/^plink_[a-zA-Z0-9]+$/.test(link))) {
    return json({ error: 'Premium payment links are not configured.' }, 503);
  }
  const paymentLink = typeof session.payment_link === 'string' ? session.payment_link : session.payment_link?.id;
  if (!allowedLinks.includes(paymentLink)) return json({ received: true });

  const email = (
    session.customer_details?.email ||
    session.customer_email ||
    ''
  ).trim().toLowerCase();
  if (!email) return json({ error: 'Checkout email unavailable.' }, 422);

  try {
    const match = await findAccount(email);
    if (!match) {
      return json({ received: true, pendingAccount: true });
    }

    const account = await admin.getUser(match.id);
    if (!account.confirmedAt || account.email?.toLowerCase() !== email) {
      return json({ received: true, pendingConfirmation: true });
    }

    const roles = account.roles ?? [];
    if (!roles.includes(PREMIUM_ROLE)) {
      await admin.updateUser(account.id, { app_metadata: { roles: [...roles, PREMIUM_ROLE] } });
    }
    return json({ received: true, upgraded: true });
  } catch {
    return json({ error: 'Could not update premium access.' }, 503);
  }
};