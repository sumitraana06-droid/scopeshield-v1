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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopeshield-jobs-'));
const server = new BlobsServer({ directory: dir, token: 'tok', port: 18991 });
await server.start();
// Production Blobs applies conditional writes atomically; the local test server
// does not, so serialize writes through a tiny proxy to model that.
import http from 'node:http';
let chain = Promise.resolve();
const proxy = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    const run = async () => {
      const r = await fetch('http://localhost:18991' + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length')), body: ['GET','HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(buf);
    };
    if (req.method === 'PUT') { chain = chain.then(run, run); } else { run(); }
  });
}).listen(19001);
setEnvironmentContext({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19001', uncachedEdgeURL: 'http://localhost:19001' });

const env = { MAKE_WEBHOOK_URL: 'https://make.test/hook', STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack',
  NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19001', uncachedEdgeURL: 'http://localhost:19001' })).toString('base64') };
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
const A = (m, p, o) => call2(appr, m, p, o);
const sign = async id => A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: true, code: await codeFor(id) } });
const text = 'INCLUDED DELIVERABLES\n→ Kitchen reno\nOUT OF SCOPE\n✕ Permits';

await sendEvent('checkout.session.completed', { id: 'cs_s', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_s', subscription: 'sub_s', customer_details: { email: 'paid@example.com' } });
await sendEvent('checkout.session.completed', { id: 'cs_p', mode: 'payment', payment_status: 'paid', payment_link: 'plink_pack', customer: 'cus_p', customer_details: { email: 'pack@example.com' } });

// A quote, signed → a job.
let r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { title: 'Quote', mode: 'New Scope', clientEmail: 'jane@client.test', clientName: 'Jane R. — 14 Oak St', price: '$12,000.00', paymentSplit: '50% Upfront / 50% on Completion', document: text } });
const quoteId = r.body.id;
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' }); assert.equal(r.body.jobs.length, 0);
await sign(quoteId);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' });
assert.equal(r.body.jobs.length, 1); assert.equal(r.body.jobs[0].id, quoteId); assert.equal(r.body.jobs[0].contractTotalCents, 1200000);
assert.ok(!('contractor' in r.body.jobs[0]));
console.log('ok: a signed quote shows up as a job');

// Change orders linked to the job; only signed ones count toward the total.
const co = { title: 'Change order', mode: 'Change Order', clientName: 'Jane', clientEmail: 'jane@client.test', price: '$850', document: text, jobId: quoteId };
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: co }); assert.equal(r.status, 201); const co1 = r.body.id;
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...co, price: '$1,200.50' } }); const co2 = r.body.id;
r = await A('GET', '/api/approvals/' + co2, { id: co2 }); assert.equal(r.body.approval.changeOrderNumber, 2);
await sign(co1);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' });
let job = r.body.jobs[0];
assert.equal(r.body.jobs.length, 1, 'change orders are not jobs');
assert.equal(job.changeOrders.length, 2); assert.equal(job.changeOrders[0].status, 'approved'); assert.equal(job.changeOrders[1].status, 'pending');
assert.equal(job.contractTotalCents, 1285000); assert.equal(job.contractTotal, '$12,850.00'); assert.equal(job.pendingCents, 120050);
console.log('ok: change orders link to the job and only signed ones add to the contract total');

// Someone else's job, an unsigned quote, or a junk id can't be linked.
r = await A('POST', '/api/approvals', { token: 'tok-pack', body: co }); assert.equal(r.status, 400);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { title: 'Quote', mode: 'New Scope', clientEmail: 'jane@client.test', price: '$5', document: text } }); const unsignedQuote = r.body.id;
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...co, jobId: unsignedQuote } }); assert.equal(r.status, 400);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...co, jobId: '../../etc' } }); assert.equal(r.status, 400);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...co, jobId: undefined } }); assert.equal(r.status, 201);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-pack' }); assert.equal(r.body.jobs.length, 0);
r = await call2(jobsFn, 'GET', '/api/jobs'); assert.equal(r.status, 401);
console.log('ok: only your own signed quote can be linked; "Not in ScopeShield" still works');

