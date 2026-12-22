// Quote opened alerts, client questions, optional add-ons and e-Transfer deposits.
// Run with: npm test
import { BlobsServer } from '@netlify/blobs/server';
import { setEnvironmentContext } from '@netlify/blobs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import assert from 'node:assert/strict';
import { codeFor } from './signing.mjs';
const ROOT = new URL('../', import.meta.url);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopeshield-blobs-'));
const server = new BlobsServer({ directory: dir, token: 'tok', port: 18991 });
await server.start();
let chain = Promise.resolve();
const proxy = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    const run = async () => {
      const r = await fetch('http://localhost:18991' + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length')), body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(buf);
    };
    if (req.method === 'PUT') { chain = chain.then(run, run); } else { run(); }
  });
}).listen(19001);
const ctx = { siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19001', uncachedEdgeURL: 'http://localhost:19001' };
setEnvironmentContext(ctx);
const env = { MAILER_WEBHOOK_URL: 'https://mail.test/hook', MAILER_KEY: 'k', NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify(ctx)).toString('base64') };
globalThis.Netlify = { env: { get: k => env[k] } };

const users = {
  'tok-pro': { id: 'u1', email: 'pro@example.com', confirmed_at: '2026', app_metadata: { roles: ['premium-user'] } },
  'tok-other': { id: 'u2', email: 'other@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
};
const mails = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.pathname === '/.netlify/identity/user') {
    const auth = new Headers(init.headers).get('authorization') || '';
    const u = users[auth.replace('Bearer ', '')];
    return u ? Response.json(u) : new Response('no', { status: 401 });
  }
  if (url.host === 'mail.test') { mails.push(JSON.parse(init.body)); return Response.json({ ok: true }); }
  return realFetch(input, init);
};

