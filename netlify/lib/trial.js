import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

// Free scopes for new accounts. Counted per person, not per account: the key
// is a one-way hash of the email with Gmail dots and "+tags" removed, so
// name+1@gmail.com can't collect another set, and deleting and re-creating an
// account doesn't reset the count. Only the hash and a number are stored.

export const FREE_SCOPES = 3;

const store = () => getStore({ name: 'free-trials', consistency: 'strong' });

export function canonicalEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    const at = clean.lastIndexOf('@');
    if (at < 1) return clean;
    let local = clean.slice(0, at).split('+')[0];
    let domain = clean.slice(at + 1);
    if (domain === 'googlemail.com') domain = 'gmail.com';
    if (domain === 'gmail.com') local = local.replace(/\./g, '');
    return `${local}@${domain}`;
}

const keyFor = email => createHash('sha256').update(canonicalEmail(email)).digest('hex');

export async function freeScopesUsed(email) {
    const data = await store().get(keyFor(email), { type: 'json' });
    return Math.max(0, Number(data?.used) || 0);
}

async function change(email, step, attempts = 8) {
    const blobs = store();
    const key = keyFor(email);
    for (let i = 0; i < attempts; i++) {
        const current = await blobs.getWithMetadata(key, { type: 'json' });
        const used = Math.max(0, Number(current?.data?.used) || 0);
        const next = step(used);
        if (next === null) return null;
        const value = { used: next, updatedAt: new Date().toISOString() };
        const result = current
            ? await blobs.setJSON(key, value, { onlyIfMatch: current.etag })
            : await blobs.setJSON(key, value, { onlyIfNew: true });
        if (result?.modified !== false) return next;
        await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 30 * (i + 1)));
    }
    throw new Error('Free scope count is busy.');
}

/** Use one free scope. Returns how many are left, or null if none were left. */
export async function useFreeScope(email) {
    const used = await change(email, n => (n >= FREE_SCOPES ? null : n + 1));
    return used === null ? null : FREE_SCOPES - used;
}

/** Give a free scope back after a failed generation. */
export async function returnFreeScope(email) {
    try {
        await change(email, n => (n > 0 ? n - 1 : null));
    } catch {
        console.error('Could not return a free scope');
    }
}
