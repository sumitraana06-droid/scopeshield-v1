import { getIdentityConfig } from '@netlify/identity';
import { normalizeEmail } from './entitlements.js';

/** Look up a Netlify Identity account by exact email (case-insensitive). */
export async function findAccount(rawEmail) {
    const email = normalizeEmail(rawEmail);
    const { url, token } = getIdentityConfig();
    if (!token) throw new Error('Missing Identity operator token');

    const listing = new URL(`${url}/admin/users`);
    listing.searchParams.set('filter', email);
    listing.searchParams.set('per_page', '50');
    const signal = AbortSignal.timeout(8000);

    for (let page = 1; ; page += 1) {
        listing.searchParams.set('page', String(page));
        const response = await fetch(listing, {
            headers: { Authorization: `Bearer ${token}` },
            redirect: 'error',
            signal,
        });
        if (!response.ok) throw new Error('Identity lookup failed');
        const { users } = await response.json();
        const account = users.find(user => user.email?.toLowerCase() === email);
        if (account) return account;
        if (users.length < 50) return null;
    }
}
