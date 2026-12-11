import { getVerifiedUser, publicAccess, resolveAccess } from '../lib/entitlements.js';
import { json } from '../lib/security.js';

// Tells the page what the signed-in user has paid for. The page uses this only
// for display; generate-scope makes the real decision on every request.
export default async request => {
    if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET' });
    try {
        const user = await getVerifiedUser(request);
        const access = await resolveAccess(user);
        return json(publicAccess(access));
    } catch {
        return json({ error: 'Could not check your account right now.' }, 503);
    }
};

export const config = { path: '/api/access' };
