import { getVerifiedUser } from '../lib/entitlements.js';
import { deleteScope, getScope, listScopes } from '../lib/history.js';
import { json } from '../lib/security.js';

// GET    /api/history       → the signed-in contractor's saved scopes (newest first)
// GET    /api/history/:id   → one saved scope
// DELETE /api/history/:id   → remove one saved scope
export default async (request, context) => {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to see your saved scopes.' }, 401);
    const id = context?.params?.id;
    try {
        if (!id) {
            if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
            return json({ items: await listScopes(user.id) });
        }
        if (request.method === 'GET') {
            const item = await getScope(user.id, id);
            return item ? json({ item }) : json({ error: 'Not found.' }, 404);
        }
        if (request.method === 'DELETE') {
            await deleteScope(user.id, id);
            return json({ ok: true });
        }
        return json({ error: 'Method not allowed.' }, 405);
    } catch (error) {
        console.error('History error', error?.message);
        return json({ error: 'Could not load your saved scopes right now.' }, 503);
    }
};

export const config = { path: ['/api/history', '/api/history/:id'] };
