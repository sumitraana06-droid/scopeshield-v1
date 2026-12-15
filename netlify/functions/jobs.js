import { getVerifiedUser } from '../lib/entitlements.js';
import { listJobs } from '../lib/jobs.js';
import { json } from '../lib/security.js';

// GET /api/jobs → the signed-in contractor's signed quotes ("jobs"), each with
// its linked change orders, contract total and invoices.
export default async (request) => {
    if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to see your jobs.' }, 401);
    try {
        const base = new URL(request.url);
        const jobs = await listJobs(user.email, { url: id => new URL(`/approve/${id}`, base).href });
        return json({ jobs: jobs.map(({ contractor, ...job }) => job) });
    } catch (error) {
        console.error('Jobs error', error?.message);
        return json({ error: 'Could not load your jobs right now.' }, 503);
    }
};

export const config = { path: '/api/jobs' };
