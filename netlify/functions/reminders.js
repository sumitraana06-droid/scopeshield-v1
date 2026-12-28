import { sendEmail } from '../lib/mailer.js';
import { contractorContact } from '../lib/profile.js';
import { approvalsStore, updateJSON } from '../lib/jobs.js';
import { track } from '../lib/metrics.js';
import { buildReminderEmail, buildStillUnsignedEmail, nextAction, reminderQueue } from '../lib/reminders.js';

// Sends the automatic reminders that are due (see lib/reminders.js).
//
// Runs every 15 minutes between 15:00 and 17:00 UTC, which is late morning in
// Ontario. Each reminder is sent once: the later runs only pick up what an
// earlier one didn't finish.

const TIME_BUDGET_MS = 18000; // Netlify stops a scheduled function at 30 seconds.
const AT_ONCE = 4;

// Nobody knows whether an email that timed out was delivered, so it is not
// sent again. Any other failure is a clear "not sent" and can be retried.
const notDelivered = result => !result.sent && result.reason !== 'unreachable';

async function processOne(id, now) {
    const existing = await approvalsStore().getWithMetadata(id, { type: 'json' });
    const record = existing?.data;
    const action = nextAction(record, now);
    if (action.type === 'drop') { await reminderQueue().delete(id); return 'drop'; }
    if (action.type === 'skip') return 'skip';

    // Claim it on the quote first. If the client signs (or anything else
    // changes) in the same moment, the write fails and nothing is sent.
    const at = now.toISOString();
    const remind = action.type === 'remind';
    const contact = remind ? await contractorContact(record.owner) : {};
    const email = remind ? buildReminderEmail(record, action.step, contact.shown) : buildStillUnsignedEmail(record, now);
    if (remind) record.reminders.sent = [...(record.reminders.sent || []), { step: action.step, at, state: 'sending' }];
    else record.reminders.toldAt = at;
    const claim = await approvalsStore().setJSON(id, record, { onlyIfMatch: existing.etag });
    if (!claim.modified) return 'skip';

    const result = await sendEmail({ to: remind ? record.clientEmail : record.owner, ...email, replyTo: contact.replyTo });
    const failed = notDelivered(result);
    if (remind || failed) {
        await updateJSON(approvalsStore(), id, current => {
            const r = current?.reminders;
            if (!r) return undefined;
            if (!remind) delete r.toldAt;
            else if (failed) r.sent = r.sent.filter(s => s.step !== action.step);
            else if (result.sent) r.sent = r.sent.map(s => (s.step === action.step ? { ...s, state: 'sent' } : s));
            return current;
        });
    }
    if (failed) return 'failed';
    if (!remind) { await reminderQueue().delete(id); return 'told'; }
    if (result.sent) await track('reminder_sent');
    return 'reminded';
}

export async function runReminders(now = new Date()) {
    const startedAt = Date.now();
    const { blobs } = await reminderQueue().list();
    const ids = blobs.map(b => b.key);
    const counts = {};
    const worker = async () => {
        while (ids.length && Date.now() - startedAt < TIME_BUDGET_MS) {
            const id = ids.shift();
            let outcome;
            try { outcome = await processOne(id, now); } catch (error) {
                console.error('Reminder failed', id.slice(0, 8), error?.message);
                outcome = 'failed';
            }
            counts[outcome] = (counts[outcome] || 0) + 1;
            // After the last reminder, tell the contractor straight away.
            if (outcome === 'reminded') ids.push(id);
        }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    return { ...counts, left: ids.length };
}

export default async (request, context) => {
    // Only the live site may email clients. "Run now" on a deploy preview does nothing.
    if (context?.deploy?.context !== 'production') {
        console.log('Reminders skipped: not the live site', context?.deploy?.context);
        return new Response(null, { status: 204 });
    }
    console.log('Reminders', JSON.stringify(await runReminders()));
    return new Response(null, { status: 204 });
};

export const config = { schedule: '*/15 15-16 * * *' };
