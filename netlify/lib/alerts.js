import { brandedEmail, sendEmail } from './mailer.js';

// Emails the contractor the moment a client signs, through the ScopeShield
// mailer (Make → Zoho, from support@getscopeshield.app). See mailer.js.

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
        footnote: 'You get this email once per quote. Your own visits to the link are not counted when you are signed in to ScopeShield on that device.',
    });
    return { subject, html };
}

// A question the client typed on the signing page.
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
            ['Reply to', entry.contact || record.clientEmail || record.clientPhone],
        ].filter(([, value]) => value),
        button: { label: 'Open the quote', url: viewUrl },
        footnote: 'Answer your client directly by text, phone or email. Replying to this email goes to ScopeShield support, not to your client.',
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