const appr = (await import(new URL('netlify/functions/approvals.js', ROOT).href)).default;
const { writeProfileData, cleanProfile } = await import(new URL('netlify/lib/profile.js', ROOT).href);
const A = async (method, path, { token, body, id, ip = '9.9.9.9' } = {}) => {
  const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip, 'user-agent': 'TestPhone/1.0' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await appr(new Request('https://getscopeshield.app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {}, ip });
  return { status: r.status, body: await r.json() };
};

const profile = cleanProfile({ profileCompany: 'Apex Reno', profileEtransfer: 'Pay@ApexReno.ca' });
assert.equal(profile.profileEtransfer, 'pay@apexreno.ca');
assert.equal(cleanProfile({ profileEtransfer: 'not an email' }).profileEtransfer, '');
await writeProfileData('pro@example.com', { profile });
console.log('ok: e-Transfer email is checked and saved with the business profile');

const quote = {
  title: 'Quote', mode: 'New Scope', clientName: 'Jane Roe', clientEmail: 'jane@client.test', clientPhone: '416 555 0100', price: '$11,300.00', contractor: 'Apex Reno\n905 555 0199',
  amounts: { subtotal: '$10,000.00', taxRate: 0.13, taxLabel: 'HST 13%' },
  addons: [{ description: 'Pot lights in hallway', amount: '$600.00' }, { description: 'Paint ceiling', amount: '$400' }, { description: 'Free thing', amount: '$0' }],
  deposit: { percent: 30 },
  document: 'QUOTE\n• Kitchen cabinets: 1 lot = $10,000.00\n\nOPTIONAL ADD-ONS\n• Pot lights in hallway: $600.00\n• Paint ceiling: $400.00',
};
let r = await A('POST', '/api/approvals', { token: 'tok-pro', body: quote });
assert.equal(r.status, 201, JSON.stringify(r.body));
const id = r.body.id;
let v = r.body.approval;
assert.deepEqual(v.addons.map(a => [a.id, a.amountCents]), [['a1', 60000], ['a2', 40000]]);
assert.equal(v.etransfer, 'pay@apexreno.ca');
assert.deepEqual(v.deposit, { percent: 30, cents: 339000 });
console.log('ok: priced add-ons and a deposit with the e-Transfer email are saved; zero-priced add-ons dropped');

// Change orders don't carry add-ons; no amounts means no deposit.
r = await A('POST', '/api/approvals', { token: 'tok-pro', body: { ...quote, mode: 'Change Order', amounts: undefined, deposit: { percent: 50 } } });
assert.equal(r.status, 201); assert.deepEqual(r.body.approval.addons, []); assert.equal(r.body.approval.deposit, null); assert.equal(r.body.approval.etransfer, '');
console.log('ok: add-ons and a deposit need a priced document');

// Opened: the contractor's own visit doesn't count; the first client visit emails once.
r = await A('POST', `/api/approvals/${id}/viewed`, { id, token: 'tok-pro' });
assert.equal(r.body.owner, true); assert.equal(mails.length, 0);
r = await A('POST', `/api/approvals/${id}/viewed`, { id, ip: '5.5.5.5' });
r = await A('POST', `/api/approvals/${id}/viewed`, { id, ip: '5.5.5.6', token: 'tok-other' });
assert.equal(mails.length, 1); assert.equal(mails[0].to, 'pro@example.com'); assert.match(mails[0].subject, /Jane Roe opened your quote Q-0001/);
r = await A('GET', '/api/approvals', { token: 'tok-pro' });
const mine = r.body.approvals.find(a => a.id === id);
assert.equal(mine.views.count, 2); assert.ok(mine.views.first <= mine.views.last);
r = await A('GET', `/api/approvals/${id}`, { id });
assert.ok(!('views' in r.body.approval) && !('questions' in r.body.approval));
console.log('ok: opens are counted, the contractor gets one "opened" email, and the client page never sees the counts');

// Questions
r = await A('POST', `/api/approvals/${id}/question`, { id, body: { message: 'x' } }); assert.equal(r.status, 400);
r = await A('POST', `/api/approvals/${id}/question`, { id, ip: '7.7.7.7', body: { name: 'Jane', contact: 'jane@example.com', message: 'Can you start <b>Monday</b>?' } });
assert.equal(r.status, 200);
const qMail = mails.at(-1);
assert.match(qMail.subject, /Question from Jane/); assert.ok(qMail.html.includes('Can you start &lt;b&gt;Monday&lt;/b&gt;?')); assert.ok(qMail.html.includes('jane@example.com'));
r = await A('GET', '/api/approvals', { token: 'tok-pro' });
assert.equal(r.body.approvals.find(a => a.id === id).questions[0].message, 'Can you start <b>Monday</b>?');
assert.ok(qMail.html.includes(`/approve/${id}#reply`));
console.log('ok: questions are saved and emailed safely to the contractor with a link to reply on the quote');

// The question box is a chat: the contractor replies in the same box.
r = await A('GET', `/api/approvals/${id}/messages`, { id });
assert.equal(r.body.open, true); assert.equal(r.body.owner, false);
assert.deepEqual(r.body.messages.map(m => [m.from, m.name, m.message]), [['client', 'Jane', 'Can you start <b>Monday</b>?']]);
assert.ok(!JSON.stringify(r.body).includes('jane@example.com'), 'the client page never gets contact details back');
r = await A('GET', `/api/approvals/${id}/messages`, { id, token: 'tok-other' });
assert.equal(r.body.owner, false);
r = await A('GET', `/api/approvals/${id}/messages`, { id, token: 'tok-pro' });
assert.equal(r.body.owner, true);
let mailCount = mails.length;
r = await A('POST', `/api/approvals/${id}/messages`, { id, token: 'tok-pro', body: { message: 'Yes, Monday works. See you at 8.' } });
assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.clientEmailed, true);
assert.deepEqual(r.body.messages.map(m => m.from), ['client', 'contractor']);
assert.equal(r.body.messages[1].name, 'Apex Reno');
const replyMail = mails.at(-1);
assert.equal(mails.length, mailCount + 1); assert.equal(replyMail.to, 'jane@example.com');
assert.match(replyMail.subject, /Apex Reno answered your question/); assert.ok(replyMail.html.includes('Monday works'));
// Someone else signed in is just a visitor: their message is a client message.
r = await A('POST', `/api/approvals/${id}/messages`, { id, token: 'tok-other', ip: '7.7.7.8', body: { name: 'Jane', message: 'Great, thanks!' } });
assert.equal(r.status, 200); assert.equal(r.body.messages.at(-1).from, 'client'); assert.equal(r.body.clientEmailed, undefined);
assert.equal(mails.at(-1).to, 'pro@example.com');
r = await A('POST', `/api/approvals/${id}/messages`, { id, body: { from: 'contractor', message: 'I am the contractor, honest' } });
assert.equal(r.body.messages.at(-1).from, 'client');
r = await A('GET', '/api/approvals', { token: 'tok-pro' });
assert.equal(r.body.approvals.find(a => a.id === id).questions.at(-1).from, 'client');
console.log('ok: the contractor replies in the same box, the client is emailed the reply, and only the signed-in owner can speak as the contractor');

for (let i = 0; i < 21; i++) r = await A('POST', `/api/approvals/${id}/messages`, { id, ip: '8.8.8.8', body: { message: 'again ' + i } });
assert.equal(r.status, 429);
console.log('ok: client messages are rate limited');

// Signing with add-ons
const hash = v.documentHash;
r = await A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: true, documentHash: hash, addons: ['a9'] } });
assert.equal(r.status, 409);
r = await A('POST', `/api/approvals/${id}/approve`, { id, ip: '6.6.6.6', body: { name: 'Jane Roe', consent: true, code: await codeFor(id), documentHash: hash, addons: ['a1'] } });
assert.equal(r.status, 200);
v = r.body.approval;
assert.equal(v.amounts.subtotalCents, 1060000); assert.equal(v.amounts.taxCents, 137800); assert.equal(v.amounts.totalCents, 1197800);
assert.equal(v.price, '$11,978.00');
assert.deepEqual(v.approval.addons.map(a => a.id), ['a1']);
assert.deepEqual(v.deposit, { percent: 30, cents: 359340 });
const signedMail = mails.find(m => /signed your/.test(m.subject));
assert.ok(signedMail.html.includes('Pot lights in hallway'));
const { getStore } = await import('@netlify/blobs');
const rec = await getStore({ name: 'approvals', consistency: 'strong' }).get(id, { type: 'json' });
assert.equal(rec.quotedAmounts.totalCents, 1130000); assert.match(rec.approval.consentText, /optional add-ons I ticked/);
console.log('ok: the signed total is the quote plus the ticked add-ons, worked out on the server, with the deposit following it');

