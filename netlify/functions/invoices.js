import { getStore } from '@netlify/blobs';
import { randomBytes } from 'node:crypto';
import { getVerifiedUser, resolveAccess } from '../lib/entitlements.js';
import { json } from '../lib/security.js';
import { LIMITS, hit, tooMany } from '../lib/ratelimit.js';
import { track } from '../lib/metrics.js';
import { buildJob, linkInvoice, money, ownerKey, readOwnedJob, toCents, updateInvoiceLink, updateJSON } from '../lib/jobs.js';
import { documentDetails } from '../lib/profile.js';
import { fetchBadge } from '../lib/groundproof.js';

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

const today = () => new Date().toISOString().slice(0, 10);
export function invoiceStatus(record) {
    if (record.balanceCents <= 0) return 'paid';
    if (today() > record.dueDate) return 'overdue';
    return record.paidCents > 0 ? 'part-paid' : 'unpaid';
}

function publicView(record) {
    const { owner, contact, ...rest } = record;
    return { ...rest, status: invoiceStatus(record), logoUrl: record.logoId ? `/api/media/${record.logoId}` : null };
}

// The amounts a line carries: total, and the tax inside it.
const lineMoney = (totalCents, subtotalCents, taxCents, symbol) => ({
    amountCents: totalCents || 0,
    amount: money(totalCents || 0, symbol),
    subtotalCents: subtotalCents ?? totalCents ?? 0,
    taxCents: taxCents || 0,
});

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
        taxLabel: full.originalTaxLabel || '',
        ...lineMoney(full.originalCents, full.originalSubtotalCents, full.originalTaxCents, symbol),
    }];
    for (const co of full.changeOrders.filter(c => c.status === 'approved')) {
        lines.push({
            kind: 'change-order',
            label: co.number ? `Change order ${co.number} (signed)` : 'Change order (signed)',
            reference: co.id.slice(0, 8).toUpperCase(),
            signedAt: co.signedAt,
            taxLabel: co.taxLabel || '',
            ...lineMoney(co.amountCents, co.subtotalCents, co.taxCents, symbol),
        });
    }
    const unsigned = full.changeOrders.filter(c => c.status !== 'approved').length;
    const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
    if (subtotalCents <= 0) return json({ error: 'The signed quote has no price to invoice. Add a price to the quote first.' }, 400);

    const taxCents = lines.reduce((sum, line) => sum + line.taxCents, 0);
    const labels = [...new Set(lines.filter(l => l.taxCents).map(l => l.taxLabel))];
    const details = await documentDetails(user.email);
    const groundproof = await fetchBadge(details.groundproofBadge);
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
        // subtotal is the contract total (tax included), as on older invoices.
        subtotalCents,
        subtotal: money(subtotalCents, symbol),
        preTaxCents: subtotalCents - taxCents,
        preTax: money(subtotalCents - taxCents, symbol),
        taxCents,
        tax: money(taxCents, symbol),
        taxLabel: labels.length === 1 ? labels[0] : (taxCents ? 'Tax' : ''),
        ...(details.taxNumber ? { taxNumber: details.taxNumber } : {}),
        ...(details.logoId ? { logoId: details.logoId } : {}),
        ...(groundproof ? { groundproof } : {}),
        quoteNumber: job.quoteNumber || null,
        contact: { email: job.clientEmail || job.approval?.clientEmail || '', phone: job.clientPhone || '' },
        payments: paidCents ? [{ amountCents: paidCents, amount: money(paidCents, symbol), date: now.toISOString().slice(0, 10), note: 'Paid before this invoice' }] : [],
        paidCents,
        paid: money(paidCents, symbol),
        balanceCents,
        balance: money(balanceCents, symbol),
        note: clean(body.note, 600),
        createdAt: now.toISOString(),
    };
    await invoices().setJSON(id, record, { onlyIfNew: true });
    const url = new URL(`/invoice/${id}`, request.url).href;
    await linkInvoice(job.id, { id, number, createdAt: record.createdAt, dueDate: record.dueDate, subtotal: record.subtotal, balance: record.balance, balanceCents, url });
    await track('invoice_created');
    return json({ id, url, invoice: publicView(record) }, 201);
}

// The contractor's invoices, newest first, with what is still owed.
async function listMine(request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to see your invoices.' }, 401);
    const index = await invoiceIndex().get(ownerKey(user.email), { type: 'json' });
    const records = (await Promise.all((index?.ids || []).slice(0, 60).map(id => invoices().get(id, { type: 'json' }))))
        .filter(r => r && r.owner === user.email);
    return json({
        invoices: records.map(r => ({
            id: r.id,
            number: r.number,
            jobId: r.jobId,
            title: r.title,
            clientName: r.clientName,
            issueDate: r.issueDate,
            dueDate: r.dueDate,
            subtotal: r.subtotal,
            balance: r.balance,
            balanceCents: r.balanceCents,
            symbol: r.symbol,
            status: invoiceStatus(r),
            contact: r.contact || { email: '', phone: '' },
            url: new URL(`/invoice/${r.id}`, request.url).href,
        })),
    });
}

// The contractor records money received: part of it, or "mark paid" for all.
async function recordPayment(id, request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to record payments.' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const existing = await invoices().get(id, { type: 'json' });
    if (!existing || existing.owner !== user.email) return json({ error: 'This invoice was not found.' }, 404);
    if (existing.balanceCents <= 0) return json({ error: 'This invoice is already paid in full.' }, 409);
    const asked = body.full === true ? existing.balanceCents : toCents(body.amount);
    if (!asked || asked <= 0) return json({ error: 'Enter the amount you received.' }, 400);
    let error = null;
    const updated = await updateJSON(invoices(), id, record => {
        if (!record) return undefined;
        const amountCents = Math.min(asked, record.balanceCents);
        if (amountCents <= 0) { error = 'This invoice is already paid in full.'; return undefined; }
        record.payments = [...(record.payments || []), {
            amountCents,
            amount: money(amountCents, record.symbol),
            date: today(),
            note: clean(body.note, 120),
        }].slice(-50);
        record.paidCents += amountCents;
        record.paid = money(record.paidCents, record.symbol);
        record.balanceCents -= amountCents;
        record.balance = money(record.balanceCents, record.symbol);
        if (record.balanceCents <= 0) record.paidAt = new Date().toISOString();
        return record;
    });
    if (error || !updated) return json({ error: error || 'This invoice was not found.' }, 409);
    await updateInvoiceLink(updated.jobId, id, { balance: updated.balance, balanceCents: updated.balanceCents, paid: updated.balanceCents <= 0 });
    await track(updated.balanceCents <= 0 ? 'invoice_paid' : 'invoice_payment');
    return json({ invoice: publicView(updated) });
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
            if (request.method === 'GET') return await listMine(request);
            return json({ error: 'Method not allowed.' }, 405);
        }
        if (!ID_PATTERN.test(id)) return json({ error: 'This invoice was not found.' }, 404);
        if (new URL(request.url).pathname.endsWith('/payment')) {
            if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
            return await recordPayment(id, request);
        }
        if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
        return await readOne(id);
    } catch (error) {
        console.error('Invoices error', error?.message);
        return json({ error: 'Something went wrong. Please try again.' }, 503);
    }
};

export const config = { path: ['/api/invoices', '/api/invoices/:id', '/api/invoices/:id/payment'] };
