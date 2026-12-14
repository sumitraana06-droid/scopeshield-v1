import { getStore } from '@netlify/blobs';
import { FREE_SCOPES, freeScopesUsed } from './trial.js';
import { PREMIUM_ROLE } from './security.js';

// Purchases are recorded by email, so it does not matter whether someone
// pays before or after creating their ScopeShield account.
export const PACK_SIZE = 5;
const ACTIVE_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'past_due']);

const store = name => getStore({ name, consistency: 'strong' });
export const entitlementStore = () => store('entitlements');
export const customerStore = () => store('stripe-customers');
export const eventStore = () => store('stripe-events');

export const normalizeEmail = email => String(email || '').trim().toLowerCase();
const keyFor = email => encodeURIComponent(normalizeEmail(email));

function emptyRecord(email) {
    return { email: normalizeEmail(email), subscription: null, packCredits: 0, packSessions: [], updatedAt: null };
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

/** Work out what this user may do right now. */
export async function resolveAccess(user) {
    if (!user) return { signedIn: false, verified: false, plan: 'none', credits: 0, freeLeft: 0, freeUsed: 0, record: null };
    if (!user.confirmed) return { signedIn: true, verified: false, plan: 'none', credits: 0, freeLeft: 0, freeUsed: 0, record: null };

    const record = await readEntitlement(user.email);
    // Accounts upgraded by the previous webhook carry the premium role.
    // Cancelling the subscription removes it (see stripe-webhook.js).
    if (hasActiveSubscription(record) || user.roles.includes(PREMIUM_ROLE)) {
        return { signedIn: true, verified: true, plan: 'subscription', credits: 0, freeLeft: 0, freeUsed: 0, record };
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
    };
}