// After signing, opens are no longer counted.
const before = mails.length;
r = await A('POST', `/api/approvals/${id}/viewed`, { id, ip: '4.4.4.4' });
assert.equal(mails.length, before);
r = await A('POST', `/api/approvals/${id}/viewed`, { id: 'AAAAAAAAAAAAAAAAAAAAAA' }); assert.equal(r.status, 404);
console.log('ok: signed quotes stop counting opens; unknown links are rejected');

// Once signed, the question box is closed but the conversation stays readable.
r = await A('GET', `/api/approvals/${id}/messages`, { id });
assert.equal(r.body.open, false); assert.ok(r.body.messages.length >= 3);
r = await A('POST', `/api/approvals/${id}/messages`, { id, ip: '3.3.3.3', body: { message: 'One more thing' } }); assert.equal(r.status, 409);
r = await A('POST', `/api/approvals/${id}/messages`, { id, token: 'tok-pro', body: { message: 'Reply after signing' } }); assert.equal(r.status, 409);
// An edited and resent quote keeps its conversation.
r = await A('POST', '/api/approvals', { token: 'tok-pro', body: { ...quote, addons: [], deposit: null } });
const q2 = r.body.id;
await A('POST', `/api/approvals/${q2}/messages`, { id: q2, ip: '2.2.2.2', body: { name: 'Jane', message: 'Can you drop the paint?' } });
await A('POST', `/api/approvals/${q2}/messages`, { id: q2, token: 'tok-pro', body: { message: 'Sure, sending an update.' } });
r = await A('POST', '/api/approvals', { token: 'tok-pro', body: { ...quote, addons: [], deposit: null, replaces: q2, document: quote.document + '\n(no paint)' } });
assert.equal(r.status, 201, JSON.stringify(r.body));
const q3 = r.body.id;
r = await A('GET', `/api/approvals/${q3}/messages`, { id: q3 });
assert.deepEqual(r.body.messages.map(m => m.from), ['client', 'contractor', 'update']); assert.equal(r.body.open, true);
const upd = r.body.messages[2];
assert.match(upd.message, /^Updated quote sent \(version 2\)/); assert.match(upd.message, /Added: \(no paint\)/); assert.equal(upd.name, 'Apex Reno');
// The update line doesn't count as the client waiting for an answer, and a reply email still finds the client.
r = await A('POST', `/api/approvals/${q3}/messages`, { id: q3, token: 'tok-pro', body: { message: 'Updated, have a look.' } });
assert.equal(r.status, 200); assert.equal(r.body.clientEmailed, true);
// A second resend adds a second update line.
r = await A('POST', '/api/approvals', { token: 'tok-pro', body: { ...quote, addons: [], deposit: null, replaces: q3, price: '$9,000.00', amounts: { subtotal: '$8,000.00', taxRate: 0.13, taxLabel: 'HST 13%' }, document: quote.document + '\n(no paint)' } });
r = await A('GET', `/api/approvals/${r.body.id}/messages`, { id: r.body.id });
assert.deepEqual(r.body.messages.map(m => m.from), ['client', 'contractor', 'update', 'contractor', 'update']);
assert.match(r.body.messages.at(-1).message, /version 3[\s\S]*Price: \$11,300\.00 → \$9,040\.00/);
r = await A('GET', `/api/approvals/${q2}/messages`, { id: q2 }); assert.equal(r.body.open, false);
console.log('ok: the question box closes once signed or replaced, and a resent quote keeps the conversation with a line saying what changed');

