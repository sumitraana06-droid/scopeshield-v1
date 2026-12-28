// Sends ScopeShield emails through the "ScopeShield mailer (Zoho)" Make
// scenario, which delivers them from support@getscopeshield.app.
//
// Netlify environment variables (secret, functions scope):
//   MAILER_WEBHOOK_URL  the Make webhook address
//   MAILER_KEY          shared secret; Make drops any request without it
// The repository is public, so neither value may ever appear in the code.

const env = name => (typeof Netlify !== 'undefined' ? Netlify.env.get(name) : process.env[name]) || '';

export const escapeHtml = value => String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function mailerConfigured() {
    return Boolean(env('MAILER_WEBHOOK_URL') && env('MAILER_KEY'));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Never throws. Returns { sent: boolean, reason? }.
 * replyTo: where the recipient's reply should go (the contractor, on emails
 * to clients). Passed to the mailer scenario, which sets the Reply-To header.
 */
export async function sendEmail({ to, subject, html, replyTo }, { fetchImpl = fetch } = {}) {
    if (!to || !subject || !html) return { sent: false, reason: 'incomplete' };
    if (!mailerConfigured()) return { sent: false, reason: 'not-configured' };
    try {
        const response = await fetchImpl(env('MAILER_WEBHOOK_URL'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: env('MAILER_KEY'), to, subject, html, ...(replyTo && EMAIL.test(replyTo) ? { replyTo } : {}) }),
            signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) {
            console.error('Mailer rejected email', response.status, subject);
            return { sent: false, reason: `status-${response.status}` };
        }
        return { sent: true };
    } catch (error) {
        console.error('Mailer unreachable', error?.message);
        return { sent: false, reason: 'unreachable' };
    }
}

const LOGO = `<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td><img src="https://getscopeshield.app/icon-192.png" width="30" height="30" alt="" style="display:block;border-radius:8px;border:0"></td>
<td style="padding-left:10px;font:800 17px -apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;letter-spacing:-.02em;color:#16181D">ScopeShield</td>
</tr></table>`;

/**
 * One consistent, branded layout for every email ScopeShield sends.
 * Inline styles and tables only, so it renders in Gmail, Outlook and Apple Mail.
 */
// contact: { name, email } of the contractor, on emails sent to their client.
// The client is pointed to the contractor rather than to ScopeShield support.
export function brandedEmail({ preheader = '', eyebrow = '', title, paragraphs = [], button, rows = [], footnote = '', footLink, contact }) {
    const contactEmail = contact?.email && EMAIL.test(contact.email) ? contact.email : '';
    const contactHtml = contactEmail
        ? `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#3D424D">Questions about the work? Email ${escapeHtml(contact.name || 'your contractor')} at <a href="mailto:${escapeHtml(contactEmail)}" style="color:#0061FE">${escapeHtml(contactEmail)}</a>.</p>`
        : '';
    const rowHtml = rows.length
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #ECE9E3;border-bottom:1px solid #ECE9E3;margin:4px 0 22px">${rows.map(([label, value]) =>
            `<tr><td style="padding:7px 0;color:#5A5F6B;font-size:14px">${escapeHtml(label)}</td><td style="padding:7px 0;text-align:right;font-size:14px;font-weight:600;color:#16181D">${escapeHtml(value)}</td></tr>`).join('')}</table>`
        : '';
    const buttonHtml = button
        ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 22px"><tr><td style="border-radius:12px;background:#0061FE"><a href="${escapeHtml(button.url)}" style="display:inline-block;padding:14px 24px;color:#FFFFFF;text-decoration:none;font-weight:700;font-size:15px;border-radius:12px">${escapeHtml(button.label)}</a></td></tr></table>
<p style="margin:0 0 18px;font-size:12px;line-height:1.5;color:#5A5F6B">Button not working? Copy this link into your browser:<br><a href="${escapeHtml(button.url)}" style="color:#0061FE;word-break:break-all">${escapeHtml(button.url)}</a></p>`
        : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#F7F5F2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#16181D">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F5F2;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="padding:0 6px 16px">${LOGO}</td></tr>
<tr><td style="background:#FFFFFF;border:1px solid #E3E0DA;border-radius:18px;padding:30px 28px">
${eyebrow ? `<p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#0061FE">${escapeHtml(eyebrow)}</p>` : ''}
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.25;letter-spacing:-.02em;color:#16181D">${escapeHtml(title)}</h1>
${paragraphs.map(p => `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3D424D">${escapeHtml(p)}</p>`).join('')}
${rowHtml}${buttonHtml}${contactHtml}
${footnote ? `<p style="margin:0;font-size:12px;line-height:1.5;color:#5A5F6B">${escapeHtml(footnote)}</p>` : ''}
${footLink ? `<p style="margin:10px 0 0;font-size:12px;line-height:1.5"><a href="${escapeHtml(footLink.url)}" style="color:#5A5F6B">${escapeHtml(footLink.label)}</a></p>` : ''}
</td></tr>
<tr><td style="padding:18px 6px 0;font-size:12px;line-height:1.6;color:#5A5F6B;text-align:center">
<a href="https://getscopeshield.app" style="color:#16181D;font-weight:700;text-decoration:none">ScopeShield</a> · Scopes and signed change orders for contractors<br>
${contactEmail ? 'Questions about ScopeShield itself? Write to' : 'Questions? Reply to this email or write to'} <a href="mailto:support@getscopeshield.app" style="color:#5A5F6B">support@getscopeshield.app</a>
</td></tr></table></td></tr></table></body></html>`;
}
