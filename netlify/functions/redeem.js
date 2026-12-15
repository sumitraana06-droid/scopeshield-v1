import { getVerifiedUser, publicAccess, resolveAccess, updateEntitlement } from '../lib/entitlements.js';
import { track } from '../lib/metrics.js';
import { clientIp, hit, tooMany } from '../lib/ratelimit.js';
import { json } from '../lib/security.js';
import { claimTesterCode } from '../lib/tester-codes.js';

// POST /api/redeem  { code }
// Claims a tester code for the signed-in, confirmed account. Everything is
// decided here; the page only shows the result.
export default async (request, context) => {
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    const ipLimit = await hit('redeem-ip', clientIp(request, context), { max: 20, windowMs: 60 * 60 * 1000 });
    if (!ipLimit.allowed) return tooMany(ipLimit.retryAfter);

    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in first, then enter your code.', code: 'signup_required' }, 401);
    if (!user.confirmed) return json({ error: 'Confirm your email first, then enter your code.', code: 'verify_required' }, 403);

    const personLimit = await hit('redeem-user', user.id, { max: 8, windowMs: 60 * 60 * 1000 });
    if (!personLimit.allowed) return tooMany(personLimit.retryAfter, 'Too many attempts. Please try again in an hour.');

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }

    try {
        const result = await claimTesterCode(body?.code, user.email, until => updateEntitlement(user.email, record => {
            record.testerPass = { until, claimedAt: new Date().toISOString() };
            return record;
        }));
        if (!result.ok) return json({ error: result.error, code: result.code }, result.code === 'invalid' ? 400 : 409);
        context?.waitUntil?.(track('tester_code_redeemed'));
        const access = await resolveAccess(user);
        return json({ ok: true, until: result.until, access: publicAccess(access) });
    } catch (error) {
        console.error('Tester code redeem failed', error?.message);
        return json({ error: 'Could not apply the code right now. Please try again.' }, 503);
    }
};

export const config = { path: '/api/redeem' };
