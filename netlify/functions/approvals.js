import { getStore } from '@netlify/blobs';
import { createHash, randomBytes } from 'node:crypto';
import { getVerifiedUser, normalizeEmail, resolveAccess } from '../lib/entitlements.js';
import { json } from '../lib/security.js';
import { LIMITS, clientIp, hit, tooMany } from '../lib/ratelimit.js';
import { businessName, documentKind, sendOpenedAlert, sendQuestionAlert, sendReplyAlert, sendSignedAlert } from '../lib/alerts.js';
import { brandedEmail, sendEmail } from '../lib/mailer.js';
import { track } from '../lib/metrics.js';
import { buildJob, jobLinks, linkChangeOrder, money, readOwnedJob, symbolOf, toCents, toSignedCents, updateJSON } from '../lib/jobs.js';
import { contractorContact, documentDetails } from '../lib/profile.js';
import { ownedMediaIds } from '../lib/media.js';
import { isPreview, newReminders, reminderQueue, remindersView, switchReminders } from '../lib/reminders.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// The signer can ask for their own copy; it links back to the signed page.
async function sendClientCopy(record, viewUrl) {
    const email = record.approval?.clientEmail;
    if (!email) return { sent: false, reason: 'no-email' };
    const kind = documentKind(record);
    const { replyTo, shown } = await contractorContact(record.owner);
    const when = new Date(record.approval.approvedAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York' });
    const rows = [
        ['Quote', record.quoteNumber],
        ['Price', record.price],
        ['Includes tax', record.amounts?.taxCents ? `${money(record.amounts.taxCents, record.amounts.symbol)} (${record.amounts.taxLabel})` : ''],
        ['Timeline', record.timeline],
        ['Add-ons chosen', addonSummary(record.approval.addons)],
        ['Payment', record.paymentSplit],
        ['Deposit', depositLine(record)],
        ['New contract total', record.contract?.total],
        ['Signed by', record.approval.name],
        ['Signed', `${when} (Eastern)`],
        ['Reference', record.id.slice(0, 8).toUpperCase()],
    ].filter(([, v]) => v);
    return sendEmail({
        to: email,
        replyTo,
        subject: `Your signed ${kind}${record.price ? ` · ${record.price}` : ''}`,
        html: brandedEmail({
            preheader: 'Your copy of what you signed.',
            eyebrow: 'Your copy',
            title: `Your signed ${kind}`,
            paragraphs: [`Thanks, ${record.approval.name}. Here is your copy of the ${kind} you just signed. Keep this email for your records.`],
            rows,
            button: { label: 'View the signed document', url: viewUrl },
            footnote: shown ? '' : 'Questions about the work itself? Contact your contractor directly.',
            contact: shown ? { name: businessName(record), email: shown } : null,
        }),
    });
}

// When the contractor edits and resends a quote, the client gets an email
// saying it changed, what changed, and a button to the new version.
export async function sendUpdatedQuoteEmail(record, viewUrl) {
    const email = record.clientEmail;
    if (!email) return { sent: false, reason: 'no-email' };
    const business = String(record.contractor || '').split('\n').map(line => line.trim()).find(Boolean) || 'Your contractor';
    const kind = record.mode === 'Change Order' ? 'change order' : (/^Quote/i.test(record.title || '') ? 'quote' : 'scope of work');
    const ref = record.quoteNumber ? ` ${record.quoteNumber}` : '';
    const first = String(record.clientName || '').trim().split(/[\s—-]/)[0];
    const c = record.changes || {};
    const sentOn = c.previousSentAt ? new Date(c.previousSentAt).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'America/New_York' }) : '';
    const rows = (c.facts || []).map(f => [f.label, `${f.from || '—'} → ${f.to || '—'}`]);
    const lines = (c.added?.length || 0) + (c.removed?.length || 0);
    if (lines) rows.push(['Line items', `${lines} added, removed or changed`]);
    if (!rows.length && record.price) rows.push(['Price', record.price]);
    const { replyTo, shown } = await contractorContact(record.owner);
    return sendEmail({
        to: email,
        replyTo,
        subject: `Updated ${kind}${ref} from ${business}`,
        html: brandedEmail({
            preheader: `${business} updated the ${kind} they sent you.`,
            eyebrow: 'Updated ' + kind,
            title: `Your ${kind} was updated`,
            paragraphs: [
                `Hi${first ? ' ' + first : ''}, ${business} updated the ${kind}${ref} they sent you${sentOn ? ` on ${sentOn}` : ''}. The earlier version can no longer be signed.`,
                rows.length ? 'Here is what changed. Every change is also listed at the top of the page.' : 'Open it to see the latest version.',
            ],
            rows,
            button: { label: `Review the updated ${kind}`, url: viewUrl },
            footnote: `You received this because ${business} sent you a ${kind} through ScopeShield.`,
            contact: shown ? { name: business, email: shown } : null,
        }),
    });
}

// Client approval links.
//
// A paying contractor turns a finished scope into a link. The client opens it
// on any phone, types their name, ticks the consent box and taps Approve. We
// keep an audit record of what was approved (the exact text and its SHA-256
// fingerprint), who typed their name, when, from which IP address and device.
// That is the evidence electronic-signature laws such as the US ESIGN Act /
// UETA and Canada's provincial electronic commerce acts look for: intent to
// sign, consent to do business electronically, and a record tied to the
// document. It is not legal advice; contractors should confirm local rules.

