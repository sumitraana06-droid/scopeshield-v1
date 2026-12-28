// Automatic reminders for unsigned quotes. Every email here goes to a fake
// mailer; nothing leaves this computer.
import { BlobsServer } from '@netlify/blobs/server';
import { getStore, setEnvironmentContext } from '@netlify/blobs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const ROOT = new URL('../', import.meta.url);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopeshield-reminders-'));
const server = new BlobsServer({ directory: dir, token: 'tok', port: 18987 });
await server.start();
const blobs = { siteID: 'site', token: 'tok', edgeURL: 'http://localhost:18987', uncachedEdgeURL: 'http://localhost:18987' };
setEnvironmentContext(blobs);
const env = { MAILER_WEBHOOK_URL: 'https://hook.make.test/mail', MAILER_KEY: 'k3y', NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify(blobs)).toString('base64') };
globalThis.Netlify = { env: { get: k => env[k] } };

let mails = [];
let mailer = () => new Response('Accepted');
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.host === 'hook.make.test') { const r = mailer(); mails.push(JSON.parse(init.body)); return r; }
    if (url.pathname === '/.netlify/identity/user') {
        const ok = (new Headers(init.headers).get('authorization') || '') === 'Bearer tok-paid';
        return ok ? Response.json({ id: 'u1', email: 'paid@example.com', confirmed_at: '2026', app_metadata: { roles: ['premium-user'] } }) : new Response('no', { status: 401 });
    }
    return realFetch(input, init);
};
globalThis.netlifyIdentityContext = { url: 'http://identity.test', token: 'op' };

const approvals = (await import(new URL('netlify/functions/approvals.js', ROOT).href)).default;
const reminders = await import(new URL('netlify/functions/reminders.js', ROOT).href);
const store = getStore({ name: 'approvals', consistency: 'strong' });
const queue = getStore({ name: 'reminder-queue', consistency: 'strong' });

