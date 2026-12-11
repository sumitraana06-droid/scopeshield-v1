import { admin, getIdentityConfig } from '@netlify/identity';
import Stripe from 'stripe';
import { json, PREMIUM_ROLE } from '../lib/security.js';
import {
    PACK_SIZE,
    customerStore,
    eventStore,
    hasActiveSubscription,
    normalizeEmail,
    updateEntitlement,
} from '../lib/entitlements.js';

const CHECKOUT_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);
const SUBSCRIPTION_EVENTS = new Set([
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
]);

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

// Accounts upgraded by the old webhook carry the premium role. Remove it when
// their subscription ends so access stops with the payments.
async function removeLegacyPremiumRole(email) {
    const match = await findAccount(email);
    if (!match) return;
    const account = await admin.getUser(match.id);
    const roles = account.roles ?? [];
    if (roles.includes(PREMIUM_ROLE)) {
        await admin.updateUser(account.id, {
            app_metadata: { roles: roles.filter(role => role !== PREMIUM_ROLE) },
        });
    }
}

async function emailForCustomer(customerId) {
    if (!customerId) return '';
    const stored = await customerStore().get(customerId);
    if (stored) return normalizeEmail(stored);

    // Customers from before this change were never recorded. If a restricted
    // Stripe key is configured, look the email up instead.
    const key = Netlify.env.get('STRIPE_SECRET_KEY');
    if (!key) return '';
    const customer = await new Stripe(key).customers.retrieve(customerId);
    const email = customer && !customer.deleted ? normalizeEmail(customer.email) : '';
    if (email) await customerStore().set(customerId, email);
    return email;
}

async function handleCheckout(session) {
    if (session.payment_status !== 'paid') return { ignored: 'unpaid' };

    const allowedLinks = (Netlify.env.get('STRIPE_PREMIUM_PAYMENT_LINK_IDS') ?? '')
        .split(',').map(link => link.trim()).filter(Boolean);
    if (!allowedLinks.length || allowedLinks.some(link => !/^plink_[a-zA-Z0-9]+$/.test(link))) {
        throw Object.assign(new Error('Premium payment links are not configured.'), { status: 503 });
    }
    const paymentLink = typeof session.payment_link === 'string' ? session.payment_link : session.payment_link?.id;
    if (!allowedLinks.includes(paymentLink)) return { ignored: 'other-link' };

    const email = normalizeEmail(session.customer_details?.email || session.customer_email);
    if (!email) throw Object.assign(new Error('Checkout email unavailable.'), { status: 422 });

    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (customerId) await customerStore().set(customerId, email);

    if (session.mode === 'subscription') {
        const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
        await updateEntitlement(email, record => {
            record.subscription = {
                customerId: customerId || null,
                subscriptionId: subscriptionId || null,
                status: 'active',
                updatedAt: new Date().toISOString(),
            };
            return record;
        });
        return { granted: 'subscription' };
    }

    if (session.mode === 'payment') {
        await updateEntitlement(email, record => {
            const sessions = Array.isArray(record.packSessions) ? record.packSessions : [];
            if (sessions.includes(session.id)) return null; // already credited
            record.packSessions = [...sessions, session.id];
            record.packCredits = Math.max(0, Number(record.packCredits) || 0) + PACK_SIZE;
            return record;
        });
        return { granted: 'pack' };
    }

    return { ignored: 'mode' };
}

async function handleSubscription(subscription, eventType) {
    const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
    const email = await emailForCustomer(customerId);
    if (!email) {
        console.error('Subscription event for unknown customer', customerId, subscription.id);
        return { ignored: 'unknown-customer' };
    }

    const status = eventType === 'customer.subscription.deleted' ? 'canceled' : subscription.status;
    const { record } = await updateEntitlement(email, current => {
        // Ignore events for an older subscription once a newer one is on file.
        const existing = current.subscription;
        if (existing?.subscriptionId && existing.subscriptionId !== subscription.id && hasActiveSubscription(current)
            && !['active', 'trialing', 'past_due'].includes(status)) {
            return null;
        }
        current.subscription = {
            customerId,
            subscriptionId: subscription.id,
            status,
            updatedAt: new Date().toISOString(),
        };
        return current;
    });

    if (!hasActiveSubscription(record)) await removeLegacyPremiumRole(email);
    return { status };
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

    const isCheckout = CHECKOUT_EVENTS.has(event.type);
    const isSubscription = SUBSCRIPTION_EVENTS.has(event.type);
    if (!isCheckout && !isSubscription) return json({ received: true });

    // Stripe retries deliveries; only act on each event once.
    if (await eventStore().get(event.id)) return json({ received: true, duplicate: true });

    try {
        const outcome = isCheckout
            ? await handleCheckout(event.data.object)
            : await handleSubscription(event.data.object, event.type);
        await eventStore().set(event.id, JSON.stringify({ type: event.type, at: new Date().toISOString() }));
        return json({ received: true, ...outcome });
    } catch (error) {
        console.error('Stripe webhook failed', event.type, event.id, error?.message);
        // A non-2xx status makes Stripe retry later.
        return json({ error: error?.status ? error.message : 'Could not update access.' }, error?.status || 503);
    }
};