const MAX_TEXT = 20000;
// The contractor's editable copy of what they sent (the on-screen document and
// the form fields), so they can open it again, change it and resend it. Owner
// only: it is never part of the client's view.
const MAX_EDITOR_HTML = 300000;
const EDITOR_FIELDS = ['mode', 'client_name', 'client_email', 'client_phone', 'language', 'tone', 'price', 'timeline', 'payment_split', 'original_contract', 'co_tax'];

function editorSnapshot(input) {
    if (!input || typeof input !== 'object' || typeof input.html !== 'string') return null;
    const html = input.html.trim();
    if (!html || html.length > MAX_EDITOR_HTML) return null;
    const fields = {};
    for (const key of EDITOR_FIELDS) {
        const value = clean(input.fields?.[key], 400);
        if (value) fields[key] = value;
    }
    const link = input.linkedJob && typeof input.linkedJob === 'object' ? {
        id: clean(input.linkedJob.id, 60),
        name: clean(input.linkedJob.name, 200),
        contractTotal: clean(input.linkedJob.contractTotal, 60),
    } : null;
    return { html, fields, ...(link?.id ? { linkedJob: link } : {}) };
}
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

const approvals = () => getStore({ name: 'approvals', consistency: 'strong' });
const ownerIndex = () => getStore({ name: 'approvals-by-owner', consistency: 'strong' });

const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const fingerprint = text => createHash('sha256').update(text, 'utf8').digest('hex');
const ownerKey = email => encodeURIComponent(normalizeEmail(email));

// Price before tax, the tax, and the total, worked out here from the
// pre-tax amount and the rate the contractor picked. A change order may be a
// credit (signed: true), which makes every amount negative.
export function amountsFrom(input, priceText, { signed = false } = {}) {
    if (!input || typeof input !== 'object') return null;
    const subtotalCents = signed ? toSignedCents(input.subtotal) : toCents(input.subtotal);
    if (subtotalCents === null) return null;
    const rate = Number(input.taxRate);
    const taxRate = Number.isFinite(rate) && rate > 0 && rate <= 0.25 ? Math.round(rate * 100000) / 100000 : 0;
    const taxCents = Math.round(subtotalCents * taxRate);
    return {
        symbol: symbolOf(input.subtotal || priceText),
        subtotalCents,
        taxRate,
        taxLabel: taxRate ? clean(input.taxLabel, 40) || 'Tax' : '',
        taxCents,
        totalCents: subtotalCents + taxCents,
    };
}

// Optional add-ons: lines the contractor priced but left out of the total.
// The client ticks the ones they want when signing; the server, not the page,
// works out the final total from the ticked ids.
const MAX_ADDONS = 12;
const ADDON_ID = /^a\d{1,2}$/;

export function cleanAddons(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    for (const item of input) {
        if (out.length >= MAX_ADDONS) break;
        const description = clean(item?.description, 160);
        const amountCents = toCents(item?.amount);
        if (!description || !amountCents || amountCents <= 0 || amountCents > 100000000) continue;
        out.push({ id: `a${out.length + 1}`, description, amountCents });
    }
    return out;
}

