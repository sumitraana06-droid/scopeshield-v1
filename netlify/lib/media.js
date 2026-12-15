import { getStore } from '@netlify/blobs';
import { ownerKey, updateJSON } from './jobs.js';

// Pictures contractors attach: their logo and site photos.
// Stored as bytes with an unguessable id; anyone with the id can view it,
// the same as the signing link the picture appears on.

export const mediaStore = () => getStore({ name: 'media', consistency: 'strong' });
export const mediaIndex = () => getStore({ name: 'media-by-owner', consistency: 'strong' });
export const MAX_BYTES = { logo: 300 * 1024, photo: 1200 * 1024 };
export const MAX_PHOTOS = 6;

// The real type from the first bytes, so a file can't pretend to be a picture.
export function sniffImage(bytes) {
    const b = bytes;
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length > 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
    return null;
}

export function decodeDataUrl(value) {
    const match = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(value || ''));
    if (!match) return null;
    return new Uint8Array(Buffer.from(match[1], 'base64'));
}

export async function rememberMedia(email, id) {
    await updateJSON(mediaIndex(), ownerKey(email), index => {
        const next = index || { ids: [] };
        next.ids = [id, ...next.ids].slice(0, 3000);
        return next;
    });
}

// Ids this contractor uploaded, from a list the app sent.
export async function ownedMediaIds(email, ids, max = MAX_PHOTOS) {
    if (!Array.isArray(ids) || !ids.length) return [];
    const wanted = [...new Set(ids.map(String))].filter(id => /^[A-Za-z0-9_-]{22}$/.test(id)).slice(0, max);
    const owner = ownerKey(email);
    const checks = await Promise.all(wanted.map(async id => {
        const meta = await mediaStore().getMetadata(id);
        return meta?.metadata?.owner === owner ? id : null;
    }));
    return checks.filter(Boolean);
}

export async function deleteAllMedia(email) {
    const index = await mediaIndex().get(ownerKey(email), { type: 'json' });
    for (const id of index?.ids || []) await mediaStore().delete(id);
    await mediaIndex().delete(ownerKey(email));
}