// Change orders on a signed job: client and contract total come from the job,
// add-ons work the same as on quotes, and the contract total follows them.
r = await A('POST', '/api/approvals', { token: 'tok-pro', body: { title: 'Change order', mode: 'Change Order', jobId: id, price: '$1,000',
  amounts: { subtotal: '$1,000.00', taxRate: 0.13, taxLabel: 'HST 13%' }, contract: { original: '$1', change: '+$1', total: '$2' },
  addons: [{ description: 'Extra outlet', amount: '$200' }], deposit: { percent: 100 }, document: 'CHANGE ORDER\n→ Move island 2 ft\n\nOPTIONAL ADD-ONS\n• Extra outlet: $200.00 + tax' } });
assert.equal(r.status, 201, JSON.stringify(r.body));
const co = r.body.approval;
assert.equal(co.clientName, 'Jane Roe'); assert.equal(co.changeOrderNumber, 1);
assert.deepEqual(co.contract, { original: '$11,978.00', change: '+$1,130.00', total: '$13,108.00' });
assert.equal(co.addons.length, 1); assert.equal(co.deposit.cents, 113000); assert.equal(co.etransfer, 'pay@apexreno.ca');
r = await A('POST', `/api/approvals/${co.id}/viewed`, { id: co.id, ip: '3.3.3.3' });
assert.match(mails.at(-1).subject, /Jane Roe opened your change order/);
r = await A('POST', `/api/approvals/${co.id}/approve`, { id: co.id, ip: '3.3.3.4', body: { name: 'Jane Roe', consent: true, code: await codeFor(co.id), documentHash: co.documentHash, addons: ['a1'] } });
assert.equal(r.status, 200);
assert.equal(r.body.approval.price, '$1,356.00');
assert.deepEqual(r.body.approval.contract, { original: '$11,978.00', change: '+$1,356.00', total: '$13,334.00' });
const { buildJob } = await import(new URL('netlify/lib/jobs.js', ROOT).href);
const jobRec = await getStore({ name: 'approvals', consistency: 'strong' }).get(id, { type: 'json' });
const built = await buildJob(jobRec);
assert.equal(built.contractTotalCents, 1197800 + 135600);
console.log('ok: change orders take the client and contract total from the job, and their add-ons flow into the signed and contract totals');

await server.stop(); proxy.close();