// The quote's amounts once the ticked add-ons are added, taxed at the
// quote's own rate.
export function amountsWithAddons(amounts, chosen) {
    const extra = chosen.reduce((sum, a) => sum + a.amountCents, 0);
    const subtotalCents = amounts.subtotalCents + extra;
    const taxCents = Math.round(subtotalCents * (amounts.taxRate || 0));
    return { ...amounts, subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

const addonSummary = list => (list || []).map(a => `${a.description} (${money(a.amountCents, '$')})`).join('; ');

// The deposit asked for on signing: a share of the total, paid straight to
// the contractor by Interac e-Transfer. No money passes through ScopeShield.
export function cleanDeposit(input) {
    const percent = Math.round(Number(input?.percent) * 100) / 100;
    return Number.isFinite(percent) && percent > 0 && percent <= 100 ? { percent } : null;
}

export function depositCents(record) {
    if (!record?.deposit?.percent || !record.amounts) return null;
    return Math.round(record.amounts.totalCents * record.deposit.percent / 100);
}

function depositLine(record) {
    const cents = depositCents(record);
    if (cents === null) return '';
    const how = record.etransfer ? ` by Interac e-Transfer to ${record.etransfer}` : '';
    return `${money(cents, record.amounts.symbol)} (${record.deposit.percent}%)${how}`;
}

// What changed between a sent quote and the version that replaces it, so the
// client can see it at a glance: the headline facts, then any lines of the
// document that were added or taken out.
// The client message is left out of what's compared: it is a note to the
// client, not part of the agreement, and newer versions no longer include it.
function docLines(text) {
    const lines = [];
    let inMessage = false;
    for (const raw of String(text || '').split('\n')) {
        const line = raw.trim();
        if (line === 'CLIENT MESSAGE') { inMessage = true; continue; }
        if (/^[—-]+$/.test(line)) { inMessage = false; continue; }
        if (!inMessage && line.length > 1) lines.push(line);
    }
    return lines;
}
// "$1,130" and "$1,130.00" are the same amount.
const sameLine = line => line.replace(/(\$\s?[\d,]+)(?![\d,]*\.\d)/g, '$1.00');
const sameAmount = (a, b) => (a || '') === (b || '') || (toCents(a) !== null && toCents(a) === toCents(b) && symbolOf(a) === symbolOf(b));

export function changesBetween(old, next) {
    const facts = [
        ['Price', old.price, next.price, true],
        ['Timeline', old.timeline, next.timeline, false],
        ['Payment', old.paymentSplit, next.paymentSplit, false],
        ['New contract total', old.contract?.total, next.contract?.total, true],
    ].filter(([, a, b, money]) => (money ? !sameAmount(a, b) : (a || '') !== (b || ''))).map(([label, from, to]) => ({ label, from: from || '', to: to || '' }));
    const before = docLines(old.document);
    const after = docLines(next.document);
    const beforeKeys = new Set(before.map(sameLine));
    const afterKeys = new Set(after.map(sameLine));
    const added = after.filter(line => !beforeKeys.has(sameLine(line))).slice(0, 15).map(line => line.slice(0, 240));
    const removed = before.filter(line => !afterKeys.has(sameLine(line))).slice(0, 15).map(line => line.slice(0, 240));
    if (!facts.length && !added.length && !removed.length) return { none: true, previousSentAt: old.createdAt };
    return { facts, added, removed, previousSentAt: old.createdAt };
}

const today = () => new Date().toISOString().slice(0, 10);
export const isExpired = record => Boolean(record.validUntil && record.status === 'pending' && today() > record.validUntil);
const mediaUrl = id => `/api/media/${id}`;

function publicView(record) {
    return {
        quoteNumber: record.quoteNumber || null,
        validUntil: record.validUntil || null,
        expired: isExpired(record),
        amounts: record.amounts || null,
        addons: (record.addons || []).map(({ id, description, amountCents }) => ({ id, description, amountCents })),
        deposit: record.deposit ? { percent: record.deposit.percent, cents: depositCents(record) } : null,
        etransfer: record.etransfer || '',
        taxNumber: record.taxNumber || '',
        logoUrl: record.logoId ? mediaUrl(record.logoId) : null,
        photos: (record.photos || []).map(mediaUrl),
        id: record.id,
        status: record.status,
        title: record.title,
        mode: record.mode,
        clientName: record.clientName,
        price: record.price,
        timeline: record.timeline,
        paymentSplit: record.paymentSplit,
        contract: record.contract,
        jobId: record.jobId || null,
        changeOrderNumber: record.changeOrderNumber || null,
        document: record.document,
        contractor: record.contractor,
        documentHash: record.documentHash,
        createdAt: record.createdAt,
        revision: record.revision || 1,
        // An old link to a quote that was edited and resent opens the new one.
        replacedBy: record.status === 'withdrawn' && record.replacedBy ? record.replacedBy : null,
        changes: record.changes || null,
        approval: record.approval
            ? { name: record.approval.name, approvedAt: record.approval.approvedAt, addons: record.approval.addons || [] }
            : null,
    };
}

// Only the client may sign. The contractor who sent a document is recognised
// two ways: by their session, and by a cookie this server leaves in browsers
// where they used ScopeShield. The cookie still works after they sign out or
// the session runs out. It only ever takes the right to sign away, so there is
// nothing to gain from forging it, and page scripts can't read it.
const SENDER_COOKIE = 'ss_sender';
const senderMark = email => fingerprint(`scopeshield-sender:${normalizeEmail(email)}`).slice(0, 32);

function senderMarks(request) {
    const match = /(?:^|;\s*)ss_sender=([^;]+)/.exec(request.headers.get('cookie') || '');
    return match ? match[1].split('.').filter(mark => /^[a-f0-9]{32}$/.test(mark)) : [];
}

function senderCookie(request, email) {
    const mark = senderMark(email);
    const marks = [mark, ...senderMarks(request).filter(m => m !== mark)].slice(0, 10);
    return { 'Set-Cookie': `${SENDER_COOKIE}=${marks.join('.')}; Path=/api/approvals; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax` };
}

async function isSender(request, record) {
    return senderMarks(request).includes(senderMark(record.owner)) || await isOwner(request, record);
}

// Puts a quote on the list the daily reminder run reads. Never from a deploy
// preview: those share the live data and must not lead to client emails.
async function queueReminders(id, context) {
    if (!isPreview(context)) await reminderQueue().setJSON(id, { at: new Date().toISOString() });
}

async function createApproval(request, context) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to send approval links.' }, 401);
    const limit = await hit('approval-create', user.id, LIMITS.approvalCreate);
    if (!limit.allowed) return tooMany(limit.retryAfter, 'You have sent a lot of signing links in the last hour. Try again shortly.');
    const access = await resolveAccess(user);
    // Paid plans, past 5-Pack buyers, and accounts that have used a free scope.
    if (access.plan === 'none' && !access.record?.packSessions?.length && !(access.freeUsed > 0)) {
        return json({ error: 'Approval links are part of ScopeShield Premium.' }, 402);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }

    const document = clean(body.document, MAX_TEXT);
    if (document.length < 20) return json({ error: 'Generate a scope before sending it for approval.' }, 400);

    const mode = body.mode === 'Change Order' ? 'Change Order' : 'New Scope';

    // Editing a quote that was already sent: the new version takes the old
    // one's place (same quote number, same job), and the old link opens it.
    let replacing = null;
    if (body.replaces !== undefined && body.replaces !== null && body.replaces !== '') {
        if (typeof body.replaces !== 'string' || !ID_PATTERN.test(body.replaces)) return json({ error: 'That quote was not found.' }, 400);
        const existing = await approvals().getWithMetadata(body.replaces, { type: 'json' });
        const old = existing?.data;
        if (!old || old.owner !== user.email) return json({ error: 'That quote was not found.' }, 400);
        if (old.status === 'approved') return json({ error: 'Your client already signed this one, so it can no longer be changed. Add a change order to the job instead.' }, 409);
        if (old.status === 'withdrawn') return json({ error: 'This quote was already replaced by a newer version. Open the newest one from Jobs.' }, 409);
        if (old.mode !== mode) return json({ error: `This was sent as a ${old.mode === 'Change Order' ? 'change order' : 'quote'}. Switch back to that to resend it.` }, 400);
        replacing = { record: old, etag: existing.etag };
    }

    // A change order started from a signed job is linked to it.
    let job = null;
    let changeOrderNumber = null;
    if (replacing?.record.jobId) {
        job = await readOwnedJob(replacing.record.jobId, user.email);
        changeOrderNumber = replacing.record.changeOrderNumber || null;
    } else if (mode === 'Change Order' && body.jobId) {
        job = await readOwnedJob(body.jobId, user.email);
        if (!job) return json({ error: 'That job was not found. Pick it again, or choose "Not in ScopeShield".' }, 400);
        const links = await jobLinks().get(job.id, { type: 'json' });
        changeOrderNumber = (links?.changeOrders?.length || 0) + 1;
    }

    const id = randomBytes(16).toString('base64url');
    const details = await documentDetails(user.email);
    const amounts = amountsFrom(body.amounts, body.price, { signed: mode === 'Change Order' });
    // Add-ons and a deposit need the quote's amounts to price against.
    const addons = amounts ? cleanAddons(body.addons) : [];
    // A change order on a signed job takes the client and the contract total
    // from the job itself, not from what the phone remembered.
    let jobContract = null;
    if (job) {
        const built = await buildJob(job);
        if (amounts) {
            const original = built.contractTotalCents;
            jobContract = {
                original: money(original, built.symbol),
                change: (amounts.totalCents < 0 ? '' : '+') + money(amounts.totalCents, built.symbol),
                total: money(original + amounts.totalCents, built.symbol),
            };
        }
        body.clientName = clean(body.clientName, 120) || job.clientName || '';
        body.clientEmail = clean(body.clientEmail, 254) || job.clientEmail || job.approval?.clientEmail || '';
        body.clientPhone = clean(body.clientPhone, 40) || job.clientPhone || '';
    }
    const deposit = amounts && amounts.totalCents > 0 ? cleanDeposit(body.deposit) : null;
    const photos = await ownedMediaIds(user.email, body.photos);
    const createdAt = new Date();
    // Quotes are numbered per contractor (Q-0001, ...) and reserve the id in
    // the contractor's list at the same time.
    const index = await updateJSON(ownerIndex(), ownerKey(user.email), entry => {
        const next = entry || { ids: [] };
        next.ids = [id, ...(next.ids || [])].slice(0, 100);
        if (mode === 'New Scope' && !replacing) {
            next.nextQuote = (next.nextQuote || 1);
            next.quoteNumber = next.nextQuote;
            next.nextQuote += 1;
        }
        return next;
    });
    const validUntil = mode === 'New Scope'
        ? new Date(createdAt.getTime() + details.validDays * 86400000).toISOString().slice(0, 10)
        : null;
    const record = {
        id,
        owner: user.email,
        status: 'pending',
        title: clean(body.title, 140) || 'Scope of work',
        mode,
        ...(job ? { jobId: job.id, changeOrderNumber } : {}),
        clientName: clean(body.clientName, 120),
        price: amounts ? money(amounts.totalCents, amounts.symbol) : clean(body.price, 60),
        ...(amounts ? { amounts } : {}),
        ...(addons.length ? { addons } : {}),
        ...(deposit ? { deposit } : {}),
        ...(deposit && details.etransfer ? { etransfer: details.etransfer } : {}),
        ...(mode === 'New Scope' ? { quoteNumber: replacing?.record.quoteNumber || `Q-${String(index.quoteNumber).padStart(4, '0')}`, validUntil } : {}),
        ...(replacing ? { revision: (replacing.record.revision || 1) + 1, replaces: replacing.record.id } : {}),
        ...(details.taxNumber ? { taxNumber: details.taxNumber } : {}),
        ...(details.logoId ? { logoId: details.logoId } : {}),
        ...(photos.length ? { photos } : {}),
        clientEmail: EMAIL_PATTERN.test(clean(body.clientEmail, 254)) ? clean(body.clientEmail, 254).toLowerCase() : '',
        clientPhone: clean(body.clientPhone, 40),
        timeline: clean(body.timeline, 120),
        paymentSplit: clean(body.paymentSplit, 120),
        contract: jobContract || (body.contract && typeof body.contract === 'object' ? {
            original: clean(body.contract.original, 60),
            change: clean(body.contract.change, 60),
            total: clean(body.contract.total, 60),
        } : null),
        contractor: clean(body.contractor, 400),
        document,
        documentHash: fingerprint(document),
        createdAt: createdAt.toISOString(),
        approval: null,
    };
    // Only an explicit tick turns reminders on, so an older copy of the app
    // that never showed the box can't start them.
    const reminders = newReminders({ wanted: body.autoRemind, clientEmail: record.clientEmail, at: record.createdAt, replacing: replacing?.record });
    if (reminders) record.reminders = reminders;
    const editor = editorSnapshot(body.editor);
    if (editor) record.editor = editor;
    if (replacing) record.changes = changesBetween(replacing.record, record);
    // The conversation about the quote carries over to the new version, with
    // a line in it saying what this update changed, so both sides can follow
    // the questions and the edits in one place.
    if (replacing) record.questions = [...(replacing.record.questions || []), updateEntry(record, createdAt)].slice(-MAX_MESSAGES);

    if (replacing) {
        // Retire the old version first, only if it is still unsigned. If the
        // client signs it in the same moment, their signature wins.
        const old = { ...replacing.record, status: 'withdrawn', withdrawnAt: createdAt.toISOString(), replacedBy: id };
        const result = await approvals().setJSON(old.id, old, { onlyIfMatch: replacing.etag });
        if (!result.modified) return json({ error: 'This quote changed while you were editing it (your client may have just signed it). Open Jobs to check.' }, 409);
    }
    await approvals().setJSON(id, record, { onlyIfNew: true });
    if (job) await linkChangeOrder(job.id, id);
    if (reminders?.on) {
        try { await queueReminders(id, context); } catch (error) {
            // The quote itself is sent; show reminders as off instead of promising them.
            console.error('Could not queue reminders', error?.message);
            record.reminders = { ...reminders, on: false };
            await approvals().setJSON(id, record);
        }
    }
    await track('approval_sent');

    const url = new URL(`/approve/${id}`, request.url).href;
    // A resent quote: email the client that it changed (when we have their email).
    const clientEmailed = replacing && record.clientEmail ? (await sendUpdatedQuoteEmail(record, url)).sent : false;
    return json({ id, url, approval: publicView(record), reminders: remindersView(record), ...(replacing ? { clientEmailed, clientEmail: clientEmailed ? record.clientEmail : '' } : {}) }, 201, senderCookie(request, user.email));
}

async function listMine(request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to see your approvals.' }, 401);
    const entry = await ownerIndex().get(ownerKey(user.email), { type: 'json' });
    const ids = (entry?.ids || []).slice(0, 30);
    const records = await Promise.all(ids.map(id => approvals().get(id, { type: 'json' })));
    return json({
        approvals: records.filter(Boolean).map(record => ({
            id: record.id,
            status: record.status,
            title: record.title,
            clientName: record.clientName,
            price: record.price,
            mode: record.mode,
            jobId: record.jobId || null,
            quoteNumber: record.quoteNumber || null,
            changeOrderNumber: record.changeOrderNumber || null,
            validUntil: record.validUntil || null,
            expired: isExpired(record),
            clientEmail: record.clientEmail || record.approval?.clientEmail || '',
            clientPhone: record.clientPhone || '',
            createdAt: record.createdAt,
            revision: record.revision || 1,
            replacedBy: record.replacedBy || null,
            views: record.views ? { first: record.views.first, last: record.views.last, count: record.views.count } : null,
            questions: (record.questions || []).slice(-3),
            reminders: remindersView(record),
            approval: record.approval ? { name: record.approval.name, approvedAt: record.approval.approvedAt, addons: record.approval.addons || [] } : null,
            url: new URL(`/approve/${record.id}`, request.url).href,
        })),
    }, 200, senderCookie(request, user.email));
}

// The contractor's signing certificate: the full audit record, owner only.
async function certificate(id, request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to view this certificate.' }, 401);
    const record = await approvals().get(id, { type: 'json' });
    if (!record || record.owner !== user.email) return json({ error: 'Certificate not found.' }, 404);
    return json({
        certificate: {
            ...publicView(record),
            approval: record.approval ? {
                name: record.approval.name,
                approvedAt: record.approval.approvedAt,
                ip: record.approval.ip,
                userAgent: record.approval.userAgent,
                consentText: record.approval.consentText,
                documentHash: record.approval.documentHash,
                clientEmail: record.approval.clientEmail || null,
                addons: record.approval.addons || [],
            } : null,
            quotedAmounts: record.quotedAmounts || null,
            views: record.views || null,
            questions: record.questions || [],
        },
    });
}

// What the contractor needs to open a sent quote again and edit it. Owner only.
async function editCopy(id, request) {
    const user = await getVerifiedUser(request);
    if (!user) return json({ error: 'Sign in to edit your quotes.' }, 401);
    const record = await approvals().get(id, { type: 'json' });
    if (!record || record.owner !== user.email) return json({ error: 'That quote was not found.' }, 404);
    return json({
        quote: {
            id: record.id,
            status: record.status,
            expired: isExpired(record),
            replacedBy: record.replacedBy || null,
            mode: record.mode,
            title: record.title,
            quoteNumber: record.quoteNumber || null,
            revision: record.revision || 1,
            jobId: record.jobId || null,
            clientName: record.clientName || '',
            clientEmail: record.clientEmail || '',
            clientPhone: record.clientPhone || '',
            price: record.price || '',
            timeline: record.timeline || '',
            paymentSplit: record.paymentSplit || '',
            photos: record.photos || [],
            createdAt: record.createdAt,
            url: new URL(`/approve/${record.id}`, request.url).href,
            editor: record.editor || null,
            // null: sent before reminders existed, so there is no choice to keep.
            remind: record.reminders ? record.reminders.on : null,
            remindersStoppedFor: record.reminders?.stoppedByClient ? record.clientEmail : '',
        },
    });
}

async function readOne(id, request) {
    const record = await approvals().get(id, { type: 'json' });
    if (!record) return json({ error: 'This approval link was not found.' }, 404);
    return json({ approval: publicView(record), sender: await isSender(request, record) });
}

async function approve(id, request, context) {
    const limit = await hit('approval-sign', clientIp(request, context), LIMITS.approvalSign);
    if (!limit.allowed) return tooMany(limit.retryAfter, 'Too many attempts. Please wait a few minutes and try again.');
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const name = clean(body.name, 120);
    const clientEmail = clean(body.clientEmail, 254).toLowerCase();
    if (clientEmail && !EMAIL_PATTERN.test(clientEmail)) return json({ error: 'That email address does not look right.' }, 400);
    if (name.length < 2) return json({ error: 'Type your full name to approve.' }, 400);
    if (body.consent !== true) return json({ error: 'Tick the box to confirm you agree.' }, 400);

    const store = approvals();
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const existing = await store.getWithMetadata(id, { type: 'json' });
        if (!existing) return json({ error: 'This approval link was not found.' }, 404);
        const record = existing.data;
        if (record.status === 'approved') return json({ approval: publicView(record), alreadyApproved: true });
        if (record.status === 'withdrawn') return json({ error: 'This document was withdrawn by the contractor and can no longer be signed.' }, 410);
        if (await isSender(request, record)) {
            return json({ error: 'You sent this document, so you can\'t sign it. Your client needs to open the link on their own phone or computer.', sender: true }, 403);
        }
        if (isExpired(record)) return json({ error: 'This quote has expired. Ask your contractor for an updated quote.' }, 410);
        if (body.documentHash && body.documentHash !== record.documentHash) {
            return json({ error: 'This document changed. Reload the page and review it again.' }, 409);
        }
        const offered = record.addons || [];
        const picked = Array.isArray(body.addons) ? body.addons.filter(x => typeof x === 'string' && ADDON_ID.test(x)) : [];
        if (picked.some(x => !offered.some(a => a.id === x))) {
            return json({ error: 'This quote changed. Reload the page and review it again.' }, 409);
        }
        const chosen = offered.filter(a => picked.includes(a.id));
        if (chosen.length && record.amounts) {
            // The signed total is the quote plus what the client ticked.
            record.quotedAmounts = record.amounts;
            record.amounts = amountsWithAddons(record.amounts, chosen);
            record.price = money(record.amounts.totalCents, record.amounts.symbol);
            const originalCents = record.contract ? toCents(record.contract.original) : null;
            if (originalCents !== null) {
                record.contract = {
                    ...record.contract,
                    change: (record.amounts.totalCents < 0 ? '' : '+') + money(record.amounts.totalCents, record.amounts.symbol),
                    total: money(originalCents + record.amounts.totalCents, record.amounts.symbol),
                };
            }
        }
        record.status = 'approved';
        record.approval = {
            name,
            approvedAt: new Date().toISOString(),
            ip: request.headers.get('x-nf-client-connection-ip') || context?.ip || '',
            userAgent: clean(request.headers.get('user-agent'), 300),
            consentText: offered.length
                ? 'I have read this document, agree to it with the optional add-ons I ticked, and agree to sign it electronically.'
                : 'I have read this document, agree to it, and agree to sign it electronically.',
            documentHash: record.documentHash,
            clientEmail: clientEmail || null,
            ...(offered.length ? { addons: chosen.map(({ id, description, amountCents }) => ({ id, description, amountCents })) } : {}),
        };
        const result = await store.setJSON(id, record, { onlyIfMatch: existing.etag });
        if (result.modified) {
            // Tell the contractor straight away. Runs after the response when the
            // platform allows it, and can never undo or delay the signature.
            const viewUrl = new URL(`/approve/${id}`, request.url).href;
            const notifications = Promise.all([sendSignedAlert(record, viewUrl), sendClientCopy(record, viewUrl), track('approval_signed')]);
            if (typeof context?.waitUntil === 'function') context.waitUntil(notifications);
            else await notifications;
            return json({ approval: publicView(record) });
        }
    }
    return json({ error: 'Could not save your approval. Please try again.' }, 503);
}

