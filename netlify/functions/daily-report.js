import { getStore } from '@netlify/blobs';
import { dayCounts, today } from '../lib/metrics.js';
import { brandedEmail, sendEmail } from '../lib/mailer.js';

// Every morning: yesterday's numbers and anything that needs attention,
// emailed to the owner. Runs on Netlify's scheduler (12:00 UTC = 7am Eastern).

const env = name => (typeof Netlify !== 'undefined' && Netlify.env?.get(name)) || process.env[name] || '';

const LABELS = [
    ['Visits to the app', k => k.startsWith('visit:')],
    ['Visits to guides', k => k.startsWith('guide_visit:')],
    ['Opened from a guide example', k => k === 'deeplink_open'],
    ['Asked to sign up before generating', k => k === 'signup_prompt'],
    ['Create account clicks', k => k === 'signup_click'],
    ['Sign-up emails sent', k => k === 'signup_email'],
    ['Accounts created', k => k === 'account_created'],
    ['Free previews generated', k => k === 'generate_preview'],
    ['Free scopes used (new accounts)', k => k === 'generate_free'],
    ['Paid scopes generated', k => k === 'generate_full'],
    ['Generation failures', k => k === 'generate_failed'],
    ['Sent for signature', k => k === 'approval_sent'],
    ['Automatic reminders sent to clients', k => k === 'reminder_sent'],
    ['Signed by clients', k => k === 'approval_signed'],
    ['Checkout clicks', k => k === 'checkout_click'],
    ['New subscriptions', k => k === 'purchase_subscription'],
    ['5-Pack purchases', k => k === 'purchase_pack'],
    ['Subscribers who hit the monthly New Scope limit', k => k === 'monthly_limit_hit'],
    ['Top-up purchases', k => k === 'purchase_topup'],
    ['Tester codes redeemed', k => k === 'tester_code_redeemed'],
    ['Cancellations', k => k === 'subscription_canceled'],
];

export function summarize(counts) {
    const sum = test => Object.entries(counts).filter(([k]) => test(k)).reduce((n, [, v]) => n + v, 0);
    const rows = LABELS.map(([label, test]) => [label, String(sum(test))]);
    const sources = ['visit:', 'guide_visit:'].flatMap(prefix => Object.entries(counts).filter(([k]) => k.startsWith(prefix)))
        .reduce((acc, [k, v]) => { const s = k.split(':')[1]; acc[s] = (acc[s] || 0) + v; return acc; }, {});
    const topSources = Object.entries(sources).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([s, v]) => `${s} ${v}`).join(', ');
    const providers = Object.entries(counts).filter(([k]) => k.startsWith('ai:')).map(([k, v]) => `${k.slice(3)} ${v}`).join(', ');
    const warnings = [];
    if (sum(k => k === 'generate_failed') > 0) warnings.push(`${sum(k => k === 'generate_failed')} scope generations failed.`);
    if ((counts['ai:make_fallback'] || 0) > 0) warnings.push(`Anthropic failed ${counts['ai:make_fallback']} times and Make was used instead.`);
    return { rows, topSources, providers, warnings };
}

async function countPrefix(storeName, prefix) {
    try {
        const { blobs } = await getStore({ name: storeName }).list({ prefix });
        return blobs.length;
    } catch { return 0; }
}

export async function buildReport(date = new Date(Date.now() - 24 * 60 * 60 * 1000)) {
    const day = today(date);
    const counts = await dayCounts(day);
    const { rows, topSources, providers, warnings } = summarize(counts);
    const clientErrors = await countPrefix('client-errors', `${day}/`);
    const reports = await countPrefix('content-reports', day);
    if (clientErrors > 0) warnings.push(`${clientErrors} browser errors were reported (Netlify function logs show the details).`);
    if (reports > 0) warnings.push(`${reports} AI results were reported by users.`);
    rows.push(['Browser errors', String(clientErrors)], ['AI content reports', String(reports)]);
    return {
        day,
        subject: `BuildOath Quotes daily report · ${day}${warnings.length ? ' · needs attention' : ''}`,
        html: brandedEmail({
            eyebrow: 'Daily report',
            title: `Yesterday on BuildOath Quotes (${day}, UTC)`,
            paragraphs: [
                warnings.length ? `Needs attention: ${warnings.join(' ')}` : 'Nothing needs attention.',
                `Where visits came from: ${topSources || 'no visits recorded'}.`,
                `AI provider used: ${providers || 'no scopes generated'}.`,
            ],
            rows,
            footnote: 'Counts only: no names, emails or job details are stored for these numbers.',
        }),
    };
}

export default async () => {
    const report = await buildReport();
    const result = await sendEmail({ to: env('REPORT_EMAIL') || 'support@buildoath.com', subject: report.subject, html: report.html });
    if (!result.sent) console.error('Daily report not sent', result.reason);
    return new Response(null, { status: 204 });
};

export const config = { schedule: '0 12 * * *' };
