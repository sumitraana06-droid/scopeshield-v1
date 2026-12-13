import { getStore } from '@netlify/blobs';

// First-party launch metrics: plain daily counters in Netlify Blobs.
// No cookies, no third-party tracker, nothing about who did what; only
// "how many times did X happen on day Y". Each event has its own key, so
// different events never contend for the same write.

const store = () => getStore({ name: 'metrics', consistency: 'strong' });
const EVENT = /^[a-z0-9_]{1,40}(:[a-z0-9_.-]{1,40})?$/;

export const today = (date = new Date()) => date.toISOString().slice(0, 10);

// Never throws and never blocks a user request for long: metrics are best effort.
export async function track(event, { date = new Date(), attempts = 6 } = {}) {
    if (!EVENT.test(event)) return false;
    const key = `daily/${today(date)}/${event}`;
    const blobs = store();
    for (let i = 0; i < attempts; i++) {
        try {
            const current = await blobs.getWithMetadata(key, { type: 'json' });
            const next = { count: (Number(current?.data?.count) || 0) + 1 };
            const result = current
                ? await blobs.setJSON(key, next, { onlyIfMatch: current.etag })
                : await blobs.setJSON(key, next, { onlyIfNew: true });
            if (result?.modified !== false) return true;
        } catch {
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 15 + Math.random() * 40 * (i + 1)));
    }
    return false;
}

// { "generate_full": 12, "visit:google": 40, ... } for one day.
export async function dayCounts(day) {
    const blobs = store();
    const { blobs: list } = await blobs.list({ prefix: `daily/${day}/` });
    const counts = {};
    await Promise.all(list.map(async ({ key }) => {
        const data = await blobs.get(key, { type: 'json' });
        counts[key.slice(`daily/${day}/`.length)] = Number(data?.count) || 0;
    }));
    return counts;
}

// Browser-reported events are limited to this list, so the endpoint can't be
// used to fill the store with junk.
export const CLIENT_EVENTS = new Set(['visit', 'guide_visit', 'deeplink_open', 'install_prompt', 'signup_click', 'signup_prompt', 'checkout_click']);
export const SOURCES = new Set(['google', 'bing', 'facebook', 'instagram', 'reddit', 'youtube', 'tiktok', 'linkedin', 'x', 'chatgpt', 'email', 'app', 'direct', 'internal', 'other']);