// The client opened the signing page. The contractor's own visits don't count. The first open sends the contractor an email.
async function viewed(id, request, context) {
    const limit = await hit('approval-view', clientIp(request, context), LIMITS.approvalView);
    if (!limit.allowed) return json({ ok: true });
    const store = approvals();
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const existing = await store.getWithMetadata(id, { type: 'json' });
        if (!existing) return json({ error: 'This approval link was not found.' }, 404);
        const record = existing.data;
        if (await isSender(request, record)) return json({ ok: true, owner: true });
        if (record.status !== 'pending') return json({ ok: true });
        const now = new Date().toISOString();
        const first = !record.views;
        record.views = { first: record.views?.first || now, last: now, count: (record.views?.count || 0) + 1 };
        const result = await store.setJSON(id, record, { onlyIfMatch: existing.etag });
        if (result.modified) {
            if (first) {
                const viewUrl = new URL(`/approve/${id}`, request.url).href;
                const notifications = Promise.all([sendOpenedAlert(record, viewUrl), track('approval_viewed')]);
                if (typeof context?.waitUntil === 'function') context.waitUntil(notifications);
                else await notifications;
            }
            return json({ ok: true });
        }
    }
    return json({ ok: true });
}

// The question box on the signing page: a small chat between the client and
// the contractor, saved on the quote, open until it is signed. Who is speaking
// is decided here: a signed-in owner replies as the contractor, everyone else
// with the link writes as the client. Phone numbers and emails the client
// leaves are never sent back to the page.
const MAX_MESSAGES = 60;
const EMAIL_IN = /[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}/;
const firstWord = name => String(name || '').trim().split(/[\s—-]/)[0] || '';

