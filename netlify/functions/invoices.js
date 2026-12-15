import { getStore } from '@netlify/blobs';
import { randomBytes } from 'node:crypto';
import { getVerifiedUser, resolveAccess } from '../lib/entitlements.js';
import { json } from '../lib/security.js';
import { LIMITS, hit, tooMany } from '../lib/ratelimit.js';
import { track } from '../lib/metrics.js';
import { buildJob, linkInvoice, money, ownerKey, readOwnedJob, toCents, updateJSON } from '../lib/jobs.js';

// Invoices made in one tap from a signed job.
//
// The amounts come from the signed records on the server: the signed quote's
// price plus every signed change order linked to the job. The contractor only
// chooses the due date, how much was already paid, and an optional note.
// No card payments yet: the client pays the contractor the way they agreed.

const invoices = () => getStore({ name: 'invoices', consistency: 'strong' });
const invoiceIndex = () => getStore({ name: 'invoices-by-owner', consistency: 'strong' });
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const DUE_DAYS = new Set([0, 7, 14, 30]);
const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function publicView(record) {
    const { owner, ...rest } = record;
    return rest;
}

function addDays(date, days) {
    const next = new Date(date);
    next.setUTCDate(next.getUTCDate() + days);
    return next.toISOString().slice(0, 10);
}

async function createInvoice(request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to make invoices.' }, 401);
    const limit = await hit('invoice-create', user.id, LIMITS.invoiceCreate);
    if (!limit.allowed) return tooMany(limit.retryAfter, 'You have made a lot of invoices in the last hour. Try again shortly.');
    const access = await resolveAccess(user);
    // Same rule as sending documents for signature.
    if (access.plan === 'none' && !access.record?.packSessions?.length && !(access.freeUsed > 0)) {
        return json({ error: 'Invoices are part of ScopeShield Premium.' }, 402);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }

    const job = await readOwnedJob(body.jobId, user.email);
    if (!job) return json({ error: 'Invoices start from a quote your client has signed.' }, 400);
    const full = await buildJob(job);
    const symbol = full.symbol;

    const lines = [{
        kind: 'quote',
        label: 'Original quote (signed)',
        reference: job.id.slice(0, 8).toUpperCase(),
        signedAt: full.signedAt,
        amountCents: full.originalCents || 0,
        amount: money(full.originalCents || 0, symbol),
    }];
    for (const co of full.changeOrders.filter(c => c.status === 'approved')) {
        lines.push({
            kind: 'change-order',
            label: co.number ? `Change order ${co.number} (signed)` : 'Change order (signed)',
            reference: co.id.slice(0, 8).toUpperCase(),
            signedAt: co.signedAt,
            amountCents: co.amountCents || 0,
            amount: money(co.amountCents || 0, symbol),
        });
    }
    const unsigned = full.changeOrders.filter(c => c.status !== 'approved').length;
    const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
    if (subtotalCents <= 0) return json({ error: 'The signed quote has no price to invoice. Add a price to the quote first.' }, 400);

    const paidCents = Math.min(toCents(body.paid) ?? 0, subtotalCents);
    const balanceCents = subtotalCents - paidCents;
    const dueDays = DUE_DAYS.has(Number(body.dueDays)) ? Number(body.dueDays) : 14;
    const now = new Date();
    const id = randomBytes(16).toString('base64url');

    // Invoice numbers count up per contractor: INV-0001, INV-0002, ...
    const counter = await updateJSON(invoiceIndex(), ownerKey(user.email), index => {
        const next = index || { next: 1, ids: [] };
        next.number = next.next;
        next.next += 1;
        next.ids = [id, ...next.ids].slice(0, 500);
        return next;
    });
    const number = `INV-${String(counter.number).padStart(4, '0')}`;

    const record = {
        id,
        owner: user.email,
        number,
        jobId: job.id,
        title: job.title,
        clientName: job.clientName,
        contractor: clean(body.contractor, 400) || job.contractor || '',
        symbol,
        issueDate: now.toISOString().slice(0, 10),
        dueDays,
        dueDate: addDays(now, dueDays),
        lines,
        unsignedChangeOrders: unsigned,
        subtotalCents,
        subtotal: money(subtotalCents, symbol),
        paidCents,
        paid: money(paidCents, symbol),
        balanceCents,
        balance: money(balanceCents, symbol),
        note: clean(body.note, 600),
        createdAt: now.toISOString(),
    };
    await invoices().setJSON(id, record, { onlyIfNew: true });
    const url = new URL(`/invoice/${id}`, request.url).href;
    await linkInvoice(job.id, { id, number, createdAt: record.createdAt, dueDate: record.dueDate, subtotal: record.subtotal, balance: record.balance, url });
    await track('invoice_created');
    return json({ id, url, invoice: publicView(record) }, 201);
}

async function readOne(id) {
    const record = await invoices().get(id, { type: 'json' });
    if (!record) return json({ error: 'This invoice was not found.' }, 404);
    return json({ invoice: publicView(record) });
}

export default async (request, context) => {
    const id = context?.params?.id;
    try {
        if (!id) {
            if (request.method === 'POST') return await createInvoice(request);
            return json({ error: 'Method not allowed.' }, 405);
        }
        if (!ID_PATTERN.test(id)) return json({ error: 'This invoice was not found.' }, 404);
        if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
        return await readOne(id);
    } catch (error) {
        console.error('Invoices error', error?.message);
        return json({ error: 'Something went wrong. Please try again.' }, 503);
    }
};

export const config = { path: ['/api/invoices', '/api/invoices/:id'] };
