import { getStore } from '@netlify/blobs';
import { normalizeEmail } from './entitlements.js';

// Jobs: a quote (New Scope) the client has signed becomes a job.
//
// Change orders sent from a job carry its id (record.jobId), and the job keeps
// a short list of them in the "job-links" store, together with a summary of
// each invoice made for it. Everything money-related on a job card or an
// invoice is worked out here, on the server, from the signed records.

export const approvalsStore = () => getStore({ name: 'approvals', consistency: 'strong' });
export const approvalsIndex = () => getStore({ name: 'approvals-by-owner', consistency: 'strong' });
export const jobLinks = () => getStore({ name: 'job-links', consistency: 'strong' });
export const ownerKey = email => encodeURIComponent(normalizeEmail(email));
export const APPROVAL_ID = /^[A-Za-z0-9_-]{22}$/;

// "$12,000" → 1200000 cents. Anything without a number → null.
export function toCents(value) {
    const text = String(value ?? '');
    const cleaned = text.replace(/[^0-9.]/g, '');
    if (!/[0-9]/.test(cleaned)) return null;
    const n = Number.parseFloat(cleaned);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n * 100);
}

// A change order can be a credit that lowers the contract (the client drops
// some work). It is written with a leading minus sign, or in accounting
// brackets: "-$500" and "($500)" are both -50000 cents.
const CREDIT_SIGN = /^\s*[-\u2212\u2013(]/;
export function toSignedCents(value) {
    const cents = toCents(value);
    if (cents === null) return null;
    return CREDIT_SIGN.test(String(value ?? '')) ? -cents : cents;
}

// The currency sign the contractor typed ("$", "CA$", "€"), "$" by default.
export function symbolOf(value) {
    const match = String(value ?? '').trim().replace(/^[-\u2212\u2013(]\s*/, '').match(/^[^0-9\s.,-]+/);
    return match ? match[0].slice(0, 4) : '$';
}

export function money(cents, symbol = '$') {
    // Always with cents, so "$1,356.00" lines up with "$13,756.62" beside it.
    const n = (Number(cents) || 0) / 100;
    const sign = cents < 0 ? '-' : '';
    return sign + symbol + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export const isJob = record => Boolean(record && record.mode === 'New Scope' && record.status === 'approved' && record.approval);

// Updates a JSON blob with a compare-and-swap loop.
export async function updateJSON(store, key, change) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
        const existing = await store.getWithMetadata(key, { type: 'json' });
        const next = change(existing?.data ? structuredClone(existing.data) : null);
        if (next === undefined) return existing?.data ?? null;
        const write = existing
            ? await store.setJSON(key, next, { onlyIfMatch: existing.etag })
            : await store.setJSON(key, next, { onlyIfNew: true });
        if (write.modified) return next;
    }
    throw new Error('Busy, try again');
}

export async function linkChangeOrder(jobId, changeOrderId) {
    await updateJSON(jobLinks(), jobId, links => {
        const next = links || { changeOrders: [], invoices: [] };
        if (!next.changeOrders.includes(changeOrderId)) next.changeOrders.push(changeOrderId);
        return next;
    });
}

export async function linkInvoice(jobId, summary) {
    await updateJSON(jobLinks(), jobId, links => {
        const next = links || { changeOrders: [], invoices: [] };
        next.invoices = [summary, ...(next.invoices || [])].slice(0, 50);
        return next;
    });
}

// Keeps the job's short invoice summary in step after a payment.
export async function updateInvoiceLink(jobId, invoiceId, patch) {
    await updateJSON(jobLinks(), jobId, links => {
        if (!links?.invoices?.some(inv => inv.id === invoiceId)) return undefined;
        links.invoices = links.invoices.map(inv => (inv.id === invoiceId ? { ...inv, ...patch } : inv));
        return links;
    });
}

// A signed job owned by this contractor, or null.
export async function readOwnedJob(jobId, email) {
    if (!APPROVAL_ID.test(String(jobId || ''))) return null;
    const record = await approvalsStore().get(jobId, { type: 'json' });
    if (!record || record.owner !== email || !isJob(record)) return null;
    return record;
}

// A signed record's money: total (what the client pays), and the part of it
// that is tax. Records from before tax was tracked count as all pre-tax.
export function amountsOf(record) {
    const a = record?.amounts;
    if (a && Number.isFinite(a.totalCents)) return { totalCents: a.totalCents, subtotalCents: a.subtotalCents, taxCents: a.taxCents || 0, taxLabel: a.taxLabel || '' };
    const total = record?.mode === 'Change Order' ? toSignedCents(record?.price) : toCents(record?.price);
    return { totalCents: total, subtotalCents: total, taxCents: 0, taxLabel: '' };
}

function changeOrderView(record, url) {
    const a = amountsOf(record);
    return {
        id: record.id,
        number: record.changeOrderNumber || null,
        title: record.title,
        price: record.price,
        amountCents: a.totalCents,
        subtotalCents: a.subtotalCents,
        taxCents: a.taxCents,
        taxLabel: a.taxLabel,
        status: record.status,
        createdAt: record.createdAt,
        signedAt: record.approval?.approvedAt || null,
        signedBy: record.approval?.name || null,
        url: url(record.id),
    };
}

// The full money picture of one job: original price, each change order,
// and the contract total (original + signed change orders).
export async function buildJob(job, { url = id => `/approve/${id}`, known = new Map() } = {}) {
    const links = (await jobLinks().get(job.id, { type: 'json' })) || { changeOrders: [], invoices: [] };
    const records = await Promise.all(links.changeOrders.map(id => known.get(id) || approvalsStore().get(id, { type: 'json' })));
    const changeOrders = records
        .filter(r => r && r.jobId === job.id && r.owner === job.owner && r.status !== 'withdrawn')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(r => changeOrderView(r, url));
    const symbol = symbolOf(job.price);
    const original = amountsOf(job);
    const originalCents = original.totalCents;
    const signedExtra = changeOrders.filter(c => c.status === 'approved').reduce((sum, c) => sum + (c.amountCents || 0), 0);
    const pendingExtra = changeOrders.filter(c => c.status !== 'approved').reduce((sum, c) => sum + (c.amountCents || 0), 0);
    const contractTotalCents = (originalCents || 0) + signedExtra;
    return {
        id: job.id,
        title: job.title,
        quoteNumber: job.quoteNumber || null,
        clientName: job.clientName,
        clientEmail: job.clientEmail || job.approval?.clientEmail || '',
        clientPhone: job.clientPhone || '',
        price: job.price,
        timeline: job.timeline,
        paymentSplit: job.paymentSplit,
        contractor: job.contractor,
        symbol,
        createdAt: job.createdAt,
        signedAt: job.approval?.approvedAt,
        signedBy: job.approval?.name,
        url: url(job.id),
        originalCents,
        originalSubtotalCents: original.subtotalCents,
        originalTaxCents: original.taxCents,
        originalTaxLabel: original.taxLabel,
        changeOrders,
        pendingCents: pendingExtra,
        contractTotalCents,
        contractTotal: money(contractTotalCents, symbol),
        invoices: links.invoices || [],
    };
}

// Every signed job of this contractor, newest signature first.
export async function listJobs(email, options = {}) {
    const entry = await approvalsIndex().get(ownerKey(email), { type: 'json' });
    const ids = entry?.ids || [];
    const records = (await Promise.all(ids.map(id => approvalsStore().get(id, { type: 'json' })))).filter(r => r && r.owner === email);
    const known = new Map(records.map(r => [r.id, r]));
    const jobs = await Promise.all(records.filter(isJob).map(job => buildJob(job, { ...options, known })));
    return jobs.sort((a, b) => String(b.signedAt).localeCompare(String(a.signedAt)));
}
