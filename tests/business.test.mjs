// Run with: npm test
import { BlobsServer } from '@netlify/blobs/server';
import { setEnvironmentContext } from '@netlify/blobs';
import os from 'node:os';
import path from 'node:path';
const ROOT = new URL('../', import.meta.url);
import Stripe from 'stripe';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { codeFor } from './signing.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopeshield-biz-'));
const server = new BlobsServer({ directory: dir, token: 'tok', port: 18995 });
await server.start();
// Production Blobs applies conditional writes atomically; the local test server
// does not, so serialize writes through a tiny proxy to model that.
import http from 'node:http';
let chain = Promise.resolve();
const proxy = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    const run = async () => {
      const r = await fetch('http://localhost:18995' + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length')), body: ['GET','HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(buf);
    };
    if (req.method === 'PUT') { chain = chain.then(run, run); } else { run(); }
  });
}).listen(19005);
setEnvironmentContext({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19005', uncachedEdgeURL: 'http://localhost:19005' });

const env = { MAKE_WEBHOOK_URL: 'https://make.test/hook', STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack',
  NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19005', uncachedEdgeURL: 'http://localhost:19005' })).toString('base64') };
globalThis.Netlify = { env: { get: k => env[k] } };

const users = {
  'tok-paid': { id: 'u1', email: 'Paid@Example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-pack': { id: 'u2', email: 'pack@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-free': { id: 'u3', email: 'free@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-unconf': { id: 'u4', email: 'paid@example.com', confirmed_at: null, app_metadata: { roles: [] } },
  'tok-legacy': { id: 'u5', email: 'legacy@example.com', confirmed_at: '2026', app_metadata: { roles: ['premium-user'] } },
};
const adminUsers = { '0b5e7c1a-1111-4a2b-9c3d-123456789abc': { id: '0b5e7c1a-1111-4a2b-9c3d-123456789abc', email: 'legacy@example.com', confirmed_at: '2026', app_metadata: { roles: ['premium-user'] } } };
let makeCalls = 0, makeFail = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.pathname === '/.netlify/identity/user') {
    const auth = new Headers(init.headers).get('authorization') || '';
    const u = users[auth.replace('Bearer ', '')];
    return u ? Response.json(u) : new Response('no', { status: 401 });
  }
  if (url.host === 'identity.test') { console.log('ID', init.method || 'GET', url.pathname, init.body || '');
    if (url.pathname === '/admin/users') return Response.json({ users: Object.values(adminUsers).filter(u => u.email.includes(url.searchParams.get('filter'))) });
    const id = url.pathname.split('/').pop();
    if ((init.method || 'GET') === 'PUT') { adminUsers[id].app_metadata = JSON.parse(init.body).app_metadata; }
    return Response.json(adminUsers[id]);
  }
  if (url.host === 'make.test') {
    makeCalls++;
    if (makeFail) return new Response('boom', { status: 500 });
    return Response.json({ deliverables: ['A','B','C','D'], exclusions: ['X','Y','Z'], payment_milestones: ['50%','50%'], client_message: 'SECRET MESSAGE' });
  }
  return realFetch(input, init);
};
globalThis.netlifyIdentityContext = { url: 'http://identity.test', token: 'op' };

const gen = (await import(new URL('netlify/functions/generate-scope.js', ROOT).href)).default;
const access = (await import(new URL('netlify/functions/access.js', ROOT).href)).default;
const hook = (await import(new URL('netlify/functions/stripe-webhook.js', ROOT).href)).default;

let ip = 0;
const call = async (token, opts = {}) => {
  const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': `1.1.1.${ip++}` };
  if (token && !opts.cookie) headers.authorization = `Bearer ${token}`;
  if (opts.cookie) headers.cookie = `foo=1; nf_jwt=${token}`;
  const r = await gen(new Request('https://getscopeshield.app/api/generate-scope', { method: 'POST', headers, body: JSON.stringify({ ai_consent: true, notes: 'add pot lights', price: '$500' }) }), {});
  return { status: r.status, body: await r.json() };
};
const acc = async token => (await (await access(new Request('https://getscopeshield.app/api/access', { headers: token ? { authorization: `Bearer ${token}` } : {} }))).json());
const sendEvent = async (type, object, id) => {
  const payload = JSON.stringify({ id: id || 'evt_' + Math.random().toString(36).slice(2), type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test' });
  const r = await hook(new Request('https://x/.netlify/functions/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': sig }, body: payload }));
  return { status: r.status, body: await r.json() };
};



const appr = (await import(new URL('netlify/functions/approvals.js', ROOT).href)).default;
const jobsFn = (await import(new URL('netlify/functions/jobs.js', ROOT).href)).default;
const inv = (await import(new URL('netlify/functions/invoices.js', ROOT).href)).default;
const call2 = async (fn, method, path, { token, body, id } = {}) => {
  const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': '9.9.9.9' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fn(new Request('https://getscopeshield.app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {}, ip: '9.9.9.9' });
  return { status: r.status, body: await r.json() };
};
const prof = (await import(new URL('netlify/functions/profile.js', ROOT).href)).default;
const media = (await import(new URL('netlify/functions/media.js', ROOT).href)).default;
const acct = (await import(new URL('netlify/functions/account.js', ROOT).href)).default;
const A = (m, p, o) => call2(appr, m, p, o);
const sign = async id => A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: true, code: await codeFor(id) } });
const text = 'QUOTE\nPanel upgrade 1 lot $4,000\nOUT OF SCOPE\n✕ Permits';
await sendEvent('checkout.session.completed', { id: 'cs_s', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_s', subscription: 'sub_s', customer_details: { email: 'paid@example.com' } });

// Business profile, prices and clients live on the server.
let r = await call2(prof, 'GET', '/api/profile'); assert.equal(r.status, 401);
r = await call2(prof, 'GET', '/api/profile', { token: 'tok-paid' }); assert.deepEqual(r.body, { profile: null, rates: {}, clients: [] });
const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');
r = await call2(media, 'POST', '/api/media', { token: 'tok-paid', body: { kind: 'logo', data: png } }); assert.equal(r.status, 201); const logoId = r.body.id;
r = await call2(media, 'POST', '/api/media', { token: 'tok-paid', body: { kind: 'photo', data: 'data:image/png;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64') } }); assert.equal(r.status, 400);
r = await call2(media, 'POST', '/api/media', { body: { kind: 'photo', data: png } }); assert.equal(r.status, 401);
const viewMedia = await media(new Request('https://getscopeshield.app/api/media/' + logoId), { params: { id: logoId } });
assert.equal(viewMedia.status, 200); assert.equal(viewMedia.headers.get('content-type'), 'image/png'); assert.equal((await viewMedia.arrayBuffer()).byteLength, 12);
r = await call2(prof, 'PUT', '/api/profile', { token: 'tok-paid', body: {
  profile: { profileCompany: 'Apex Electric', profileProvince: 'ON', profileTaxNumber: '123456789 RT0001', profileValidDays: '14', profilePayNote: 'E-transfer to pay@apex.test', profileLogo: logoId, isAdmin: true, profileProvinceX: 'x' },
  rates: { 'pot light install': { unit: 'each', rate: 85, at: 2 }, bad: { rate: -1 } },
  clients: [{ name: 'Jane R. — 14 Oak St', email: 'jane@client.test', phone: '416-555-0100', at: 5 }, { name: '' }, { name: 'jane r. — 14 oak st' }],
} });
assert.equal(r.status, 200);
assert.equal(r.body.profile.profileCompany, 'Apex Electric'); assert.ok(!('isAdmin' in r.body.profile)); assert.equal(r.body.profile.profileLogo, logoId);
assert.deepEqual(Object.keys(r.body.rates), ['pot light install']); assert.equal(r.body.clients.length, 1);
r = await call2(prof, 'PUT', '/api/profile', { token: 'tok-paid', body: { rates: { 'panel upgrade': { unit: 'lot', rate: 4000, at: 3 } } } });
assert.equal(r.body.profile.profileCompany, 'Apex Electric', 'saving prices keeps the profile');
r = await call2(prof, 'GET', '/api/profile', { token: 'tok-pack' }); assert.equal(r.body.profile, null, 'each contractor sees only their own');
console.log('ok: profile, prices and clients save to the account, cleaned, one contractor at a time');

// Photos: uploaded by the contractor, only their own ids stick to a document.
r = await call2(media, 'POST', '/api/media', { token: 'tok-paid', body: { kind: 'photo', data: 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]).toString('base64') } });
const photoId = r.body.id;
r = await call2(media, 'POST', '/api/media', { token: 'tok-pack', body: { kind: 'photo', data: png } }); const otherPhoto = r.body.id;

