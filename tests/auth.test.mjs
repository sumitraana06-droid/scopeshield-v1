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
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack', MAILER_WEBHOOK_URL: 'https://hook.make.test/abc', MAILER_KEY: 'k3y',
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
let makeCalls = 0, makeFail = false; const mails = []; const created = []; let mailFail = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.pathname === '/.netlify/identity/user') {
    const auth = new Headers(init.headers).get('authorization') || '';
    const u = users[auth.replace('Bearer ', '')];
    return u ? Response.json(u) : new Response('no', { status: 401 });
  }
  if (url.host === 'hook.make.test') { mails.push(JSON.parse(init.body)); return new Response(mailFail ? 'no' : 'Accepted', { status: mailFail ? 500 : 200 }); }
  if (url.host === 'identity.test' && url.pathname === '/admin/users' && (init.method || 'GET') === 'POST') {
    const b = JSON.parse(init.body); const id = crypto.randomUUID(); adminUsers[id] = { id, email: b.email, confirmed_at: b.confirm ? '2026' : null, app_metadata: {}, pw: b.password }; created.push(b); return Response.json(adminUsers[id]);
  }
  if (url.host === 'identity.test') { console.log('ID', init.method || 'GET', url.pathname, init.body || '');
    if (url.pathname === '/admin/users') return Response.json({ users: Object.values(adminUsers).filter(u => u.email.includes(url.searchParams.get('filter'))) });
    const id = url.pathname.split('/').pop();
    if ((init.method || 'GET') === 'PUT') { const b = JSON.parse(init.body); if (b.app_metadata) adminUsers[id].app_metadata = b.app_metadata; if (b.password) adminUsers[id].pw = b.password; if (b.confirm) adminUsers[id].confirmed_at = '2026'; }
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


const auth = (await import(new URL('netlify/functions/auth.js', ROOT).href)).default;
const call2 = async (path, body, ip = '4.4.4.4') => {
  const r = await auth(new Request('https://quotes.buildoath.com' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip }, body: JSON.stringify(body) }), {});
  return { status: r.status, body: await r.json() };
};
const tokenFrom = mail => /#set-password=([A-Za-z0-9_-]+)/.exec(mail.html)[1];

// 1. new sign-up: email only, branded mail from our mailer, generic answer
let r = await call2('/api/auth/start', { email: 'New.Person@Example.com', intent: 'signup' });
assert.equal(r.status, 200); assert.match(r.body.message, /Check your inbox/);
let m = mails.at(-1); assert.equal(m.key, 'k3y'); assert.equal(m.to, 'new.person@example.com'); assert.equal(m.subject, 'Finish creating your BuildOath Quotes account');
assert.ok(m.html.includes('BuildOath Quotes') && m.html.includes('Set my password') && m.html.includes('https://quotes.buildoath.com/#set-password='));
console.log('ok: sign-up sends one branded email with a set-password link');

// 2. completing creates a confirmed account with that password; link is single use
const tok = tokenFrom(m);
r = await call2('/api/auth/complete', { token: tok, password: 'short' }); assert.equal(r.status, 400);
r = await call2('/api/auth/complete', { token: tok, password: 'correct horse 1' }); assert.equal(r.status, 200); assert.equal(r.body.email, 'new.person@example.com');
const acct = Object.values(adminUsers).find(u => u.email === 'new.person@example.com'); assert.ok(acct && acct.pw === 'correct horse 1' && acct.confirmed_at);
r = await call2('/api/auth/complete', { token: tok, password: 'another pass 2' }); assert.equal(r.status, 410);
console.log('ok: link creates a confirmed account, then cannot be reused');

