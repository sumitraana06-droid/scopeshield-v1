import { getStore } from '@netlify/blobs';
import { FREE_SCOPES, freeScopesUsed } from './trial.js';
import { PREMIUM_ROLE } from './security.js';
import { testerPassActive } from './tester-codes.js';

// Purchases are recorded by email, so it does not matter whether someone
// pays before or after creating their BuildOath Quotes account.
export const PACK_SIZE = 5;
// Premium monthly includes this many New Scope generations per billing month.
// Change orders are not counted (the hourly rate limit still applies).
export const MONTHLY_NEW_SCOPES = 60;
// One top-up purchase adds this many New Scopes. Top-ups never expire and are
// used only after the month's included scopes run out.
export const TOPUP_SIZE = 20;
const ACTIVE_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'past_due']);

const store = name => getStore({ name, consistency: 'strong' });
export const entitlementStore = () => store('entitlements');
export const customerStore = () => store('stripe-customers');
export const eventStore = () => store('stripe-events');

export const normalizeEmail = email => String(email || '').trim().toLowerCase();
const keyFor = email => encodeURIComponent(normalizeEmail(email));

function emptyRecord(email) {
    return {
        email: normalizeEmail(email), subscription: null, packCredits: 0, packSessions: [],
        topupCredits: 0, topupSessions: [], scopeUsage: null, updatedAt: null,
    };
}

export async function readEntitlement(email) {
    if (!normalizeEmail(email)) return emptyRecord(email);
    const record = await entitlementStore().get(keyFor(email), { type: 'json' });
    return { ...emptyRecord(email), ...(record || {}) };
}

/**
 * Read-modify-write with an etag check so two requests (e.g. two tabs using
 * the last pack credit) cannot both succeed. `change` returns the new record,
 * or `null` to leave it untouched.
 */
export async function updateEntitlement(email, change, attempts = 5) {
    const store = entitlementStore();
    const key = keyFor(email);
    for (let i = 0; i < attempts; i += 1) {
        const existing = await store.getWithMetadata(key, { type: 'json' });
        const current = { ...emptyRecord(email), ...(existing?.data || {}) };
        const next = change(structuredClone(current));
        if (!next) return { record: current, changed: false };
        next.updatedAt = new Date().toISOString();
        const result = existing
            ? await store.setJSON(key, next, { onlyIfMatch: existing.etag })
            : await store.setJSON(key, next, { onlyIfNew: true });
        if (result.modified) return { record: next, changed: true };
    }
    throw new Error('Could not update entitlement after several attempts');
}

export function hasActiveSubscription(record) {
    return Boolean(record?.subscription && ACTIVE_SUBSCRIPTION_STATUSES.has(record.subscription.status));
}

/**
 * Resolve the signed-in user from the Identity session (Authorization header
 * or the nf_jwt cookie). The token is checked by asking Netlify Identity for
 * the user it belongs to, so a forged or expired token gets nothing.
 */
export async function getVerifiedUser(request) {
    const header = request.headers.get('authorization') || '';
    let token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!token) {
        const cookie = request.headers.get('cookie') || '';
        const match = /(?:^|;\s*)nf_jwt=([^;]+)/.exec(cookie);
        if (match) {
            try { token = decodeURIComponent(match[1]); } catch { token = match[1]; }
        }
    }
    if (!token) return null;

    try {
        const identityUrl = new URL('/.netlify/identity/user', request.url);
        const response = await fetch(identityUrl, {
            headers: { Authorization: `Bearer ${token}` },
            redirect: 'error',
            signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) return null;
        const user = await response.json();
        if (!user?.id || !user?.email) return null;
        return {
            id: user.id,
            email: normalizeEmail(user.email),
            confirmed: Boolean(user.confirmed_at),
            roles: Array.isArray(user.app_metadata?.roles) ? user.app_metadata.roles : [],
        };
    } catch {
        return null;
    }
}

// Add whole months to a date, clamping to the month's last day the way Stripe
// does (an anchor on Jan 31 renews on Feb 28, then Mar 31).
function addMonths(date, months) {
    const d = new Date(date.getTime());
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, lastDay));
    return d;
}

/**
 * The billing month the subscriber is in now. Uses Stripe's billing cycle
 * anchor when we have it, then the checkout time, and for old accounts with
 * neither, the calendar month (UTC).
 */