// A quote with tax: numbered, valid for 14 days, tax worked out on the server.
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { title: 'Quote', mode: 'New Scope', clientName: 'Jane R. — 14 Oak St', clientEmail: 'jane@client.test', price: '$999', amounts: { subtotal: '$10,000.00', taxRate: 0.13, taxLabel: 'HST 13%' }, photos: [photoId, otherPhoto, 'junk'], document: text } });
assert.equal(r.status, 201);
const quoteId = r.body.id;
let a = r.body.approval;
assert.equal(a.quoteNumber, 'Q-0001'); assert.equal(a.price, '$11,300.00'); assert.equal(a.amounts.taxCents, 130000); assert.equal(a.amounts.totalCents, 1130000);
assert.equal(a.taxNumber, '123456789 RT0001'); assert.equal(a.logoUrl, '/api/media/' + logoId); assert.deepEqual(a.photos, ['/api/media/' + photoId]);
const days = Math.round((new Date(a.validUntil) - new Date(a.createdAt.slice(0, 10))) / 86400000); assert.equal(days, 14);
assert.ok(!JSON.stringify(a).includes('jane@client.test'), 'client contact is not on the public page');
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { title: 'Quote', mode: 'New Scope', clientEmail: 'jane@client.test', price: '$5', document: text } });
assert.equal(r.body.approval.quoteNumber, 'Q-0002'); const q2 = r.body.id;
r = await A('GET', '/api/approvals', { token: 'tok-paid' });
const mine = r.body.approvals.find(x => x.id === quoteId);
assert.equal(mine.clientEmail, 'jane@client.test'); assert.equal(mine.quoteNumber, 'Q-0001'); assert.equal(mine.expired, false);
console.log('ok: quotes get a number, a valid-until date, tax, the logo, the GST/HST number and photos');

