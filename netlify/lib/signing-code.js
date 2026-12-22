import { getStore } from '@netlify/blobs';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// The 6-digit code a client enters to sign. It is emailed to the address on
// the document, so having the link is not enough to sign it.
//
// One live code per document. Only a salted hash is stored, it expires, and a
// few wrong tries use it up. Asking for new codes is rate limited by the
// caller, which keeps guessing out of reach.

export const CODE_MINUTES = 15;
const MAX_TRIES = 5;

export const signingCodes = () => getStore({ name: 'signing-codes', consistency: 'strong' });
const hash = (code, salt) => createHash('sha256').update(`${salt}:${code}`).digest('hex');

/** Makes the code for a document, replacing any earlier one. */
export async function issueCode(id, { email, source }, code = String(randomInt(0, 1000000)).padStart(6, '0')) {
    const salt = randomBytes(16).toString('hex');
    const now = Date.now();
    await signingCodes().setJSON(id, {
        hash: hash(code, salt), salt, email, source,
        sentAt: new Date(now).toISOString(),
        expiresAt: now + CODE_MINUTES * 60000,
        triesLeft: MAX_TRIES,
    });
    return code;
}

export const forgetCode = id => signingCodes().delete(id);

/**
 * Checks a typed code. Each check uses up a try before comparing, with a
 * conditional write, so parallel guesses can't share one.
 * Returns { ok: true, email, source, sentAt } or { ok: false, error }.
 */
export async function checkCode(id, typed) {
    const code = String(typed ?? '').replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(code)) return { ok: false, error: 'Enter the 6-digit code from the email.' };
    const store = signingCodes();
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const existing = await store.getWithMetadata(id, { type: 'json' });
        const saved = existing?.data;
        if (!saved || Date.now() > saved.expiresAt) return { ok: false, error: 'That code has expired. Send a new one.' };
        if (!(saved.triesLeft > 0)) return { ok: false, error: 'Too many wrong codes. Send a new one.' };
        const triesLeft = saved.triesLeft - 1;
        const result = await store.setJSON(id, { ...saved, triesLeft }, { onlyIfMatch: existing.etag });
        if (!result.modified) continue;
        if (!timingSafeEqual(Buffer.from(hash(code, saved.salt)), Buffer.from(saved.hash))) {
            return { ok: false, error: triesLeft ? 'That code is not right. Check the newest email and try again.' : 'Too many wrong codes. Send a new one.' };
        }
        return { ok: true, email: saved.email, source: saved.source, sentAt: saved.sentAt };
    }
    return { ok: false, error: 'Could not check the code. Please try again.' };
}

/** jane@client.com → j•••@client.com, for showing on the signing page. */
export function maskEmail(email) {
    const [name, domain] = String(email || '').split('@');
    return name && domain ? `${name[0]}•••@${domain}` : '';
}
