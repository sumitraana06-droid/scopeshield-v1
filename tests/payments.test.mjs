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
const server = new BlobsServer({ directory: dir, token: 'tok', port: 18989 });
await server.start();
// Production Blobs applies conditional writes atomically; the local test server
// does not, so serialize writes through a tiny proxy to model that.
import http from 'node:http';
let chain = Promise.resolve();
const proxy = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    const run = async () => {
      const r = await fetch('http://localhost:18989' + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length')), body: ['GET','HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(buf);
    };
    if (req.method === 'PUT') { chain = chain.then(run, run); } else { run(); }
  });
}).listen(18999);
setEnvironmentContext({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:18999', uncachedEdgeURL: 'http://localhost:18999' });

const env = { MAKE_WEBHOOK_URL: 'https://make.test/hook', STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack',
  NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:18999', uncachedEdgeURL: 'http://localhost:18999' })).toString('base64') };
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
  const r = await gen(new Request('https://quotes.buildoath.com/api/generate-scope', { method: 'POST', headers, body: JSON.stringify({ ai_consent: true, notes: 'add pot lights', price: '$500' }) }), {});
  return { status: r.status, body: await r.json() };
};
const acc = async token => (await (await access(new Request('https://quotes.buildoath.com/api/access', { headers: token ? { authorization: `Bearer ${token}` } : {} }))).json());
const sendEvent = async (type, object, id) => {
  const payload = JSON.stringify({ id: id || 'evt_' + Math.random().toString(36).slice(2), type, data: { object } });
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test' });
  const r = await hook(new Request('https://x/.netlify/functions/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': sig }, body: payload }));
  return { status: r.status, body: await r.json() };
};

// Free scopes are tested below; use them up for the accounts that test paid plans.
const { useFreeScope } = await import(new URL('netlify/lib/trial.js', ROOT).href);
for (const email of ['paid@example.com', 'pack@example.com', 'legacy@example.com']) for (let i = 0; i < 3; i++) await useFreeScope(email);

// 1. Guests and forged tokens are asked to sign up: no AI call, no text
const makeBefore = makeCalls;
for (const t of [null, 'forged']) {
  const r = await call(t);
  assert.equal(r.status, 401); assert.equal(r.body.code, 'signup_required');
  assert.ok(!JSON.stringify(r.body).includes('SECRET'));
}
assert.equal(makeCalls, makeBefore);
console.log('ok: guests must sign up before generating');

// 1b. A new free account gets exactly 3 full scopes, then the preview paywall
assert.equal((await acc('tok-free')).freeLeft, 3);
const freeRuns = await Promise.all([call('tok-free'), call('tok-free'), call('tok-free'), call('tok-free')]);
const unlocked = freeRuns.filter(r => r.body.locked === false);
assert.equal(unlocked.length, 3); assert.ok(unlocked.every(r => r.body.usedFree === true && r.body.client_message === 'SECRET MESSAGE'));
const preview = freeRuns.find(r => r.body.locked === true);
assert.deepEqual(preview.body.deliverables, ['A','B']); assert.equal(preview.body.client_message, '');
assert.deepEqual(preview.body.hidden, { deliverables: 2, exclusions: 2, payment_milestones: 2, client_message: true });
assert.equal((await acc('tok-free')).freeLeft, 0);
console.log('ok: new accounts get exactly 3 full scopes (even in parallel), then preview only');

// 1c. Gmail dots and +tags share one set of free scopes
const { canonicalEmail } = await import(new URL('netlify/lib/trial.js', ROOT).href);
assert.equal(canonicalEmail('J.O.Smith+test@GoogleMail.com'), 'josmith@gmail.com');
assert.equal(canonicalEmail('jo.smith+a@company.ca'), 'jo.smith@company.ca');
console.log('ok: free scopes are counted per person, not per email variation');