// An expired quote can't be signed.
const store = (await import('@netlify/blobs')).getStore({ name: 'approvals', consistency: 'strong' });
const old = await store.get(q2, { type: 'json' }); old.validUntil = '2020-01-01'; await store.setJSON(q2, old);
r = await sign(q2); assert.equal(r.status, 410); assert.match(r.body.error, /expired/);
r = await A('GET', '/api/approvals/' + q2, { id: q2 }); assert.equal(r.body.approval.expired, true);
console.log('ok: an expired quote cannot be signed');

// Change order with tax; the invoice adds up totals and tax.
await sign(quoteId);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { title: 'Change order', mode: 'Change Order', jobId: quoteId, price: '$1,000', amounts: { subtotal: '$1,000', taxRate: 0.13, taxLabel: 'HST 13%' }, document: text } });
assert.equal(r.body.approval.price, '$1,130.00'); assert.equal(r.body.approval.quoteNumber, null);
await sign(r.body.id);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' });
const job = r.body.jobs[0];
assert.equal(job.contractTotalCents, 1243000); assert.equal(job.originalTaxCents, 130000); assert.equal(job.changeOrders[0].taxCents, 13000);
assert.equal(job.clientEmail, 'jane@client.test');
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-paid', body: { jobId: quoteId, paid: '$5,000', dueDays: 0, note: 'E-transfer' } });
let invoice = r.body.invoice; const invId = r.body.id;
assert.equal(invoice.subtotalCents, 1243000); assert.equal(invoice.taxCents, 143000); assert.equal(invoice.preTaxCents, 1100000); assert.equal(invoice.taxLabel, 'HST 13%');
assert.equal(invoice.taxNumber, '123456789 RT0001'); assert.equal(invoice.balanceCents, 743000); assert.equal(invoice.status, 'part-paid');
assert.ok(!('contact' in invoice));
console.log('ok: change orders carry tax and the invoice shows subtotal, tax and total');

