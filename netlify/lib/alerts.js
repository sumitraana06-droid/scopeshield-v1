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
