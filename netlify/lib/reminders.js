import { getStore } from '@netlify/blobs';
import { businessName, documentKind } from './alerts.js';
import { brandedEmail } from './mailer.js';

// Automatic reminders for unsigned quotes and change orders.
//
// When the contractor leaves "Remind my client automatically" ticked, the
// client gets a short email 2, 5 and 10 days after the quote was sent, until
// they sign. After the last one the contractor is told it is still unsigned.
//
// The state lives on the quote itself (record.reminders):
//   on       the contractor's choice; missing on quotes sent before this existed
//   from     when the days start counting
//   offset   days already used up when reminders were turned back on
//   sent     [{ step, at, state }] one entry per reminder, claimed before sending
//   stoppedByClient  the client used the "stop reminders" link
//   toldAt   when the contractor was told it is still unsigned
//
// The "reminder-queue" store lists only the quotes with reminders turned on,
// so quotes that never had the tick box can't be picked up by the daily run.

export const REMINDER_DAYS = [2, 5, 10];
const SITE = 'https://quotes.buildoath.com';
const ZONE = 'America/Toronto';

export const reminderQueue = () => getStore({ name: 'reminder-queue', consistency: 'strong' });
export const reminderLink = id => `${SITE}/approve/${id}`;

// Deploy previews share the live data, so nothing done there may lead to an
// email to a client.
export const isPreview = context => Boolean(context?.deploy?.context && context.deploy.context !== 'production');

const localDay = date => new Date(date).toLocaleDateString('en-CA', { timeZone: ZONE });
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const longDate = day => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

const isMessage = m => m.from !== 'update';
const fromClient = m => isMessage(m) && m.from !== 'contractor';

export function awaitingAnswer(record) {
    const last = (record.questions || []).filter(isMessage).at(-1);
    return Boolean(last && fromClient(last));
}

// Time spent waiting for the contractor to answer a question doesn't count
// towards the 2, 5 and 10 days.
function pausedMs(record, from) {
    let total = 0;
    let since = null;
    for (const m of (record.questions || []).filter(isMessage)) {
        const at = Math.max(Date.parse(m.at) || 0, from);
        if (fromClient(m)) since ??= at;
        else if (since !== null) { total += at - since; since = null; }
    }
    return total;
}

const lastStep = r => Math.max(-1, ...(r.sent || []).map(s => s.step));

function dueDay(record, step) {
    const r = record.reminders;
    const from = Date.parse(r.from);
    return addDays(localDay(from + pausedMs(record, from)), REMINDER_DAYS[step] - (r.offset || 0));
}

const expired = (record, now) => Boolean(record.validUntil && now.toISOString().slice(0, 10) > record.validUntil);

/** What the daily run should do with a quote: drop, skip, tell or remind. */
export function nextAction(record, now = new Date()) {
    const r = record?.reminders;
    if (!r || record.status !== 'pending' || !record.owner || !record.clientEmail || r.toldAt) return { type: 'drop' };
    if (!r.on) return { type: 'skip' };
    const last = lastStep(r);
    if (last >= REMINDER_DAYS.length - 1 || expired(record, now)) return { type: 'tell' };
    if (awaitingAnswer(record)) return { type: 'skip' };
    const today = localDay(now);
    // If a run was missed, send only the newest reminder that is due.
    for (let step = REMINDER_DAYS.length - 1; step > last; step -= 1) {
        if (dueDay(record, step) <= today) return { type: 'remind', step };
    }
    return { type: 'skip' };
}

export function newReminders({ wanted, clientEmail, at, replacing }) {
    if (!clientEmail) return null;
    // A client who asked for no more reminders keeps that on the new version.
    const stopped = Boolean(replacing?.reminders?.stoppedByClient && replacing.clientEmail === clientEmail);
    return { on: wanted === true && !stopped, from: at, sent: [], ...(stopped ? { stoppedByClient: true } : {}) };
}

/** Turns reminders on or off. Returns { error } or { reminders }. */
export function switchReminders(record, on, { byClient = false, now = new Date() } = {}) {
    const r = record.reminders || { from: now.toISOString(), sent: [] };
    if (!on) return { reminders: { ...r, on: false, ...(byClient ? { stoppedByClient: true } : {}) } };
    if (record.status !== 'pending' || expired(record, now)) return { error: 'This one is no longer waiting for a signature.' };
    if (!record.clientEmail) return { error: 'There is no client email on this one. Edit it, add their email and resend it.' };
    if (r.stoppedByClient) return { error: 'Your client asked not to get reminders about this one.' };
    const last = lastStep(r);
    if (last >= REMINDER_DAYS.length - 1) return { error: 'All the reminders for this one were already sent.' };
    const next = { ...r, on: true };
    // Turned back on after its date passed: count from today, so the client
    // doesn't get an email out of the blue.
    if (dueDay({ ...record, reminders: next }, last + 1) <= localDay(now)) {
        next.from = now.toISOString();
        next.offset = last >= 0 ? REMINDER_DAYS[last] : 0;
    }
    return { reminders: next };
}

