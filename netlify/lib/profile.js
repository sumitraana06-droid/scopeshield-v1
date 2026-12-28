import { getStore } from '@netlify/blobs';
import { ownerKey, updateJSON } from './jobs.js';

// The contractor's saved business details, prices and clients.
//
// Kept on the server (not in the sign-in token) so they follow the contractor
// to every device and can hold more than a few kilobytes. Display data only:
// nothing here ever decides what someone may access.

export const profilesStore = () => getStore({ name: 'profiles', consistency: 'strong' });
export const MEDIA_ID = /^[A-Za-z0-9_-]{22}$/;

export const PROVINCES = new Set(['ON', 'QC', 'BC', 'AB', 'SK', 'MB', 'NS', 'NB', 'NL', 'PE', 'YT', 'NT', 'NU', 'NONE']);
export const VALID_DAYS = new Set(['7', '14', '30', '60', '90']);
export const DEFAULT_VALID_DAYS = 30;
const MAX_RATES = 400;
const MAX_CLIENTS = 300;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Field names match the form ids in the app, so the app can save them as is.
const FIELDS = {
    profileCompany: 120,
    profileContractorName: 120,
    profileLicense: 80,
    profilePhone: 40,
    profileEmail: 254,
    profileTaxNumber: 40,
    profilePayNote: 600,
};

export function cleanProfile(input) {
    if (!input || typeof input !== 'object') return null;
    const out = {};
    for (const [key, max] of Object.entries(FIELDS)) out[key] = text(input[key], max);
    const etransfer = text(input.profileEtransfer, 254).toLowerCase();
    out.profileEtransfer = EMAIL.test(etransfer) ? etransfer : '';
    out.profileProvince = PROVINCES.has(input.profileProvince) ? input.profileProvince : '';
    out.profileValidDays = VALID_DAYS.has(String(input.profileValidDays)) ? String(input.profileValidDays) : '';
    out.profileLogo = MEDIA_ID.test(String(input.profileLogo || '')) ? input.profileLogo : '';
    const savedAt = Number(input.savedAt);
    out.savedAt = Number.isFinite(savedAt) && savedAt > 0 ? Math.min(savedAt, Date.now() + 60000) : Date.now();
    return out;
}

// "My prices": { "<item words>": { unit, rate, at } }, newest 400 kept.
export function cleanRates(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const entries = [];
    for (const [rawKey, entry] of Object.entries(input)) {
        const key = text(rawKey, 160).toLowerCase();
        if (!key || !entry || typeof entry !== 'object') continue;
        const rate = Number(entry.rate);
        if (!Number.isFinite(rate) || rate <= 0 || rate > 10000000) continue;
        entries.push([key, { unit: text(entry.unit, 12) || 'each', rate: Math.round(rate * 100) / 100, at: Number(entry.at) || 0 }]);
    }
    entries.sort((a, b) => b[1].at - a[1].at);
    return Object.fromEntries(entries.slice(0, MAX_RATES));
}

// Saved clients: name plus optional email, phone and address.
export function cleanClients(input) {
    if (!Array.isArray(input)) return null;
    const seen = new Set();
    const out = [];
    for (const client of input) {
        if (!client || typeof client !== 'object') continue;
        const name = text(client.name, 120);
        const key = name.toLowerCase();
        if (!name || seen.has(key)) continue;
        seen.add(key);
        const email = text(client.email, 254).toLowerCase();
        out.push({
            name,
            email: EMAIL.test(email) ? email : '',
            phone: text(client.phone, 40).replace(/[^0-9+()\-.\s]/g, ''),
            address: text(client.address, 200),
            at: Number(client.at) || 0,
        });
    }
    out.sort((a, b) => b.at - a.at);
    return out.slice(0, MAX_CLIENTS);
}

export async function readProfileData(email) {
    const data = await profilesStore().get(ownerKey(email), { type: 'json' });
    return {
        profile: data?.profile || null,
        rates: data?.rates || {},
        clients: data?.clients || [],
    };
}

export async function writeProfileData(email, { profile, rates, clients }) {
    return updateJSON(profilesStore(), ownerKey(email), current => {
        const next = current || {};
        if (profile) next.profile = profile;
        if (rates) next.rates = rates;
        if (clients) next.clients = clients;
        next.updatedAt = new Date().toISOString();
        return next;
    });
}

// The details printed on documents: tax number, logo and how long a quote is valid.
// Where a client's reply should go. replyTo is the email in the contractor's
// business profile, or else the one they sign in with. shown is only the
// business profile email: the sign-in email is never printed in an email to a
// client, it only receives their replies.
export async function contractorContact(owner) {
    let profileEmail = '';
    try {
        const { profile } = owner ? await readProfileData(owner) : {};
        if (EMAIL.test(profile?.profileEmail || '')) profileEmail = profile.profileEmail.toLowerCase();
    } catch {}
    return { replyTo: profileEmail || (EMAIL.test(owner || '') ? owner : ''), shown: profileEmail };
}

export async function documentDetails(email) {
    const { profile } = await readProfileData(email);
    return {
        taxNumber: profile?.profileTaxNumber || '',
        logoId: profile?.profileLogo || '',
        validDays: Number(profile?.profileValidDays) || DEFAULT_VALID_DAYS,
        payNote: profile?.profilePayNote || '',
        etransfer: profile?.profileEtransfer || '',
    };
}
