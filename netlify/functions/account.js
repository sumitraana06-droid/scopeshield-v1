import { admin } from '@netlify/identity';
import { getStore } from '@netlify/blobs';
import { entitlementStore, getVerifiedUser, hasActiveSubscription, readEntitlement, normalizeEmail } from '../lib/entitlements.js';
import { brandedEmail, sendEmail } from '../lib/mailer.js';
import { deleteAllScopes } from '../lib/history.js';
import { clientIp, hit, tooMany } from '../lib/ratelimit.js';
import { json, PREMIUM_ROLE } from '../lib/security.js';
import { profilesStore } from '../lib/profile.js';
import { deleteAllMedia } from '../lib/media.js';

// POST /api/account/delete  { confirm: "DELETE" }
//
// Deletes the signed-in contractor's account (required by the App Store and
// Google Play for apps that let people sign up). What happens:
// - Refused while a subscription is still active, so nobody keeps paying for
//   an account that no longer exists. They cancel in Plan & billing first.
// - The login is deleted, along with the purchase record and the list of
//   documents they sent.
// - Documents their clients already signed stay reachable at the client's
//   link (the client is a party to that agreement), but the contractor's
//   email is removed from them.

const ownerKey = email => encodeURIComponent(normalizeEmail(email));

export default async (request, context) => {
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    const limit = await hit('account-delete', clientIp(request, context), { max: 10, windowMs: 60 * 60 * 1000 });
    if (!limit.allowed) return tooMany(limit.retryAfter);

    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in again, then delete your account.' }, 401);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    if (body.confirm !== 'DELETE') return json({ error: 'Type DELETE to confirm.' }, 400);

    try {
        const record = await readEntitlement(user.email);
        if (hasActiveSubscription(record) || user.roles.includes(PREMIUM_ROLE)) {
            return json({
                error: 'Your subscription is still active. Cancel it in Tools → Plan & billing first (Premium stays on until the paid period ends), then delete your account.',
                code: 'subscription_active',
            }, 409);
        }

        // Detach the contractor from documents clients have signed.
        const approvals = getStore({ name: 'approvals', consistency: 'strong' });
        const index = getStore({ name: 'approvals-by-owner', consistency: 'strong' });
        const owned = await index.get(ownerKey(user.email), { type: 'json' });
        const jobLinks = getStore({ name: 'job-links', consistency: 'strong' });
        for (const id of owned?.ids || []) {
            await jobLinks.delete(id);
            const doc = await approvals.get(id, { type: 'json' });
            if (doc && doc.owner === user.email) {
                await approvals.setJSON(id, {
                    ...doc,
                    owner: null,
                    ownerDeletedAt: new Date().toISOString(),
                    // Unsigned documents can no longer be signed.
                    status: doc.status === 'approved' ? 'approved' : 'withdrawn',
                });
            }
        }
        await index.delete(ownerKey(user.email));
        // Invoices hold the contractor's details: remove them.
        const invoices = getStore({ name: 'invoices', consistency: 'strong' });
        const invoiceIndex = getStore({ name: 'invoices-by-owner', consistency: 'strong' });
        const sentInvoices = await invoiceIndex.get(ownerKey(user.email), { type: 'json' });
        for (const id of sentInvoices?.ids || []) await invoices.delete(id);
        await invoiceIndex.delete(ownerKey(user.email));
        // Business profile, saved prices and clients, logo and site photos.
        await profilesStore().delete(ownerKey(user.email));
        await deleteAllMedia(user.email);
        await entitlementStore().delete(encodeURIComponent(user.email));
        await deleteAllScopes(user.id);

        await admin.deleteUser(user.id);
    } catch (error) {
        console.error('Account deletion failed', error?.message);
        return json({ error: 'We could not delete your account right now. Please try again, or email support@buildoath.com.' }, 503);
    }

    await sendEmail({
        to: user.email,
        subject: 'Your BuildOath Quotes account was deleted',
        html: brandedEmail({
            preheader: 'Your account and its data have been removed.',
            eyebrow: 'Account deleted',
            title: 'Your account has been deleted',
            paragraphs: [
                'As requested, we deleted your BuildOath Quotes account, your sign-in and your purchase record.',
                'Change orders your clients already signed stay available to them at the link you sent, without your email address, because they are a party to those agreements.',
                'You are welcome back any time. If you did not ask for this, reply to this email straight away.',
            ],
        }),
    });

    return json({ ok: true });
};

export const config = { path: '/api/account/delete' };