/** What the contractor's app shows. Null when reminders can't apply. */
export function remindersView(record, now = new Date()) {
    if (record.status !== 'pending' || !record.clientEmail || expired(record, now)) return null;
    const r = record.reminders || { on: false, sent: [] };
    const last = lastStep(r);
    const finished = last >= REMINDER_DAYS.length - 1;
    const delivered = (r.sent || []).filter(s => s.state === 'sent');
    const paused = Boolean(r.on && !finished && awaitingAnswer(record));
    let next = null;
    if (r.on && !finished && !paused) {
        const day = dueDay(record, last + 1);
        const today = localDay(now);
        next = day < today ? today : day;
        if (record.validUntil && next > record.validUntil) next = null;
    }
    return { on: Boolean(r.on), stoppedByClient: Boolean(r.stoppedByClient), finished, paused, next, lastSentAt: delivered.at(-1)?.at || null };
}

const nameOf = record => `${documentKind(record)}${record.quoteNumber ? ` ${record.quoteNumber}` : ''}`;

export function buildReminderEmail(record, step) {
    const business = businessName(record);
    const kind = documentKind(record);
    const name = nameOf(record);
    const first = String(record.clientName || '').trim().split(/[\s—-]/)[0];
    const hi = `Hi${first ? ` ${first}` : ''},`;
    const sentOn = longDate(localDay(record.createdAt));
    const copy = [
        {
            subject: `Reminder: your ${name} from ${business}`,
            title: `Your ${kind} is ready to review`,
            text: `${hi} a friendly reminder that ${business} sent you ${name} on ${sentOn}. You can read it and sign it online. No account needed.`,
        },
        {
            subject: `Your ${name} from ${business} is waiting for you`,
            title: `Your ${kind} is still waiting for you`,
            text: `${hi} the ${name} that ${business} sent you on ${sentOn} hasn't been signed yet. If everything looks right, you can sign it online.`,
        },
        {
            subject: `Last reminder: your ${name} from ${business}`,
            title: `Last reminder about your ${kind}`,
            text: `${hi} this is the last reminder about the ${name} that ${business} sent you on ${sentOn}. If you'd like to go ahead, you can still sign it online.`,
        },
    ][step];
    return {
        subject: copy.subject,
        html: brandedEmail({
            preheader: `From ${business}. Read it and sign it online.`,
            eyebrow: 'Reminder',
            title: copy.title,
            paragraphs: [copy.text, `Have a question or want something changed? Use the question box on the page and ${business} will get it.`],
            rows: [
                ['From', business],
                ['Price', record.price],
                ['Timeline', record.timeline],
                ['Valid until', record.validUntil ? longDate(record.validUntil) : ''],
            ].filter(([, value]) => value),
            button: { label: `View the ${kind}`, url: reminderLink(record.id) },
            footnote: `You received this because ${business} sent you a ${kind} through BuildOath Quotes. Replying to this email goes to BuildOath Quotes support, not to ${business}.`,
            footLink: { label: `Stop reminders about this ${kind}`, url: `${reminderLink(record.id)}#stop-reminders` },
        }),
    };
}

export function buildStillUnsignedEmail(record, now = new Date()) {
    const who = record.clientName || 'Your client';
    const name = nameOf(record);
    const over = expired(record, now);
    const count = (record.reminders?.sent || []).length;
    const reminded = count ? `We sent them ${count} reminder${count === 1 ? '' : 's'}. ` : '';
    return {
        subject: over ? `Your ${name} for ${who} expired unsigned` : `${who} still hasn't signed your ${name}`,
        html: brandedEmail({
            preheader: over ? 'You can edit it and send it again.' : 'A quick call may help.',
            eyebrow: 'Still unsigned',
            title: over ? `Your ${name} expired unsigned` : `${who} still hasn't signed`,
            paragraphs: [over
                ? `${reminded}The ${name} is past its valid-until date, so it can no longer be signed. If they still want the work, open it from Jobs, tap Edit and send it again.`
                : `${reminded}We won't send any more about this ${name}. A quick call is usually the best next step.`],
            rows: [
                ['Client / job', record.clientName],
                ['Price', record.price],
                ['Phone', record.clientPhone],
                ['Email', record.clientEmail],
                ['Opened', record.views?.last ? `Last on ${longDate(localDay(record.views.last))}` : 'Not yet'],
            ].filter(([, value]) => value),
            button: { label: 'Open BuildOath Quotes', url: SITE },
        }),
    };
}
