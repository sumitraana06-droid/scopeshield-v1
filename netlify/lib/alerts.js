import nodemailer from 'nodemailer';

// Emails the contractor the moment a client signs.
//
// Sent through Zoho Mail SMTP from the ScopeShield address. Configure these
// Netlify environment variables (Site configuration → Environment variables):
//   ZOHO_SMTP_USER  the mailbox, e.g. support@getscopeshield.app
//   ZOHO_SMTP_PASS  an app-specific password created in Zoho Mail
//   ZOHO_SMTP_HOST  optional, default smtp.zoho.com (smtp.zohocloud.ca for
//                   Zoho's Canada data centre, smtp.zoho.eu for Europe)
// Until they are set, alerts are skipped and signing still works.

const env = name => (typeof Netlify !== 'undefined' ? Netlify.env.get(name) : process.env[name]) || '';

const escapeHtml = value => String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function alertsConfigured() {
    return Boolean(env('ZOHO_SMTP_USER') && env('ZOHO_SMTP_PASS'));
}

export function buildSignedEmail(record, viewUrl) {
    const signer = record.approval?.name || 'Your client';
    const kind = record.mode === 'Change Order' ? 'change order' : 'scope of work';
    const when = new Date(record.approval?.approvedAt || Date.now()).toLocaleString('en-US', {
        dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York',
    });
    const ref = record.id.slice(0, 8).toUpperCase();
    const facts = [
        ['Client / job', record.clientName],
        ['Price', record.price],
        ['Timeline', record.timeline],
        ['Payment', record.paymentSplit],
        ['New contract total', record.contract?.total],
        ['Signed', `${when} (Eastern)`],
        ['Reference', ref],
    ].filter(([, value]) => value);

    const subject = `${signer} signed your ${kind}${record.price ? ` · ${record.price}` : ''}`;
    const text = [
        `${signer} just signed your ${kind}.`,
        '',
        ...facts.map(([label, value]) => `${label}: ${value}`),
        '',
        `View the signed document: ${viewUrl}`,
        '',
        'The signing record (name, time, IP address, device and document fingerprint) is saved with it.',
        '',
        'Sent with ScopeShield · getscopeshield.app',
    ].join('\n');

    const rows = facts.map(([label, value]) =>
        `<tr><td style="padding:6px 0;color:#5A5F6B;font-size:14px">${escapeHtml(label)}</td><td style="padding:6px 0;text-align:right;font-size:14px;font-weight:600">${escapeHtml(value)}</td></tr>`
    ).join('');
    const html = `<!doctype html><html><body style="margin:0;background:#F7F5F2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#16181D">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#FFFFFF;border:1px solid #E3E0DA;border-radius:18px;padding:28px">
<tr><td>
<p style="margin:0 0 4px;font-size:12px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#057A55">Signed</p>
<h1 style="margin:0 0 18px;font-size:22px;line-height:1.25;letter-spacing:-.02em">${escapeHtml(signer)} signed your ${escapeHtml(kind)}</h1>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #ECE9E3;border-bottom:1px solid #ECE9E3;margin-bottom:20px">${rows}</table>
<a href="${escapeHtml(viewUrl)}" style="display:inline-block;background:#0061FE;color:#FFFFFF;text-decoration:none;font-weight:700;font-size:15px;padding:13px 20px;border-radius:12px">View signed document</a>
<p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:#5A5F6B">The signing record (name, time, IP address, device and a fingerprint of the exact document) is saved with it.</p>
</td></tr></table>
<p style="margin:16px 0 0;font-size:12px;color:#5A5F6B">Sent with <a href="https://getscopeshield.app" style="color:#16181D">ScopeShield</a></p>
</td></tr></table></body></html>`;

    return { subject, text, html };
}

/** Never throws: a failed email must not undo or block a signature. */
export async function sendSignedAlert(record, viewUrl, { transport } = {}) {
    if (!record?.owner) return { sent: false, reason: 'no-owner' };
    if (!transport && !alertsConfigured()) return { sent: false, reason: 'not-configured' };
    try {
        const mailer = transport || nodemailer.createTransport({
            host: env('ZOHO_SMTP_HOST') || 'smtp.zoho.com',
            port: Number(env('ZOHO_SMTP_PORT')) || 465,
            secure: (Number(env('ZOHO_SMTP_PORT')) || 465) === 465,
            auth: { user: env('ZOHO_SMTP_USER'), pass: env('ZOHO_SMTP_PASS') },
            connectionTimeout: 8000,
            greetingTimeout: 8000,
            socketTimeout: 10000,
        });
        const { subject, text, html } = buildSignedEmail(record, viewUrl);
        const from = env('ALERT_FROM') || `ScopeShield <${env('ZOHO_SMTP_USER') || 'support@getscopeshield.app'}>`;
        await mailer.sendMail({ from, to: record.owner, subject, text, html });
        return { sent: true };
    } catch (error) {
        console.error('Signed alert email failed', record.id, error?.message);
        return { sent: false, reason: 'send-failed' };
    }
}