function threadView(record) {
    return (record.questions || []).map(m => ({
        from: ['contractor', 'update'].includes(m.from) ? m.from : 'client',
        name: m.from === 'update' ? businessName(record) : m.from === 'contractor' ? businessName(record) : (m.name || record.clientName || 'Client'),
        message: m.message,
        at: m.at,
    }));
}

// The line an edit-and-resend adds to the conversation.
export function updateEntry(record, at) {
    const c = record.changes || {};
    const kind = documentKind(record);
    const lines = [`Updated ${kind} sent (version ${record.revision || 2}). The earlier version can no longer be signed.`];
    for (const f of c.facts || []) lines.push(`${f.label}: ${f.from || '—'} → ${f.to || '—'}`);
    const strip = line => line.replace(/^[•→✕$]\s*/, '');
    for (const line of (c.added || []).slice(0, 5)) lines.push(`Added: ${strip(line)}`);
    for (const line of (c.removed || []).slice(0, 5)) lines.push(`Removed: ${strip(line)}`);
    const more = Math.max(0, (c.added?.length || 0) - 5) + Math.max(0, (c.removed?.length || 0) - 5);
    if (more) lines.push(`…and ${more} more line ${more === 1 ? 'change' : 'changes'}, listed at the top of the ${kind}.`);
    if (c.none) lines.push('Nothing in the document changed. A fresh copy was sent.');
    return { from: 'update', revision: record.revision || 2, message: lines.join('\n'), at: new Date(at).toISOString() };
}

