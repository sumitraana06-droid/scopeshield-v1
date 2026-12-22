import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';
import { canonicalEmail } from './trial.js';

// One-week Premium passes for tester contractors.
//
// Only SHA-256 hashes of the codes live here, so the repository never holds a
// usable code. Each code can be claimed by one person (counted by canonical
// email, like the free scopes), and each person can claim one code. Checked on
// the server only: the page just sends what the contractor typed.

export const TESTER_PASS_DAYS = 7;
// Codes can be claimed until this moment (extended from Dec 22 at Sumit's request).
export const TESTER_CODES_REDEEM_BY = '2027-01-06T05:00:00.000Z'; // end of Jan 5, 2027, Toronto time

export const CODE_HASHES = new Set([
    '587f91c738b2e164e034acf206ba113bbce00aa3d02934d52847133da51f36f5',
    'da768078bbfc4c18a442d37f0ff8a589f89638af828c11ac7fd8aef48ca87e0b',
    '7dad230934c4dd6a34173bdb04881d35402e9fcddb18f1dfd8ed81af51df4f67',
    '060b8e122bfc490ceac35740466b9c7b46eac617deaedb6c74b1b43d9a094cc6',
    '31e4056da3a95ab857da47b027f35e40e1e0e5c36f619c5fb7ad9a5c895740d9',
    'f81e48b80a677c9949004875d12db6c481315d0ac60e3ddd7d83cbdc49203a5b',
    'c6670710417de4c8aba23997fdd1d2ab294e041398cc2a2bfb55e56784a53acd',
    'ca9eb02219f89972b6036996a1cee5fb1a3291daee321118c90a4ad33ffe7f97',
    '80e78249fdb9d6bb9b458d528b7bd7fe3b6b78662fc38e9147ef3bfd4097b861',
    '94a62c33a2087edebacfbef88f3325fddb4a22c1d536ec5ef2cff0e8c3722bb8',
]);

const store = () => getStore({ name: 'tester-codes', consistency: 'strong' });
const sha = value => createHash('sha256').update(value).digest('hex');

export const normalizeCode = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);

export function isTesterCode(code) {
    return CODE_HASHES.has(sha(normalizeCode(code)));
}

export function testerPassActive(record, now = new Date()) {
    const until = record?.testerPass?.until ? new Date(record.testerPass.until) : null;
    return Boolean(until && until > now);
}

/**
 * Claim a code for this email. Returns { ok: true, until } or { ok: false, code, error }.
 * `grant(until)` writes the pass to the account; it runs only once the code is
 * reserved for this person, and the reservation is released if it fails.
 */
export async function claimTesterCode(code, email, grant, now = new Date()) {
    if (!isTesterCode(code)) return { ok: false, code: 'invalid', error: "That code isn't valid. Check it and try again." };
    if (now > new Date(TESTER_CODES_REDEEM_BY)) return { ok: false, code: 'expired', error: 'That tester code has expired.' };

    const person = sha(canonicalEmail(email));
    const codeKey = `code/${sha(normalizeCode(code))}`;
    const personKey = `person/${person}`;
    const blobs = store();

    const existing = await blobs.get(codeKey, { type: 'json' });
    if (existing && existing.person !== person) {
        return { ok: false, code: 'used', error: 'That code has already been used by another account.' };
    }
    // A code works once: entering it again never extends or restarts the pass.
    if (existing) return { ok: false, code: 'used', error: "You've already used this code. Each code works once." };

    const previous = await blobs.get(personKey, { type: 'json' });
    if (previous) return { ok: false, code: 'one_per_person', error: 'This account has already used a tester code.' };

    const until = new Date(now.getTime() + TESTER_PASS_DAYS * 86400000).toISOString();
    const claim = { person, until, at: now.toISOString() };
    const codeWrite = await blobs.setJSON(codeKey, claim, { onlyIfNew: true });
    if (codeWrite?.modified === false) {
        return { ok: false, code: 'used', error: 'That code has already been used by another account.' };
    }
    const personWrite = await blobs.setJSON(personKey, { codeKey, until }, { onlyIfNew: true });
    if (personWrite?.modified === false) {
        await blobs.delete(codeKey);
        return { ok: false, code: 'one_per_person', error: 'This account has already used a tester code.' };
    }
    try {
        await grant(until);
    } catch (error) {
        await blobs.delete(personKey);
        await blobs.delete(codeKey);
        throw error;
    }
    return { ok: true, until };
}