const api = async (method, id, action, { token, body, context = {} } = {}) => {
    const url = `https://getscopeshield.app/api/approvals${id ? `/${id}` : ''}${action ? `/${action}` : ''}`;
    const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': '9.9.9.9' };
    if (token) headers.authorization = `Bearer ${token}`;
    const r = await approvals(new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {}, ip: '9.9.9.9', ...context });
    return { status: r.status, body: await r.json() };
};
const paid = { token: 'tok-paid' };
const doc = { title: 'Quote', mode: 'New Scope', clientName: 'Jane Roe', clientEmail: 'jane@example.com', clientPhone: '555-0100', price: '$1,000', contractor: 'Apex Electric\n555-0199', document: 'INCLUDED DELIVERABLES\n→ New panel\nOUT OF SCOPE\n✕ Permits', autoRemind: true };
const START = Date.parse('2027-01-04T20:00:00Z'); // Monday 3pm in Ontario
const day = n => new Date(Date.parse('2027-01-04T15:00:00Z') + n * 86400000);
const change = async (id, fn) => { const rec = await store.get(id, { type: 'json' }); fn(rec); await store.setJSON(id, rec); };
const send = async (extra = {}, options = {}) => {
    const r = await api('POST', '', '', { ...paid, ...options, body: { ...doc, ...extra } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await change(r.body.id, rec => {
        rec.createdAt = new Date(START).toISOString();
        if (rec.reminders) rec.reminders.from = rec.createdAt;
        if (rec.validUntil) rec.validUntil = '2027-02-03';
    });
    return r.body.id;
};
const run = async n => { mails = []; const counts = await reminders.runReminders(day(n)); return { counts, to: mails.map(m => m.to) }; };
const clear = async () => { for (const b of (await queue.list()).blobs) await queue.delete(b.key); };

{
    const id = await send();
    for (const n of [0, 1]) assert.deepEqual((await run(n)).to, []);
    assert.deepEqual((await run(2)).to, ['jane@example.com']);
    assert.match(mails[0].subject, /^Reminder: your quote Q-\d{4} from Apex Electric$/);
    assert.ok(mails[0].html.includes(`https://getscopeshield.app/approve/${id}`)); assert.ok(mails[0].html.includes('#stop-reminders'));
    assert.ok(!mails[0].html.includes('paid@example.com'));
    for (const n of [2, 3, 4]) assert.deepEqual((await run(n)).to, [], `day ${n}`);
    assert.deepEqual((await run(5)).to, ['jane@example.com']);
    for (const n of [5, 9]) assert.deepEqual((await run(n)).to, []);
    assert.deepEqual((await run(10)).to, ['jane@example.com', 'paid@example.com']);
    assert.match(mails[0].subject, /^Last reminder/); assert.match(mails[1].subject, /^Jane Roe still hasn't signed your quote/);
    assert.ok(mails[1].html.includes('555-0100')); assert.ok(mails[1].html.includes('We sent them 3 reminders'));
    for (const n of [10, 11, 25]) assert.deepEqual((await run(n)).to, []);
    assert.equal((await queue.list()).blobs.length, 0);
    console.log('ok: reminders go out on days 2, 5 and 10 only, then the contractor is told and it stops');
}
{
    const old = await send({ autoRemind: undefined });
    await change(old, rec => { delete rec.reminders; });
    await send({ autoRemind: false }); await send({ clientEmail: '' });
    assert.equal((await queue.list()).blobs.length, 0);
    for (const n of [2, 5, 10, 30]) assert.deepEqual((await run(n)).to, []);
    // Even if an old quote were on the list, it has no reminder choice.
    await queue.setJSON(old, {}); assert.deepEqual((await run(10)).to, []);
    console.log('ok: quotes from before this existed, unticked ones and ones with no client email get nothing');
}
{
    const id = await send();
    assert.equal((await run(2)).to.length, 1);
    assert.equal((await api('POST', id, 'approve', { body: { name: 'Jane Roe', consent: true } })).status, 200);
    for (const n of [5, 10]) assert.deepEqual((await run(n)).to, []);
    const co = await send({ mode: 'Change Order', title: 'Change order' });
    assert.equal((await run(2)).to.length, 1); assert.match(mails[0].subject, /change order from Apex/);
    await clear(); await change(co, rec => { rec.status = 'withdrawn'; });
    console.log('ok: signing stops the reminders; change orders get them too');
}
{
    const id = await send();
    const at = (n, from) => ({ from, message: 'Hello there', at: day(n).toISOString() });
    await change(id, rec => { rec.questions = [at(1, 'client')]; });
    for (const n of [2, 5, 7]) assert.deepEqual((await run(n)).to, []);
    const view = (await api('GET', '', '', paid)).body.approvals.find(a => a.id === id).reminders;
    assert.equal(view.paused, true); assert.equal(view.next, null);
    await change(id, rec => { rec.questions.push(at(7, 'contractor')); }); // waited 6 days
    assert.deepEqual((await run(7)).to, []); assert.deepEqual((await run(8)).to, ['jane@example.com']);
    assert.deepEqual((await run(10)).to, []); assert.deepEqual((await run(11)).to, ['jane@example.com']);
    await clear();
    console.log('ok: an unanswered question pauses the reminders and the days');
}
{
    const id = await send();
    assert.equal((await run(2)).to.length, 1);
    const next = (await api('POST', '', '', { ...paid, body: { ...doc, price: '$2,000', replaces: id } })).body.id;
    await change(next, rec => { rec.createdAt = rec.reminders.from = new Date(START + 4 * 86400000).toISOString(); rec.validUntil = '2027-02-07'; });
    assert.deepEqual((await run(5)).to, []);
    assert.deepEqual((await run(6)).to, ['jane@example.com']); assert.ok(mails[0].html.includes(next));
    await clear();
    console.log('ok: editing and resending restarts the days on the new version');
}
{
    const id = await send();
    assert.equal((await api('POST', id, 'reminders', { body: { on: true } })).status, 401);
    let r = await api('POST', id, 'reminders', { ...paid, body: { on: false } });
    assert.equal(r.status, 200); assert.equal(r.body.reminders.on, false);
    assert.deepEqual((await run(2)).to, []);
    // Turned back on long after the first date: counted from today, not sent at once.
    await change(id, rec => { rec.reminders.from = rec.createdAt = new Date(Date.now() - 8 * 86400000).toISOString(); rec.validUntil = '2099-01-01'; });
    r = await api('POST', id, 'reminders', { ...paid, body: { on: true } });
    assert.equal(r.body.reminders.on, true); mails = [];
    await reminders.runReminders(); assert.deepEqual(mails, []);
    await reminders.runReminders(new Date(Date.now() + 2 * 86400000)); assert.deepEqual(mails.map(m => m.to), ['jane@example.com']);
    // The client stops them: the contractor can't restart them, not even by resending.
    r = await api('POST', id, 'reminders', { body: { on: false } }); assert.deepEqual(r.body, { ok: true });
    assert.equal((await api('POST', id, 'reminders', { ...paid, body: { on: true } })).status, 409);
    r = await api('POST', '', '', { ...paid, body: { ...doc, replaces: id } });
    assert.equal(r.body.reminders.on, false); assert.equal(r.body.reminders.stoppedByClient, true);
    assert.equal((await queue.list()).blobs.length, 0);
    console.log('ok: the contractor can turn reminders off and on; the client can stop them for good');
}
{
    const id = await send();
    await change(id, rec => { rec.validUntil = '2027-01-11'; });
    assert.equal((await run(5)).to.length, 1);
    assert.deepEqual((await run(10)).to, ['paid@example.com']); assert.match(mails[0].subject, /expired unsigned/);
    console.log('ok: an expired quote gets no more reminders, and the contractor is told');
}
{
    const id = await send();
    mailer = () => new Response('down', { status: 500 });
    assert.equal((await run(2)).counts.failed, 1);
    assert.deepEqual((await store.get(id, { type: 'json' })).reminders.sent, []);
    mailer = () => { throw new Error('timeout'); };
    await run(2);
    mailer = () => new Response('Accepted');
    assert.deepEqual((await run(2)).to, []); // it may have arrived, so it is not repeated
    assert.equal((await api('GET', '', '', paid)).body.approvals.find(a => a.id === id).reminders.lastSentAt, null);
    await clear();
    console.log('ok: a refused email is tried again; one that may have arrived is not sent twice');
}
{
    const preview = { deploy: { context: 'deploy-preview' } };
    await send({}, { context: preview });
    assert.equal((await queue.list()).blobs.length, 0);
    const id = await send();
    await change(id, rec => { rec.reminders.from = new Date(Date.now() - 3 * 86400000).toISOString(); rec.validUntil = '2099-01-01'; });
    mails = [];
    await reminders.default(new Request('https://x/'), preview); await reminders.default(new Request('https://x/'), {});
    assert.deepEqual(mails, []);
    await reminders.default(new Request('https://x/'), { deploy: { context: 'production' } });
    assert.equal(mails.length, 1);
    console.log('ok: deploy previews never email clients');
}
// Replies go to the contractor: Reply-To is their email; the email shows only
// the business-profile address, never the sign-in email.
{
    await clear();
    await send();
    await run(2);
    assert.equal(mails[0].replyTo, 'paid@example.com'); assert.ok(!mails[0].html.includes('paid@example.com'));
    const { profilesStore } = await import(new URL('../netlify/lib/profile.js', import.meta.url).href);
    await profilesStore().setJSON(encodeURIComponent('paid@example.com'), { profile: { profileEmail: 'Office@ApexElectric.ca' } });
    await clear();
    await send();
    await run(2);
    assert.equal(mails[0].replyTo, 'office@apexelectric.ca'); assert.ok(mails[0].html.includes('mailto:office@apexelectric.ca'));
    assert.ok(mails[0].html.includes('Questions about ScopeShield itself?'));
    await profilesStore().delete(encodeURIComponent('paid@example.com'));
    console.log('ok: client reminders reply to the contractor and show only their business email');
}
await server.stop();
process.exit(0);
