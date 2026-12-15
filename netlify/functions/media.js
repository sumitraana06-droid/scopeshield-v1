import { randomBytes } from 'node:crypto';
import { getVerifiedUser } from '../lib/entitlements.js';
import { json } from '../lib/security.js';
import { LIMITS, hit, tooMany } from '../lib/ratelimit.js';
import { ownerKey } from '../lib/jobs.js';
import { MAX_BYTES, decodeDataUrl, mediaStore, rememberMedia, sniffImage } from '../lib/media.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

// POST /api/media { kind: 'logo' | 'photo', data: 'data:image/jpeg;base64,...' }
// The app shrinks pictures before sending them.
async function upload(request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to add pictures.' }, 401);
    const limit = await hit('media-upload', user.id, LIMITS.mediaUpload);
    if (!limit.allowed) return tooMany(limit.retryAfter, 'You have added a lot of pictures in the last hour. Try again shortly.');
    const raw = await request.text();
    if (raw.length > 2 * 1024 * 1024) return json({ error: 'That picture is too large.' }, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid request.' }, 400); }
    const kind = body.kind === 'logo' ? 'logo' : 'photo';
    const bytes = decodeDataUrl(body.data);
    const type = bytes && sniffImage(bytes);
    if (!type) return json({ error: 'Use a JPG, PNG or WebP picture.' }, 400);
    if (bytes.length > MAX_BYTES[kind]) return json({ error: 'That picture is too large.' }, 413);
    const id = randomBytes(16).toString('base64url');
    await mediaStore().set(id, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), {
        metadata: { type, kind, owner: ownerKey(user.email), createdAt: new Date().toISOString() },
    });
    await rememberMedia(user.email, id);
    return json({ id, url: `/api/media/${id}` }, 201);
}

async function view(id) {
    const entry = await mediaStore().getWithMetadata(id, { type: 'arrayBuffer' });
    if (!entry?.data) return new Response('Not found', { status: 404 });
    return new Response(entry.data, {
        headers: {
            'Content-Type': entry.metadata?.type || 'application/octet-stream',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'",
        },
    });
}

export default async (request, context) => {
    const id = context?.params?.id;
    try {
        if (!id) {
            if (request.method === 'POST') return await upload(request);
            return json({ error: 'Method not allowed.' }, 405);
        }
        if (!ID_PATTERN.test(id) || request.method !== 'GET') return new Response('Not found', { status: 404 });
        return await view(id);
    } catch (error) {
        console.error('Media error', error?.message);
        return json({ error: 'Could not save that picture right now.' }, 503);
    }
};

export const config = { path: ['/api/media', '/api/media/:id'] };