// Invoices: amounts come from the signed records.
r = await call2(inv, 'POST', '/api/invoices', { body: { jobId: quoteId } }); assert.equal(r.status, 401);
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-free', body: { jobId: quoteId } }); assert.equal(r.status, 402);
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-pack', body: { jobId: quoteId } }); assert.equal(r.status, 400);
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-paid', body: { jobId: quoteId, paid: '$6,000', dueDays: 30, note: 'E-transfer to pay@apex.test', subtotalCents: 1 } });
assert.equal(r.status, 201);
const invoice = r.body.invoice;
assert.equal(invoice.number, 'INV-0001'); assert.equal(invoice.lines.length, 2);
assert.equal(invoice.subtotalCents, 1285000); assert.equal(invoice.paidCents, 600000); assert.equal(invoice.balance, '$6,850.00');
assert.equal(invoice.unsignedChangeOrders, 1); assert.equal(invoice.dueDays, 30);
assert.ok(!JSON.stringify(r.body).includes('paid@example.com'));
assert.match(r.body.url, /\/invoice\/[A-Za-z0-9_-]{22}$/);
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-paid', body: { jobId: quoteId, paid: '$99,999', dueDays: 3 } });
assert.equal(r.body.invoice.number, 'INV-0002'); assert.equal(r.body.invoice.balanceCents, 0); assert.equal(r.body.invoice.dueDays, 14);
const invId = r.body.id;
r = await call2(inv, 'GET', '/api/invoices/' + invId, { id: invId }); assert.equal(r.status, 200); assert.equal(r.body.invoice.number, 'INV-0002');
assert.ok(!('owner' in r.body.invoice));
r = await call2(inv, 'GET', '/api/invoices/nope', { id: 'nope' }); assert.equal(r.status, 404);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' }); assert.equal(r.body.jobs[0].invoices.length, 2); assert.equal(r.body.jobs[0].invoices[0].number, 'INV-0002');
console.log('ok: invoices number themselves, total signed work, subtract what was paid, and hide the owner');

// A change order can be a credit: a minus sign lowers the contract total and
// shows as a negative line on the invoice.
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...co, price: '-$565', amounts: { subtotal: '-$500', taxRate: 0.13, taxLabel: 'HST 13%' } } });
assert.equal(r.status, 201); const credit1 = r.body.id;
r = await A('GET', '/api/approvals/' + credit1, { id: credit1 });
assert.equal(r.body.approval.price, '-$565.00'); assert.equal(r.body.approval.amounts.totalCents, -56500); assert.equal(r.body.approval.amounts.taxCents, -6500);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...co, price: '-$200' } }); const credit2 = r.body.id;
await sign(credit1); await sign(credit2);
r = await call2(jobsFn, 'GET', '/api/jobs', { token: 'tok-paid' });
job = r.body.jobs[0];
assert.equal(job.contractTotalCents, 1285000 - 56500 - 20000); assert.equal(job.contractTotal, '$12,085.00');
assert.deepEqual(job.changeOrders.filter(c => c.amountCents < 0).map(c => c.amountCents), [-56500, -20000]);
r = await call2(inv, 'POST', '/api/invoices', { token: 'tok-paid', body: { jobId: quoteId } });
assert.equal(r.status, 201); assert.equal(r.body.invoice.subtotalCents, 1208500); assert.equal(r.body.invoice.taxCents, -6500);
assert.deepEqual(r.body.invoice.lines.filter(l => l.amountCents < 0).map(l => l.amount), ['-$565.00', '-$200.00']);
// A quote's price is never read as negative.
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { title: 'Quote', mode: 'New Scope', clientEmail: 'jane@client.test', price: '-$700', amounts: { subtotal: '-$700' }, document: text } });
r = await A('GET', '/api/approvals/' + r.body.id, { id: r.body.id }); assert.equal(r.body.approval.amounts.totalCents, 70000);
console.log('ok: a credit change order lowers the contract total and the invoice');

await server.stop(); proxy.close();