// 3. sign-up with an existing email: same answer, "you already have an account" email with reset link
r = await call2('/api/auth/start', { email: 'new.person@example.com', intent: 'signup' });
assert.equal(r.status, 200); assert.match(r.body.message, /Check your inbox/);
m = mails.at(-1); assert.equal(m.subject, 'You already have a BuildOath Quotes account');
r = await call2('/api/auth/complete', { token: tokenFrom(m), password: 'brand new pw 3' }); assert.equal(r.status, 200);
assert.equal(acct.pw, 'brand new pw 3'); assert.equal(Object.values(adminUsers).filter(u => u.email === 'new.person@example.com').length, 1);
console.log('ok: existing email gets a reset-style email; no duplicate account');

// 4. forgot password for existing / unknown emails
r = await call2('/api/auth/start', { email: 'legacy@example.com', intent: 'reset' }, '4.4.4.5');
m = mails.at(-1); assert.equal(m.subject, 'Reset your BuildOath Quotes password');
r = await call2('/api/auth/start', { email: 'nobody@example.com', intent: 'reset' }, '4.4.4.5');
assert.equal(r.status, 200); m = mails.at(-1); assert.equal(m.subject, 'Finish creating your BuildOath Quotes account');
console.log('ok: reset emails for known accounts; unknown emails are invited to sign up (same answer either way)');

// 5. expiry and tampering
const { getStore } = await import('@netlify/blobs');
const crypto2 = await import('node:crypto');
const t2 = tokenFrom(m); const key = crypto2.createHash('sha256').update(t2).digest('hex');
const st = getStore({ name: 'auth-tokens', consistency: 'strong' }); const rec = await st.get(key, { type: 'json' });
await st.setJSON(key, { ...rec, expiresAt: Date.now() - 1 });
r = await call2('/api/auth/complete', { token: t2, password: 'whatever pw 9' }); assert.equal(r.status, 410); assert.match(r.body.error, /expired/);
r = await call2('/api/auth/complete', { token: 'x'.repeat(43), password: 'whatever pw 9' }); assert.equal(r.status, 410);
r = await call2('/api/auth/complete', { token: '../etc', password: 'whatever pw 9' }); assert.equal(r.status, 400);
console.log('ok: expired, unknown and malformed links are refused');

// 6. abuse limits: max 3 emails per inbox per 15 min; 10 requests per IP per 10 min
const before = mails.length;
for (let i = 0; i < 5; i++) await call2('/api/auth/start', { email: 'victim@example.com', intent: 'reset' }, `5.5.5.${i}`);
assert.equal(mails.length - before, 3);
let codes = []; for (let i = 0; i < 12; i++) codes.push((await call2('/api/auth/start', { email: `x${i}@example.com`, intent: 'signup' }, '6.6.6.6')).status);
assert.ok(codes.includes(429));
console.log('ok: one inbox gets at most 3 emails per 15 minutes; one IP is throttled');

// 7. mail failure is reported honestly; email validation
mailFail = true; r = await call2('/api/auth/start', { email: 'fail@example.com', intent: 'signup' }, '7.7.7.1'); assert.equal(r.status, 503); mailFail = false;
r = await call2('/api/auth/start', { email: 'not-an-email', intent: 'signup' }, '7.7.7.2'); assert.equal(r.status, 400);
console.log('ok: tells the visitor when the email could not be sent; rejects invalid emails');

// 8. signed alert goes through the same mailer
const alerts = await import(new URL('netlify/lib/alerts.js', ROOT).href);
const res = await alerts.sendSignedAlert({ id: 'AbCdEfGhIjKlMnOpQrStUv', owner: 'mike@apex.test', mode: 'Change Order', clientName: 'Jane', price: '$850', approval: { name: 'Jane Roe', approvedAt: '2026-12-11T05:10:00Z' } }, 'https://quotes.buildoath.com/approve/x');
assert.equal(res.sent, true); m = mails.at(-1); assert.equal(m.to, 'mike@apex.test'); assert.equal(m.subject, 'Jane Roe signed your change order · $850');
console.log('ok: signing alert uses the branded mailer');
await server.stop(); proxy.close();