// Payments: part, then mark paid; only the owner can.
r = await call2(inv, 'POST', `/api/invoices/${invId}/payment`, { id: invId, token: 'tok-pack', body: { amount: '$1' } }); assert.equal(r.status, 404);
r = await call2(inv, 'POST', `/api/invoices/${invId}/payment`, { id: invId, body: { amount: '$1' } }); assert.equal(r.status, 401);
r = await call2(inv, 'POST', `/api/invoices/${invId}/payment`, { id: invId, token: 'tok-paid', body: { amount: '$3,000', note: 'e-transfer' } });
assert.equal(r.status, 200); assert.equal(r.body.invoice.balanceCents, 443000); assert.equal(r.body.invoice.status, 'part-paid'); assert.equal(r.body.invoice.payments.length, 2);
r = await call2(inv, 'POST', `/api/invoices/${invId}/payment`, { id: invId, token: 'tok-paid', body: { full: true } });
assert.equal(r.body.invoice.balanceCents, 0); assert.equal(r.body.invoice.status, 'paid');
r = await call2(inv, 'POST', `/api/invoices/${invId}/payment`, { id: invId, token: 'tok-paid', body: { full: true } }); assert.equal(r.status, 409);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' }); assert.equal(r.body.jobs[0].invoices[0].balanceCents, 0);
console.log('ok: payments are recorded and "mark paid" clears the balance');

// Overdue invoices show in the contractor's list with the client's contact.
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-paid', body: { jobId: quoteId, dueDays: 7 } });
const inv2 = r.body.id;
const invStore = (await import('@netlify/blobs')).getStore({ name: 'invoices', consistency: 'strong' });
const rec = await invStore.get(inv2, { type: 'json' }); rec.dueDate = '2020-01-01'; await invStore.setJSON(inv2, rec);
r = await call2(inv, 'GET', '/api/invoices', { token: 'tok-paid' });
const listed = r.body.invoices.find(x => x.id === inv2);
assert.equal(listed.status, 'overdue'); assert.equal(listed.contact.email, 'jane@client.test');
assert.equal(r.body.invoices.find(x => x.id === invId).status, 'paid');
r = await call2(inv, 'GET', '/api/invoices', { token: 'tok-pack' }); assert.equal(r.body.invoices.length, 0);
console.log('ok: the invoice list flags overdue invoices for reminders');

// Deleting the account removes the profile and pictures.
const del = await acct(new Request('https://getscopeshield.app/api/account/delete', { method: 'POST', headers: { authorization: 'Bearer tok-pack', 'content-type': 'application/json', 'x-nf-client-connection-ip': '7.7.7.7' }, body: JSON.stringify({ confirm: 'DELETE' }) }), {});
const gone = await media(new Request('https://getscopeshield.app/api/media/' + otherPhoto), { params: { id: otherPhoto } });
assert.equal(gone.status, 404, `account delete status ${del.status}`);
console.log('ok: deleting the account deletes its pictures');

await server.stop(); proxy.close();
