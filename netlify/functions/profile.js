import { getVerifiedUser } from '../lib/entitlements.js';
import { json } from '../lib/security.js';
import { cleanClients, cleanProfile, cleanRates, readProfileData, writeProfileData } from '../lib/profile.js';

// GET /api/profile → { profile, rates, clients } for the signed-in contractor.
// PUT /api/profile with any of those three replaces that part.
export default async (request) => {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to save your business profile.' }, 401);
    try {
        if (request.method === 'GET') return json(await readProfileData(user.email));
        if (request.method !== 'PUT') return json({ error: 'Method not allowed.' }, 405);
        const raw = await request.text();
        if (raw.length > 200000) return json({ error: 'That is too much to save at once.' }, 413);
        let body;
        try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid request.' }, 400); }
        const update = {
            profile: body.profile === undefined ? null : cleanProfile(body.profile),
            rates: body.rates === undefined ? null : cleanRates(body.rates),
            clients: body.clients === undefined ? null : cleanClients(body.clients),
        };
        if (!update.profile && !update.rates && !update.clients) return json({ error: 'Nothing to save.' }, 400);
        const saved = await writeProfileData(user.email, update);
        return json({ profile: saved.profile || null, rates: saved.rates || {}, clients: saved.clients || [] });
    } catch (error) {
        console.error('Profile error', error?.message);
        return json({ error: 'Could not save your profile right now.' }, 503);
    }
};

export const config = { path: '/api/profile' };
