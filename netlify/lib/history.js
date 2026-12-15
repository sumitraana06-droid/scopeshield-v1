import { getStore } from '@netlify/blobs';
import { randomBytes } from 'node:crypto';

// Scope history: every full scope a signed-in contractor generates is saved to
// their account so it survives a new phone or a cleared browser.
// What's saved: the generated scope plus the job details (mode, client/job,
// price, timeline, payment terms). The raw job notes are NOT saved.

const MAX_ITEMS = 100;
const store = () => getStore({ name: 'scope-history', consistency: 'strong' });
const indexKey = userId => `${userId}/index`;
const itemKey = (userId, id) => `${userId}/items/${id}`;
export const HISTORY_ID = /^[A-Za-z0-9_-]{16}$/;

const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

export async function saveScope(userId, input, result) {
    const id = randomBytes(12).toString('base64url');
    const entry = {
        id,
        createdAt: new Date().toISOString(),
        mode: input.mode === 'Change Order' ? 'Change Order' : 'New Scope',
        clientName: clip(input.client_name, 200),
        price: clip(input.price, 60),
        timeline: clip(input.timeline, 120),
        paymentSplit: clip(input.payment_split, 120),
        language: clip(input.language, 40),
        tone: clip(input.tone, 40),
    };
    const blobs = store();
    await blobs.setJSON(itemKey(userId, id), {
        ...entry,
        deliverables: result.deliverables,
        exclusions: result.exclusions,
        payment_milestones: result.payment_milestones,
        client_message: result.client_message,
        ...(result.line_items?.length ? { line_items: result.line_items } : {}),
    });
    for (let attempt = 0; attempt < 6; attempt += 1) {
        const existing = await blobs.getWithMetadata(indexKey(userId), { type: 'json' });
        const items = [entry, ...((existing?.data?.items) || [])];
        const keep = items.slice(0, MAX_ITEMS);
        const write = existing
            ? await blobs.setJSON(indexKey(userId), { items: keep }, { onlyIfMatch: existing.etag })
            : await blobs.setJSON(indexKey(userId), { items: keep }, { onlyIfNew: true });
        if (write.modified) {
            for (const dropped of items.slice(MAX_ITEMS)) await blobs.delete(itemKey(userId, dropped.id));
            return entry;
        }
    }
    return entry;
}

export async function listScopes(userId) {
    const index = await store().get(indexKey(userId), { type: 'json' });
    return index?.items || [];
}

export async function getScope(userId, id) {
    if (!HISTORY_ID.test(id)) return null;
    return store().get(itemKey(userId, id), { type: 'json' });
}

export async function deleteScope(userId, id) {
    if (!HISTORY_ID.test(id)) return false;
    const blobs = store();
    await blobs.delete(itemKey(userId, id));
    for (let attempt = 0; attempt < 6; attempt += 1) {
        const existing = await blobs.getWithMetadata(indexKey(userId), { type: 'json' });
        if (!existing) return true;
        const items = (existing.data.items || []).filter(item => item.id !== id);
        const write = await blobs.setJSON(indexKey(userId), { items }, { onlyIfMatch: existing.etag });
        if (write.modified) return true;
    }
    return false;
}

export async function deleteAllScopes(userId) {
    const blobs = store();
    const { blobs: keys } = await blobs.list({ prefix: `${userId}/` });
    for (const { key } of keys) await blobs.delete(key);
}
