import { getStore } from '@netlify/blobs';
import { randomBytes } from 'node:crypto';
import { getVerifiedUser } from '../lib/entitlements.js';
import { brandedEmail, sendEmail } from '../lib/mailer.js';
import { clientIp, hit, tooMany } from '../lib/ratelimit.js';
import { json } from '../lib/security.js';
import { CLIENT_EVENTS, SOURCES, track } from '../lib/metrics.js';

// POST /api/report        { reason, details, excerpt }
//   "Report this result" on AI-written text. Google Play requires apps that
//   generate content with AI to let people flag offensive output from inside
//   the app. Reports are saved and emailed to support@getscopeshield.app.
// POST /api/client-error  { message, source, line, stack, page }
//   Browser errors, so problems on contractors' phones show up in the Netlify
//   function logs (and a daily-capped sample is kept in Blobs).

const REASONS = new Set(['offensive', 'wrong', 'unsafe', 'other']);
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

async function report(request, context) {
    const limit = await hit('report', clientIp(request, context), { max: 10, windowMs: 60 * 60 * 1000 });
    if (!limit.allowed) return tooMany(limit.retryAfter);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const reason = REASONS.has(body.reason) ? body.reason : 'other';
    const user = await getVerifiedUser(request);
    const entry = {
        id: randomBytes(8).toString('hex'),
        at: new Date().toISOString(),
        reason,
        details: clip(body.details, 1000),
        excerpt: clip(body.excerpt, 4000),
        reporter: user?.email || null,
    };
    await getStore({ name: 'content-reports', consistency: 'strong' }).setJSON(`${entry.at}-${entry.id}`, entry);
    await sendEmail({
        to: 'support@getscopeshield.app',
        subject: `AI content report (${reason})`,
        html: brandedEmail({
            eyebrow: 'Content report',
            title: `Someone reported an AI result: ${reason}`,
            paragraphs: [entry.details || '(no details given)', `Excerpt: ${entry.excerpt.slice(0, 1500) || '(none)'}`],
            rows: [['Reporter', entry.reporter || 'not signed in'], ['Report ID', entry.id], ['When', entry.at]],
        }),
    });
    return json({ ok: true });
}

async function clientError(request, context) {
    const limit = await hit('client-error', clientIp(request, context), { max: 20, windowMs: 60 * 60 * 1000 });
    if (!limit.allowed) return json({ ok: true });
    let body;
    try { body = await request.json(); } catch { return json({ ok: true }); }
    const entry = {
        at: new Date().toISOString(),
        message: clip(body.message, 500),
        source: clip(body.source, 300),
        line: Number(body.line) || null,
        stack: clip(body.stack, 2000),
        page: clip(body.page, 300),
        ua: clip(request.headers.get('user-agent'), 300),
    };
    console.error('Client error', JSON.stringify(entry));
    const day = entry.at.slice(0, 10);
    const store = getStore({ name: 'client-errors' });
    const { blobs } = await store.list({ prefix: `${day}/` });
    if (blobs.length < 200) await store.setJSON(`${day}/${randomBytes(6).toString('hex')}`, entry);
    return json({ ok: true });
}

// POST /api/event  { name, source }
//   Anonymous page counters (no cookies, no IDs): which pages are visited and
//   where visitors came from, so launch channels can be compared.
async function clientEvent(request, context) {
    const limit = await hit('event', clientIp(request, context), { max: 120, windowMs: 60 * 60 * 1000 });
    if (!limit.allowed) return new Response(null, { status: 204 });
    let body;
    try { body = JSON.parse(await request.text()); } catch { return new Response(null, { status: 204 }); }
    const name = CLIENT_EVENTS.has(body?.name) ? body.name : null;
    if (name) {
        const source = SOURCES.has(body?.source) ? body.source : 'other';
        const counted = name === 'visit' || name === 'guide_visit' ? `${name}:${source}` : name;
        const work = track(counted);
        if (typeof context?.waitUntil === 'function') context.waitUntil(work); else await work;
    }
    return new Response(null, { status: 204 });
}

export default async (request, context) => {
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    try {
        const path = new URL(request.url).pathname;
        if (path.endsWith('/event')) return await clientEvent(request, context);
        return path.endsWith('/report') ? await report(request, context) : await clientError(request, context);
    } catch (error) {
        console.error('Feedback error', error?.message);
        return json({ error: 'Could not send right now. Please try again.' }, 503);
    }
};

export const config = { path: ['/api/report', '/api/client-error', '/api/event'] };
