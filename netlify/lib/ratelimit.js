import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

// Fixed-window rate limits shared by every function instance.
//
// The old limit lived in each function's memory, and Netlify runs many
// short-lived copies, so it reset constantly. These counters live in Netlify
// Blobs and use conditional writes, so parallel requests can't both slip
// through on the last slot. Keys are hashed so no raw IP or email is stored.

const store = () => getStore({ name: 'rate-limits', consistency: 'strong' });
const keyFor = (bucket, identity) => `${bucket}/${createHash('sha256').update(String(identity)).digest('hex').slice(0, 32)}`;

export const LIMITS = {
    // Previews cost AI money too, so visitors who aren't signed in get a few.
    generateGuest: { max: 5, windowMs: 60 * 60 * 1000 },
    generateFree: { max: 10, windowMs: 60 * 60 * 1000 },
    generatePaid: { max: 60, windowMs: 60 * 60 * 1000 },
    // Everyone behind one IP address, as a backstop against scripted abuse.
    generateIp: { max: 40, windowMs: 10 * 60 * 1000 },
    approvalCreate: { max: 40, windowMs: 60 * 60 * 1000 },
    approvalSign: { max: 20, windowMs: 10 * 60 * 1000 },
    // Signing codes: per document, and per IP address across documents.
    signingCode: { max: 5, windowMs: 60 * 60 * 1000 },
    signingCodeIp: { max: 20, windowMs: 60 * 60 * 1000 },
    approvalView: { max: 60, windowMs: 10 * 60 * 1000 },
    // The question box is a back-and-forth chat, so a client gets room for a
    // conversation, and the contractor's replies are counted per account.
    approvalQuestion: { max: 20, windowMs: 60 * 60 * 1000 },
    approvalReply: { max: 60, windowMs: 60 * 60 * 1000 },
    invoiceCreate: { max: 40, windowMs: 60 * 60 * 1000 },
    mediaUpload: { max: 60, windowMs: 60 * 60 * 1000 },
};

/**
 * Count one request against a limit.
 * Returns { allowed, remaining, retryAfter } where retryAfter is in seconds.
 * If storage is unreachable the request is allowed (fail open) and logged,
 * so a storage hiccup never blocks a paying contractor.
 */
export async function hit(bucket, identity, { max, windowMs }) {
    const key = keyFor(bucket, identity);
    const now = Date.now();
    try {
        const blobs = store();
        for (let attempt = 0; attempt < 12; attempt += 1) {
            if (attempt > 0) {
                // Another request updated the counter first: back off a little
                // (randomised, so parallel requests line up instead of colliding).
                await new Promise(resolve => setTimeout(resolve, 15 + Math.random() * 40 * attempt));
            }
            const existing = await blobs.getWithMetadata(key, { type: 'json' });
            const current = existing?.data;
            const fresh = !current || now - current.start >= windowMs;
            const next = fresh ? { start: now, count: 1 } : { start: current.start, count: current.count + 1 };
            if (!fresh && current.count >= max) {
                return { allowed: false, remaining: 0, retryAfter: Math.max(1, Math.ceil((current.start + windowMs - now) / 1000)) };
            }
            const result = existing
                ? await blobs.setJSON(key, next, { onlyIfMatch: existing.etag })
                : await blobs.setJSON(key, next, { onlyIfNew: true });
            if (result.modified) {
                return { allowed: true, remaining: max - next.count, retryAfter: 0 };
            }
        }
        // Still contended after every retry: let it through rather than turn
        // away a real customer; the next request is counted normally.
        console.warn('Rate limit key under heavy contention', bucket);
        return { allowed: true, remaining: 0, retryAfter: 0 };
    } catch (error) {
        console.error('Rate limit storage unavailable', bucket, error?.message);
        return { allowed: true, remaining: max, retryAfter: 0 };
    }
}

export function clientIp(request, context) {
    return (
        request.headers.get('x-nf-client-connection-ip') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        context?.ip ||
        'unknown'
    );
}

export function tooMany(retryAfter, message = 'Too many requests right now. Please wait a few minutes and try again.') {
    return new Response(JSON.stringify({ error: message }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': String(retryAfter) },
    });
}
