import { brandedEmail, sendEmail } from './mailer.js';

// Emails the contractor the moment a client signs, through the ScopeShield
// mailer (Make → Zoho, from support@buildoath.com). See mailer.js.

// What to call a document in an email: the same word the signing page uses.
export const documentKind = record => record.mode === 'Change Order'
    ? 'change order'
    : (/^quote/i.test(record.title || '') ? 'quote' : 'scope of work');

export function buildSignedEmail(record, viewUrl) {
    const signer = record.approval?.name || 'Your client';
    const kind = documentKind(record);
    const when = new Date(record.approval?.approvedAt || Date.now()).toLocaleString('en-US', {
        dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York',
    });
    const rows = [
        ['Client / job', record.clientName],
        ['Price', record.price],
        ['Add-ons chosen', (record.approval?.addons || []).map(a => a.description).join('; ')],
        ['Timeline', record.timeline],
        ['Payment', record.paymentSplit],
        ['New contract total', record.contract?.total],
        ['Signed', `${when} (Eastern)`],
        ['Reference', record.id.slice(0, 8).toUpperCase()],
    ].filter(([, value]) => value);

    const subject = `${signer} signed your ${kind}${record.price ? ` · ${record.price}` : ''}`;
    const html = brandedEmail({
        preheader: `Signed ${when}. The signing record is saved.`,
        eyebrow: 'Signed',
        title: `${signer} signed your ${kind}`,
        paragraphs: [record.mode === 'Change Order'
            ? 'Extra work, priced and signed.'
            : 'If they ask for more, tap Change order on this job before you start.'],
        rows,
        button: { label: 'View signed document', url: viewUrl },
        footnote: 'The signing record (name, time, IP address, device and a fingerprint of the exact document) is saved with it.',
    });
    return { subject, html };
}

/** Never throws: a failed email must not undo or block a signature. */
export async function sendSignedAlert(record, viewUrl, options) {
    if (!record?.owner) return { sent: false, reason: 'no-owner' };
    const { subject, html } = buildSignedEmail(record, viewUrl);
    return sendEmail({ to: record.owner, subject, html }, options);
}

const docName = record => (record.mode === 'Change Order' ? 'change order' : (record.quoteNumber ? `quote ${record.quoteNumber}` : 'quote'));
const clientOf = record => record.clientName || 'Your client';

// The first time the client opens the signing link.
export function buildOpenedEmail(record, viewUrl) {
    const who = clientOf(record);
    const subject = `${who} opened your ${docName(record)}`;
    const html = brandedEmail({
        preheader: 'A good moment to check in while it is fresh.',
        eyebrow: 'Opened',
        title: `${who} opened your ${docName(record)}`,
        paragraphs: ['They are looking at it now or just did. A quick call or text while it is fresh often gets it signed.'],
        rows: [
            ['Client / job', record.clientName],
            ['Price', record.price],
            ['Phone', record.clientPhone],
            ['Email', record.clientEmail],
        ].filter(([, value]) => value),
        button: { label: 'See what they see', url: viewUrl },
        footnote: 'You get this email once per quote. Your own visits to the link are not counted when you are signed in to BuildOath Quotes on that device.',
    });
    return { subject, html };
}

// A message the client typed in the chat box on the signing page.
export function buildQuestionEmail(record, entry, viewUrl) {
    const who = entry.name || clientOf(record);
    const subject = `Question from ${who} about your ${docName(record)}`;
    const html = brandedEmail({
        preheader: entry.message.slice(0, 90),
        eyebrow: 'Question',
        title: `${who} has a question`,
        paragraphs: [entry.message],
        rows: [
            ['About', `${docName(record)}${record.price ? ` · ${record.price}` : ''}`],
            ['Their contact', entry.contact || record.clientEmail || record.clientPhone],
        ].filter(([, value]) => value),
        button: { label: 'Reply on the quote', url: `${viewUrl}#reply` },
        footnote: 'Your reply shows up right under their question on the quote, and we email it to them if they left an email. Open the button on a phone or computer where you are signed in to BuildOath Quotes. Replying to this email goes to BuildOath Quotes support, not to your client.',
    });
    return { subject, html };
}

// The contractor answered in the chat box: tell the client.
export const businessName = record => String(record.contractor || '').split('\n').map(line => line.trim()).find(Boolean) || 'Your contractor';

export function buildReplyEmail(record, entry, viewUrl, firstName = '') {
    const business = businessName(record);
    const kind = documentKind(record);
    const subject = `${business} answered your question`;
    const html = brandedEmail({
        preheader: entry.message.slice(0, 90),
        eyebrow: 'Reply',
        title: `${business} answered your question`,
        paragraphs: [`Hi${firstName ? ' ' + firstName : ''}, here is their answer about the ${kind}${record.quoteNumber ? ' ' + record.quoteNumber : ''}:`, entry.message],
        button: { label: `Open the ${kind}`, url: viewUrl },
        footnote: `To answer back, use the question box on the ${kind}. Replying to this email goes to BuildOath Quotes support, not to ${business}.`,
    });
    return { subject, html };
}

/** Never throws. */
export async function sendOpenedAlert(record, viewUrl, options) {
    if (!record?.owner) return { sent: false, reason: 'no-owner' };
    const { subject, html } = buildOpenedEmail(record, viewUrl);
    return sendEmail({ to: record.owner, subject, html }, options);
}

/** Never throws. */
export async function sendQuestionAlert(record, entry, viewUrl, options) {
    if (!record?.owner) return { sent: false, reason: 'no-owner' };
    const { subject, html } = buildQuestionEmail(record, entry, viewUrl);
    return sendEmail({ to: record.owner, subject, html }, options);
}

/** Never throws. */
export async function sendReplyAlert(record, entry, to, viewUrl, firstName, options) {
    if (!to) return { sent: false, reason: 'no-email' };
    const { subject, html } = buildReplyEmail(record, entry, viewUrl, firstName);
    return sendEmail({ to, subject, html }, options);
}