// 2. Bad signature rejected
const bad = await hook(new Request('https://x', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=abc' }, body: '{}' }));
assert.equal(bad.status, 400); console.log('ok: forged stripe event rejected');

// 3. Subscription purchased BEFORE account exists => works once signed in (email case-insensitive)
let r = await sendEvent('checkout.session.completed', { id: 'cs_1', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_1', subscription: 'sub_1', customer_details: { email: 'PAID@example.com' } });
assert.equal(r.status, 200); assert.equal(r.body.granted, 'subscription');
r = await call('tok-paid'); assert.equal(r.body.locked, false); assert.equal(r.body.client_message, 'SECRET MESSAGE'); assert.equal(r.body.access.plan, 'subscription');
r = await call('tok-paid', { cookie: true }); assert.equal(r.body.locked, false);
console.log('ok: pay-before-signup subscription unlocks (header and cookie)');

// 4. Unconfirmed account with same email gets nothing
r = await call('tok-unconf'); assert.equal(r.status, 403); assert.equal(r.body.code, 'verify_required'); console.log('ok: unconfirmed email cannot claim purchase');

// 5. Cancel => locked again; duplicate event ignored
const cancelEvt = 'evt_cancel_1';
r = await sendEvent('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1', status: 'canceled' }, cancelEvt);
assert.equal(r.body.status, 'canceled');
r = await call('tok-paid'); assert.equal(r.body.locked, true);
r = await sendEvent('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1', status: 'canceled' }, cancelEvt);
assert.equal(r.body.duplicate, true);
console.log('ok: cancelled subscription loses access; retries ignored');

// 6. Resubscribe via update event
await sendEvent('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'active' });
assert.equal((await acc('tok-paid')).plan, 'subscription'); console.log('ok: reactivated subscription restores access');

// 7. 5-pack: exactly 5 full scopes, failures refunded, duplicate delivery not double-credited
const packEvt = { id: 'cs_pack', mode: 'payment', payment_status: 'paid', payment_link: 'plink_pack', customer: null, customer_details: { email: 'pack@example.com' } };
await sendEvent('checkout.session.completed', packEvt);
await sendEvent('checkout.session.async_payment_succeeded', packEvt);
assert.equal((await acc('tok-pack')).credits, 5);
makeFail = true; r = await call('tok-pack'); assert.equal(r.status, 502); makeFail = false;
assert.equal((await acc('tok-pack')).credits, 5); console.log('ok: failed generation refunds the credit');
for (let i = 4; i >= 0; i--) { r = await call('tok-pack'); assert.equal(r.body.locked, false); assert.equal(r.body.access.credits, i); }
r = await call('tok-pack'); assert.equal(r.body.locked, true);
const a = await acc('tok-pack'); assert.equal(a.plan, 'none'); assert.equal(a.hadPack, true);
console.log('ok: 5-pack gives exactly 5 full scopes, no double credit');

// 8. Concurrent use of last credit: only one wins
await sendEvent('checkout.session.completed', { ...packEvt, id: 'cs_pack2' });
const before = (await acc('tok-pack')).credits; assert.equal(before, 5);
const results = await Promise.all(Array.from({ length: 8 }, () => call('tok-pack')));
assert.equal(results.filter(x => x.body.locked === false).length, 5);
console.log('ok: 8 parallel requests on 5 credits -> exactly 5 full scopes');

// 9. Legacy premium role honoured, removed on cancel (customer lookup via stored map)
assert.equal((await acc('tok-legacy')).plan, 'subscription');
await sendEvent('checkout.session.completed', { id: 'cs_l', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_l', subscription: 'sub_l', customer_details: { email: 'legacy@example.com' } });
console.log('DBG', JSON.stringify(await sendEvent('customer.subscription.deleted', { id: 'sub_l', customer: 'cus_l', status: 'canceled' })));
assert.deepEqual(adminUsers['0b5e7c1a-1111-4a2b-9c3d-123456789abc'].app_metadata.roles, []);
console.log('ok: legacy premium role removed when subscription ends');

// 10. Other payment links ignored
r = await sendEvent('checkout.session.completed', { id: 'cs_o', mode: 'payment', payment_status: 'paid', payment_link: 'plink_other', customer_details: { email: 'free@example.com' } });
assert.equal(r.body.ignored, 'other-link'); assert.equal((await acc('tok-free')).plan, 'none');
console.log('ok: unrelated payment links ignored');

await server.stop(); proxy.close();