const chatOpen = record => record.status === 'pending';

async function isOwner(request, record) {
    const user = await getVerifiedUser(request).catch(() => null);
    return Boolean(user && normalizeEmail(user.email) === normalizeEmail(record.owner));
}

async function readThread(id, request) {
    const record = await approvals().get(id, { type: 'json' });
    if (!record) return json({ error: 'This approval link was not found.' }, 404);
    const owner = await isOwner(request, record);
    return json({ messages: threadView(record), open: chatOpen(record), status: record.status, owner, ...(owner ? { business: businessName(record) } : {}) });
}

// Where to email the client a contractor's reply: the email they left in
// the chat most recently, otherwise the one the quote was sent to.
function clientReplyEmail(record) {
    for (const m of [...(record.questions || [])].reverse()) {
        if (m.from === 'contractor' || m.from === 'update') continue;
        const found = EMAIL_IN.exec(m.contact || '');
        if (found && EMAIL_PATTERN.test(found[0])) return found[0].toLowerCase();
    }
    return record.clientEmail || '';
}

async function postMessage(id, request, context) {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const message = clean(body.message, 1000);
    const store = approvals();
    const first = await store.get(id, { type: 'json' });
    if (!first) return json({ error: 'This approval link was not found.' }, 404);
    const owner = await isOwner(request, first);
    // Signed out in their own browser: never post the contractor as the client.
    if (!owner && await isSender(request, first)) return json({ error: 'Sign in to ScopeShield to reply as the contractor.' }, 401);
    const limit = owner
        ? await hit('approval-reply', normalizeEmail(first.owner), LIMITS.approvalReply)
        : await hit('approval-question', clientIp(request, context), LIMITS.approvalQuestion);
    if (!limit.allowed) return tooMany(limit.retryAfter, owner ? 'You have sent a lot of replies in a short time. Please wait a little.' : 'You have sent several messages already. Please wait a little, or contact your contractor directly.');
    if (message.length < (owner ? 1 : 3)) return json({ error: owner ? 'Type your reply first.' : 'Type your question first.' }, 400);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const existing = await store.getWithMetadata(id, { type: 'json' });
        if (!existing) return json({ error: 'This approval link was not found.' }, 404);
        const record = existing.data;
        if (record.status === 'withdrawn') return json({ error: 'This document was withdrawn. Contact your contractor directly.' }, 410);
        if (record.status === 'approved') return json({ error: 'This was already signed, so the question box is closed. Contact your contractor directly.' }, 409);
        const at = new Date().toISOString();
        const entry = owner
            ? { from: 'contractor', message, at }
            : { from: 'client', name: clean(body.name, 120), contact: clean(body.contact, 254), message, at };
        record.questions = [...(record.questions || []), entry].slice(-MAX_MESSAGES);
        const result = await store.setJSON(id, record, { onlyIfMatch: existing.etag });
        if (!result.modified) continue;
        const viewUrl = new URL(`/approve/${id}`, request.url).href;
        let emailed = false;
        if (owner) {
            const to = clientReplyEmail(record);
            const lastClient = [...record.questions].reverse().find(m => m.from !== 'contractor' && m.from !== 'update');
            const sending = contractorContact(record.owner).then(contact => Promise.all([sendReplyAlert(record, entry, to, viewUrl, firstWord(lastClient?.name || record.clientName), undefined, contact), track('approval_reply')]));
            emailed = Boolean(to);
            if (typeof context?.waitUntil === 'function') context.waitUntil(sending);
            else await sending;
        } else {
            const sending = Promise.all([sendQuestionAlert(record, entry, viewUrl), track('approval_question')]);
            if (typeof context?.waitUntil === 'function') context.waitUntil(sending);
            else await sending;
        }
        return json({ ok: true, messages: threadView(record), open: true, ...(owner ? { clientEmailed: emailed } : {}) });
    }
    return json({ error: 'Could not send your message. Please try again.' }, 503);
}

