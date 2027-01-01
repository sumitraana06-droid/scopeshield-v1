// Run with: npm test
import { BlobsServer } from '@netlify/blobs/server';
import { setEnvironmentContext } from '@netlify/blobs';
import os from 'node:os';
import path from 'node:path';
const ROOT = new URL('../', import.meta.url);
import Stripe from 'stripe';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopeshield-blobs-'));
const server = new BlobsServer({ directory: dir, token: 'tok', port: 18990 });
await server.start();
// Production Blobs applies conditional writes atomically; the local test server
// does not, so serialize writes through a tiny proxy to model that.
import http from 'node:http';
let chain = Promise.resolve();
const proxy = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    const run = async () => {
      const r = await fetch('http://localhost:18990' + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length')), body: ['GET','HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(buf);
    };
    if (req.method === 'PUT') { chain = chain.then(run, run); } else { run(); }
  });
}).listen(19000);
setEnvironmentContext({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19000', uncachedEdgeURL: 'http://localhost:19000' });

const env = { MAKE_WEBHOOK_URL: 'https://make.test/hook', STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack', STRIPE_TOPUP_PAYMENT_LINK_IDS: 'plink_topup',
  NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19000', uncachedEdgeURL: 'http://localhost:19000' })).toString('base64') };
globalThis.Netlify = { env: { get: k => env[k] } };

const users = {
  'tok-sub': { id: 'm1', email: 'sub@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-race': { id: 'm2', email: 'race@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-free': { id: 'm3', email: 'nosub@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-legacy': { id: 'm4', email: 'legacy@example.com', confirmed_at: '2026', app_metadata: { roles: ['premium-user'] } },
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
const ent = await import(new URL('netlify/lib/entitlements.js', ROOT).href);
const { useFreeScope } = await import(new URL('netlify/lib/trial.js', ROOT).href);

let ip = 0;
const call = async (token, mode = 'New Scope') => {
  const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': `2.2.${Math.floor(ip / 200)}.${ip++ % 200}`, authorization: `Bearer ${token}` };
  const r = await gen(new Request('https://quotes.buildoath.com/api/generate-scope', { method: 'POST', headers, body: JSON.stringify({ ai_consent: true, mode, notes: 'add pot lights', price: '$500' }) }), {});
  return { status: r.status, body: await r.json() };
};
const acc = async token => (await (await access(new Request('https://quotes.buildoath.com/api/access', { headers: { authorization: `Bearer ${token}` } }))).json());
const sendEvent = async (type, object, id) => {
  const payload = JSON.stringify({ id: id || 'evt_' + Math.random().toString(36).slice(2), type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test' });
  const r = await hook(new Request('https://x/.netlify/functions/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': sig }, body: payload }));
  return { status: r.status, body: await r.json() };
};
const setUsed = (email, used) => ent.updateEntitlement(email, rec => { rec.scopeUsage = { period: ent.billingPeriod(rec).key, used }; return rec; });

for (const email of ['sub@example.com', 'race@example.com', 'nosub@example.com', 'legacy@example.com']) for (let i = 0; i < 3; i++) await useFreeScope(email);

// 1. Billing months follow the Stripe anchor, clamped like Stripe does
const p = ent.billingPeriod({ subscription: { billingAnchor: '2026-01-31T10:00:00.000Z' } }, new Date('2026-03-05T00:00:00Z'));
assert.equal(p.start.toISOString(), '2026-02-28T10:00:00.000Z'); assert.equal(p.end.toISOString(), '2026-03-31T10:00:00.000Z');
const q = ent.billingPeriod({ subscription: { billingAnchor: '2026-01-31T10:00:00.000Z' } }, new Date('2026-03-31T10:00:00Z'));
assert.equal(q.start.toISOString(), '2026-03-31T10:00:00.000Z');
const cal = ent.billingPeriod({ subscription: null }, new Date('2026-12-15T03:00:00Z'));
assert.equal(cal.start.toISOString(), '2026-12-01T00:00:00.000Z'); assert.equal(cal.end.toISOString(), '2027-01-01T00:00:00.000Z');
assert.equal(ent.monthlyUsed({ scopeUsage: { period: '2026-11-01T00:00:00.000Z', used: 60 } }, new Date('2026-12-15T03:00:00Z')), 0);
console.log('ok: billing month follows the subscription date and resets each month');

// 2. A new subscriber has 60 New Scopes; the Stripe anchor is stored
let r = await sendEvent('checkout.session.completed', { id: 'cs_s', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_s', subscription: 'sub_s', customer_details: { email: 'sub@example.com' } });
assert.equal(r.body.granted, 'subscription');
await sendEvent('customer.subscription.updated', { id: 'sub_s', customer: 'cus_s', status: 'active', billing_cycle_anchor: Math.floor(Date.now() / 1000) - 3 * 86400 });
assert.ok((await ent.readEntitlement('sub@example.com')).subscription.billingAnchor);
let a = await acc('tok-sub');
assert.equal(a.plan, 'subscription'); assert.equal(a.monthlyLimit, 60); assert.equal(a.monthlyLeft, 60); assert.ok(a.resetsAt);
console.log('ok: subscribers start each month with 60 New Scopes');

// 3. New Scopes count down; change orders don't count; at 0 New Scope stops before any AI call
await setUsed('sub@example.com', 58);
r = await call('tok-sub'); assert.equal(r.body.locked, false); assert.equal(r.body.access.monthlyLeft, 1); assert.equal(r.body.usedNewScope, 'monthly');
r = await call('tok-sub'); assert.equal(r.body.access.monthlyLeft, 0);
r = await call('tok-sub', 'Change Order'); assert.equal(r.body.locked, false); assert.equal(r.body.access.monthlyLeft, 0); assert.equal(r.body.usedNewScope, null);
const before = makeCalls;
r = await call('tok-sub'); assert.equal(r.status, 402); assert.equal(r.body.code, 'monthly_limit_reached');
assert.ok(!JSON.stringify(r.body).includes('SECRET')); assert.equal(makeCalls, before);
r = await call('tok-sub', 'Change Order'); assert.equal(r.body.locked, false);
console.log('ok: 60 New Scopes a month, change orders stay unlimited, no AI call once used up');

// 4. Top-up adds 20 (once per checkout), used after the monthly allowance, refunded on failure
const topupEvt = { id: 'cs_t', mode: 'payment', payment_status: 'paid', payment_link: 'plink_topup', customer_details: { email: 'sub@example.com' } };
r = await sendEvent('checkout.session.completed', topupEvt); assert.equal(r.body.granted, 'topup');
await sendEvent('checkout.session.async_payment_succeeded', topupEvt);
assert.equal((await acc('tok-sub')).topupCredits, 20);
makeFail = true; r = await call('tok-sub'); assert.equal(r.status, 502); makeFail = false;
assert.equal((await acc('tok-sub')).topupCredits, 20);
r = await call('tok-sub'); assert.equal(r.body.locked, false); assert.equal(r.body.usedNewScope, 'topup'); assert.equal(r.body.access.topupCredits, 19);
assert.equal((await ent.readEntitlement('sub@example.com')).packCredits, 0);
console.log('ok: $5 top-up adds 20 New Scopes once, used after the month runs out, refunded on failure');

// 5. Failure refunds the monthly allowance too
await setUsed('sub@example.com', 10);
makeFail = true; await call('tok-sub'); makeFail = false;
assert.equal((await acc('tok-sub')).monthlyLeft, 50);
console.log('ok: failed generation gives the monthly New Scope back');

// 6. Parallel requests can't overspend the last few
await sendEvent('checkout.session.completed', { id: 'cs_r', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_r', subscription: 'sub_r', customer_details: { email: 'race@example.com' } });
await setUsed('race@example.com', 57);
const runs = await Promise.all(Array.from({ length: 6 }, () => call('tok-race')));
assert.equal(runs.filter(x => x.body.locked === false).length, 3);
assert.equal(runs.filter(x => x.body.code === 'monthly_limit_reached').length, 3);
console.log('ok: 6 parallel New Scopes with 3 left -> exactly 3 generated');

// 7. Top-ups don't unlock anything without a subscription
await sendEvent('checkout.session.completed', { id: 'cs_n', mode: 'payment', payment_status: 'paid', payment_link: 'plink_topup', customer_details: { email: 'nosub@example.com' } });
a = await acc('tok-free'); assert.equal(a.plan, 'none');
r = await call('tok-free'); assert.equal(r.body.locked, true);
console.log('ok: top-up credits only work with an active subscription');

// 8. Legacy premium accounts (no Stripe record) get the same monthly allowance by calendar month
a = await acc('tok-legacy'); assert.equal(a.plan, 'subscription'); assert.equal(a.monthlyLeft, 60);
r = await call('tok-legacy'); assert.equal(r.body.access.monthlyLeft, 59);
console.log('ok: legacy premium accounts get 60 New Scopes per calendar month');

await server.stop(); proxy.close();
