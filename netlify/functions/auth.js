import { admin } from '@netlify/identity';
import { getStore } from '@netlify/blobs';
import { createHash, randomBytes } from 'node:crypto';
import { normalizeEmail } from '../lib/entitlements.js';
import { findAccount } from '../lib/identity-admin.js';
import { brandedEmail, sendEmail } from '../lib/mailer.js';
import { clientIp, hit, tooMany } from '../lib/ratelimit.js';
import { json } from '../lib/security.js';
import { track } from '../lib/metrics.js';

// Email-first accounts.
//
// POST /api/auth/start     { email, intent: 'signup' | 'reset' }
//   Emails a one-time link (from support@buildoath.com). The answer is
//   the same whether or not the email has an account, so the form can't be
//   used to find out who uses BuildOath Quotes.
// POST /api/auth/complete  { token, password }
//   Checks the link, then creates the account (already confirmed: the person
//   proved they own the inbox by clicking) or sets the new password. The page
//   then signs in with that password.

const TOKEN_TTL_MS = 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const tokens = () => getStore({ name: 'auth-tokens', consistency: 'strong' });
const hashToken = token => createHash('sha256').update(token).digest('hex');

const AUTH_LIMITS = {
    startPerIp: { max: 10, windowMs: 10 * 60 * 1000 },
    startPerEmail: { max: 3, windowMs: 15 * 60 * 1000 },
    completePerIp: { max: 20, windowMs: 10 * 60 * 1000 },
};

async function issueLink(email, intent, origin) {
    const token = randomBytes(32).toString('base64url');
    await tokens().setJSON(hashToken(token), {
        email, intent, expiresAt: Date.now() + TOKEN_TTL_MS, used: false, createdAt: new Date().toISOString(),
    });
    // The token rides in the #fragment, so it never reaches server logs or
    // other sites through the Referer header.
    return `${origin}/#set-password=${token}`;
}

function accountEmail(kind, link) {
    if (kind === 'signup') {
        return {
            subject: 'Finish creating your BuildOath Quotes account',
            html: brandedEmail({
                preheader: 'One click and a password, and you are in.',
                eyebrow: 'Welcome',
                title: 'Confirm your email and choose a password',
                paragraphs: ['Thanks for signing up for BuildOath Quotes. Tap the button to confirm this is your email and set your password. You will be signed in straight away.'],
                button: { label: 'Set my password', url: link },
                footnote: 'This link works once and expires in 60 minutes. If you did not sign up, you can ignore this email.',
            }),
        };
    }
    if (kind === 'exists') {
        return {
            subject: 'You already have a BuildOath Quotes account',
            html: brandedEmail({
                preheader: 'Use this link to choose a new password and sign in.',
                eyebrow: 'Account',
                title: 'You already have an account',
                paragraphs: ['Someone (hopefully you) tried to create a BuildOath Quotes account with this email. You already have one, so there is nothing new to set up.', 'If you have forgotten your password, use the button to choose a new one and sign in.'],
                button: { label: 'Choose a new password', url: link },
                footnote: 'This link works once and expires in 60 minutes. If this was not you, ignore this email; your account is unchanged.',
            }),
        };
    }
    return {
        subject: 'Reset your BuildOath Quotes password',
        html: brandedEmail({
            preheader: 'Choose a new password and you will be signed in.',
            eyebrow: 'Password reset',
            title: 'Choose a new password',
            paragraphs: ['We received a request to reset the password for your BuildOath Quotes account. Tap the button to choose a new one. You will be signed in straight away.'],
            button: { label: 'Choose a new password', url: link },
            footnote: 'This link works once and expires in 60 minutes. If you did not ask for this, ignore this email; your password stays the same.',
        }),
    };
}

async function start(request, context) {
    const ipLimit = await hit('auth-start-ip', clientIp(request, context), AUTH_LIMITS.startPerIp);
    if (!ipLimit.allowed) return tooMany(ipLimit.retryAfter, 'Too many requests. Please wait a few minutes and try again.');

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const email = normalizeEmail(body.email);
    const intent = body.intent === 'reset' ? 'reset' : 'signup';
    if (!EMAIL_PATTERN.test(email) || email.length > 254) return json({ error: 'Enter a valid email address.' }, 400);

    const generic = { ok: true, message: 'Check your inbox for a link from BuildOath Quotes (and your Spam or Junk folder).' };
    const emailLimit = await hit('auth-start-email', email, AUTH_LIMITS.startPerEmail);
    if (!emailLimit.allowed) return json(generic); // quietly stop repeat emails to one inbox

    const origin = new URL(request.url).origin;
    const existing = await findAccount(email);
    let kind;
    if (intent === 'signup') kind = existing ? 'exists' : 'signup';
    else kind = existing ? 'reset' : 'signup'; // no account yet: offer to create one

    const link = await issueLink(email, kind === 'signup' ? 'signup' : 'reset', origin);
    const { subject, html } = accountEmail(kind, link);
    const result = await sendEmail({ to: email, subject, html });
    if (!result.sent) {
        console.error('Account email not sent', kind, result.reason);
        return json({ error: 'We could not send the email right now. Please try again in a minute.' }, 503);
    }
    await track(kind === 'signup' ? 'signup_email' : kind === 'reset' ? 'reset_email' : 'signup_existing');
    return json(generic);
}

async function complete(request, context) {
    const ipLimit = await hit('auth-complete-ip', clientIp(request, context), AUTH_LIMITS.completePerIp);
    if (!ipLimit.allowed) return tooMany(ipLimit.retryAfter, 'Too many attempts. Please wait a few minutes and try again.');

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const token = typeof body.token === 'string' ? body.token : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8) return json({ error: 'Use a password with at least 8 characters.' }, 400);
    if (password.length > 128) return json({ error: 'Use a password under 128 characters.' }, 400);
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return json({ error: 'This link is not valid. Request a new one.' }, 400);

    // Spend the link first (conditional write), so it can only ever be used once.
    const store = tokens();
    const key = hashToken(token);
    const entry = await store.getWithMetadata(key, { type: 'json' });
    const record = entry?.data;
    if (!record || record.used) return json({ error: 'This link has already been used or is not valid. Request a new one.' }, 410);
    if (Date.now() > record.expiresAt) return json({ error: 'This link has expired. Request a new one.' }, 410);
    const spent = await store.setJSON(key, { ...record, used: true, usedAt: new Date().toISOString() }, { onlyIfMatch: entry.etag });
    if (!spent.modified) return json({ error: 'This link has already been used. Request a new one.' }, 410);

    try {
        const existing = await findAccount(record.email);
        if (existing) {
            // Also confirms accounts that signed up the old way but never confirmed.
            await admin.updateUser(existing.id, { password, confirm: true });
        } else {
            await admin.createUser({ email: record.email, password });
            await track('account_created');
        }
    } catch (error) {
        console.error('Account update failed', error?.message);
        // Give the link back so the person can simply try again.
        await store.setJSON(key, { ...record, used: false });
        return json({ error: 'We could not save your password. Please try again.' }, 503);
    }
    return json({ ok: true, email: record.email });
}

export default async (request, context) => {
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    const path = new URL(request.url).pathname;
    try {
        if (path.endsWith('/start')) return await start(request, context);
        if (path.endsWith('/complete')) return await complete(request, context);
        return json({ error: 'Not found.' }, 404);
    } catch (error) {
        console.error('Auth error', error?.message);
        return json({ error: 'Something went wrong. Please try again.' }, 503);
    }
};

export const config = { path: ['/api/auth/start', '/api/auth/complete'] };