// Reminders on or off for one quote. The contractor can do both; a client with
// the link can only turn them off (the "stop reminders" link in the email).
async function setReminders(id, request, context) {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    if (typeof body.on !== 'boolean') return json({ error: 'Invalid request.' }, 400);
    const limit = await hit('approval-reminders', clientIp(request, context), LIMITS.approvalReminders);
    if (!limit.allowed) return tooMany(limit.retryAfter, 'Too many changes in a short time. Please wait a little.');
    const first = await approvals().get(id, { type: 'json' });
    if (!first) return json({ error: 'This approval link was not found.' }, 404);
    const owner = await isOwner(request, first);
    if (!owner && (body.on || await isSender(request, first))) return json({ error: 'Sign in to ScopeShield to change reminders.' }, 401);
    let error = null;
    const record = await updateJSON(approvals(), id, current => {
        if (!current) return undefined;
        const change = switchReminders(current, body.on, { byClient: !owner });
        error = change.error || null;
        if (error) return undefined;
        current.reminders = change.reminders;
        return current;
    });
    if (error) return json({ error }, 409);
    if (body.on) await queueReminders(id, context);
    else await reminderQueue().delete(id);
    return json({ ok: true, ...(owner ? { reminders: remindersView(record) } : {}) });
}

export default async (request, context) => {
    const id = context?.params?.id;
    const pathname = new URL(request.url).pathname;
    const isApprove = pathname.endsWith('/approve');
    const isCertificate = pathname.endsWith('/certificate');
    const isViewed = pathname.endsWith('/viewed');
    // "/question" is the address older copies of the signing page post to.
    const isMessages = pathname.endsWith('/messages') || pathname.endsWith('/question');
    const isEdit = pathname.endsWith('/edit');
    const isReminders = pathname.endsWith('/reminders');
    try {
        if (!id) {
            if (request.method === 'POST') return await createApproval(request, context);
            if (request.method === 'GET') return await listMine(request);
            return json({ error: 'Method not allowed.' }, 405);
        }
        if (!ID_PATTERN.test(id)) return json({ error: 'This approval link was not found.' }, 404);
        if (isCertificate) {
            if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
            return await certificate(id, request);
        }
        if (isMessages) {
            if (request.method === 'GET') return await readThread(id, request);
            if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
            return await postMessage(id, request, context);
        }
        if (isViewed) {
            if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
            return await viewed(id, request, context);
        }
        if (isEdit) {
            if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
            return await editCopy(id, request);
        }
        if (isReminders) {
            if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
            return await setReminders(id, request, context);
        }
        if (isApprove) {
            if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
            return await approve(id, request, context);
        }
        if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
        return await readOne(id, request);
    } catch (error) {
        console.error('Approvals error', error?.message);
        return json({ error: 'Something went wrong. Please try again.' }, 503);
    }
};

export const config = { path: ['/api/approvals', '/api/approvals/:id', '/api/approvals/:id/approve', '/api/approvals/:id/certificate', '/api/approvals/:id/edit', '/api/approvals/:id/viewed', '/api/approvals/:id/question', '/api/approvals/:id/messages', '/api/approvals/:id/reminders'] };
