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
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack', MAILER_WEBHOOK_URL: 'https://hook.make.test/abc', MAILER_KEY: 'k3y', MAKE_SCENARIO_KEY: 'ai-k3y',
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
let lastMakeBody = null; let makeCalls = 0, makeFail = false; const mails = []; const created = []; const deleted = []; let mailFail = false;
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
    if ((init.method || 'GET') === 'DELETE') { deleted.push(id); delete adminUsers[id]; return new Response(null, { status: 204 }); }
    if ((init.method || 'GET') === 'PUT') { const b = JSON.parse(init.body); if (b.app_metadata) adminUsers[id].app_metadata = b.app_metadata; if (b.password) adminUsers[id].pw = b.password; if (b.confirm) adminUsers[id].confirmed_at = '2026'; }
    return Response.json(adminUsers[id]);
  }
  if (url.host === 'make.test') {
    makeCalls++; lastMakeBody = JSON.parse(init.body);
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



const acct = (await import(new URL('netlify/functions/account.js', ROOT).href)).default;
const appr = (await import(new URL('netlify/functions/approvals.js', ROOT).href)).default;
const { getStore } = await import('@netlify/blobs');
const req = (fn, path, { token, body, id, method = 'POST', ip = '3.3.3.3' } = {}) => fn(new Request('https://getscopeshield.app' + path, { method, headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {} }).then(async r => ({ status: r.status, body: await r.json() }));

// AI key is sent to Make
await gen(new Request('https://getscopeshield.app/api/generate-scope', { method: 'POST', headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': '2.2.2.2', authorization: 'Bearer tok-free' }, body: JSON.stringify({ ai_consent: true, notes: 'x' }) }), {});
assert.equal(lastMakeBody.key, 'ai-k3y'); console.log('ok: AI requests carry the scenario key');

// Set up: tok-pack user (pack buyer, no subscription) with one signed + one pending document
const packUserId = Object.values(adminUsers).length; // placeholder
users['tok-pack'] = { id: 'aaaaaaaa-1111-4a2b-9c3d-123456789abc', email: 'pack@example.com', confirmed_at: '2026', app_metadata: { roles: [] } };
adminUsers['aaaaaaaa-1111-4a2b-9c3d-123456789abc'] = { id: 'aaaaaaaa-1111-4a2b-9c3d-123456789abc', email: 'pack@example.com', confirmed_at: '2026', app_metadata: {} };
await sendEvent('checkout.session.completed', { id: 'cs_pk', mode: 'payment', payment_status: 'paid', payment_link: 'plink_pack', customer_details: { email: 'pack@example.com' } });
const doc = { mode: 'Change Order', clientName: 'Jane', clientEmail: 'jane@client.test', price: '$850', document: 'INCLUDED DELIVERABLES -> 4 pot lights and faucet swap' };
const signedId = (await req(appr, '/api/approvals', { token: 'tok-pack', body: doc })).body.id;
const pendingId = (await req(appr, '/api/approvals', { token: 'tok-pack', body: doc })).body.id;
await req(appr, `/api/approvals/${signedId}/approve`, { id: signedId, body: { name: 'Jane Roe', consent: true, code: await codeFor(signedId) } });

// Guards
let r = await req(acct, '/api/account/delete', { body: { confirm: 'DELETE' } }); assert.equal(r.status, 401);
r = await req(acct, '/api/account/delete', { token: 'tok-pack', body: { confirm: 'yes' } }); assert.equal(r.status, 400);
await sendEvent('checkout.session.completed', { id: 'cs_sub9', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_9', subscription: 'sub_9', customer_details: { email: 'paid@example.com' } });
r = await req(acct, '/api/account/delete', { token: 'tok-paid', body: { confirm: 'DELETE' } }); assert.equal(r.status, 409); assert.equal(r.body.code, 'subscription_active');
console.log('ok: needs sign-in, typed DELETE, and no active subscription');

// Delete
const mailsBefore = mails.length;
r = await req(acct, '/api/account/delete', { token: 'tok-pack', body: { confirm: 'DELETE' } }); assert.equal(r.status, 200);
assert.ok(deleted.includes('aaaaaaaa-1111-4a2b-9c3d-123456789abc'));
const ent = await getStore({ name: 'entitlements', consistency: 'strong' }).get(encodeURIComponent('pack@example.com'));
assert.equal(ent, null);
const signed = (await req(appr, `/api/approvals/${signedId}`, { id: signedId, method: 'GET' })).body.approval;
assert.equal(signed.status, 'approved'); assert.equal(signed.approval.name, 'Jane Roe');
const rawSigned = await getStore({ name: 'approvals', consistency: 'strong' }).get(signedId, { type: 'json' }); assert.equal(rawSigned.owner, null);
const pend = (await req(appr, `/api/approvals/${pendingId}`, { id: pendingId, method: 'GET' })).body.approval; assert.equal(pend.status, 'withdrawn');
r = await req(appr, `/api/approvals/${pendingId}/approve`, { id: pendingId, body: { name: 'Jane Roe', consent: true } }); assert.equal(r.status, 410);
assert.equal(mails.length - mailsBefore, 1); assert.equal(mails.at(-1).subject, 'Your ScopeShield account was deleted'); assert.equal(mails.at(-1).to, 'pack@example.com');
console.log('ok: login, purchases and document list deleted; signed copy kept for the client without contractor email; unsigned withdrawn; confirmation emailed');
await server.stop(); proxy.close();