export function billingPeriod(record, now = new Date()) {
    const anchorRaw = record?.subscription?.billingAnchor || record?.subscription?.startedAt;
    const anchor = anchorRaw ? new Date(anchorRaw) : null;
    if (!anchor || Number.isNaN(anchor.getTime()) || anchor > now) {
        const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        return { key: start.toISOString(), start, end };
    }
    let months = (now.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + (now.getUTCMonth() - anchor.getUTCMonth());
    let start = addMonths(anchor, months);
    if (start > now) { months -= 1; start = addMonths(anchor, months); }
    const end = addMonths(anchor, months + 1);
    return { key: start.toISOString(), start, end };
}

export function monthlyUsed(record, now = new Date()) {
    const period = billingPeriod(record, now);
    const usage = record?.scopeUsage;
    return usage?.period === period.key ? Math.max(0, Number(usage.used) || 0) : 0;
}

/** Work out what this user may do right now. */
export async function resolveAccess(user) {
    if (!user) return { signedIn: false, verified: false, plan: 'none', credits: 0, freeLeft: 0, freeUsed: 0, record: null };
    if (!user.confirmed) return { signedIn: true, verified: false, plan: 'none', credits: 0, freeLeft: 0, freeUsed: 0, record: null };

    const record = await readEntitlement(user.email);
    // Accounts upgraded by the previous webhook carry the premium role.
    // Cancelling the subscription removes it (see stripe-webhook.js).
    // A tester code gives a week of Premium, with the same monthly New Scope
    // allowance as a paying subscriber.
    const tester = !hasActiveSubscription(record) && !user.roles.includes(PREMIUM_ROLE) && testerPassActive(record);
    if (hasActiveSubscription(record) || user.roles.includes(PREMIUM_ROLE) || tester) {
        const credits = Math.max(0, Number(record.packCredits) || 0);
        const used = Math.min(MONTHLY_NEW_SCOPES, monthlyUsed(record));
        return {
            signedIn: true, verified: true, plan: 'subscription', credits, freeLeft: 0, freeUsed: 0, record,
            monthlyUsed: used,
            monthlyLeft: MONTHLY_NEW_SCOPES - used,
            topupCredits: Math.max(0, Number(record.topupCredits) || 0),
            resetsAt: billingPeriod(record).end.toISOString(),
            tester,
            testerUntil: tester ? record.testerPass.until : null,
        };
    }
    const credits = Math.max(0, Number(record.packCredits) || 0);
    const freeUsed = Math.min(FREE_SCOPES, await freeScopesUsed(user.email));
    return { signedIn: true, verified: true, plan: credits > 0 ? 'pack' : 'none', credits, freeLeft: FREE_SCOPES - freeUsed, freeUsed, record };
}

/** Spend one 5-pack credit. Returns the credits left, or null if none were available. */
export async function consumePackCredit(email) {
    let left = null;
    await updateEntitlement(email, record => {
        const credits = Math.max(0, Number(record.packCredits) || 0);
        if (credits <= 0) { left = null; return null; }
        record.packCredits = credits - 1;
        left = record.packCredits;
        return record;
    });
    return left;
}

/**
 * Spend one New Scope for a subscriber: the month's included scopes first,
 * then top-up credits, then any 5-Pack credits they still hold. Returns
 * { source, monthlyLeft, topupCredits, credits }, or null when nothing is left.
 */
export async function consumeNewScope(email, now = new Date()) {
    let outcome = null;
    await updateEntitlement(email, record => {
        const period = billingPeriod(record, now);
        const used = monthlyUsed(record, now);
        const topups = Math.max(0, Number(record.topupCredits) || 0);
        const credits = Math.max(0, Number(record.packCredits) || 0);
        let source = null;
        if (used < MONTHLY_NEW_SCOPES) {
            record.scopeUsage = { period: period.key, used: used + 1 };
            source = 'monthly';
        } else if (topups > 0) {
            record.topupCredits = topups - 1;
            source = 'topup';
        } else if (credits > 0) {
            record.packCredits = credits - 1;
            source = 'pack';
        }
        if (!source) { outcome = null; return null; }
        outcome = {
            source,
            period: period.key,
            monthlyLeft: MONTHLY_NEW_SCOPES - monthlyUsed(record, now),
            topupCredits: Math.max(0, Number(record.topupCredits) || 0),
            credits: Math.max(0, Number(record.packCredits) || 0),
        };
        return record;
    });
    return outcome;
}

/** Give a New Scope back after a failed generation. */
export async function refundNewScope(email, spent) {
    if (!spent) return;
    try {
        await updateEntitlement(email, record => {
            if (spent.source === 'monthly') {
                // If the month rolled over meanwhile there is nothing to give back.
                if (record.scopeUsage?.period !== spent.period) return null;
                record.scopeUsage = { ...record.scopeUsage, used: Math.max(0, (Number(record.scopeUsage.used) || 0) - 1) };
            } else if (spent.source === 'topup') {
                record.topupCredits = Math.max(0, Number(record.topupCredits) || 0) + 1;
            } else if (spent.source === 'pack') {
                record.packCredits = Math.max(0, Number(record.packCredits) || 0) + 1;
            } else {
                return null;
            }
            return record;
        });
    } catch {
        console.error('Could not refund a New Scope for', email);
    }
}

export function publicAccess(access) {
    return {
        signedIn: access.signedIn,
        verified: access.verified,
        plan: access.plan,
        credits: access.credits,
        packSize: PACK_SIZE,
        hadPack: Boolean(access.record?.packSessions?.length),
        freeLeft: access.freeLeft || 0,
        freeTotal: FREE_SCOPES,
        monthlyLimit: MONTHLY_NEW_SCOPES,
        monthlyUsed: access.monthlyUsed || 0,
        monthlyLeft: access.plan === 'subscription' ? access.monthlyLeft ?? MONTHLY_NEW_SCOPES : 0,
        topupCredits: access.topupCredits || 0,
        topupSize: TOPUP_SIZE,
        resetsAt: access.resetsAt || null,
        tester: Boolean(access.tester),
        testerUntil: access.testerUntil || null,
    };
}
