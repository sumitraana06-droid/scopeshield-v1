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




const appr = (await import(new URL('netlify/functions/approvals.js', ROOT).href)).default;
const hist = (await import(new URL('netlify/functions/history.js', ROOT).href)).default;
const feedback = (await import(new URL('netlify/functions/feedback.js', ROOT).href)).default;
const { getStore } = await import('@netlify/blobs');
const req = (fn, path, { token, body, id, method = 'POST', ip = '3.3.3.3', cookie } = {}) => fn(new Request('https://quotes.buildoath.com' + path, { method, headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
const genReq = (body, token) => req(gen, '/api/generate-scope', { token, body, ip: `8.1.1.${Math.floor(Math.random() * 200)}` });

// 1. AI consent is required before anything reaches the AI
const callsBefore = makeCalls;
let r = await genReq({ notes: 'add 4 pot lights' });
assert.equal(r.status, 428); assert.equal(r.body.code, 'ai_consent_required'); assert.equal(makeCalls, callsBefore);
r = await genReq({ notes: 'add 4 pot lights', ai_consent: 'yes' }); assert.equal(r.status, 428);
console.log('ok: no consent, no AI call (Apple 5.1.2(i))');

// 2. History: paid full scopes are saved without raw notes; guests' previews are not
await sendEvent('checkout.session.completed', { id: 'cs_h', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_h', subscription: 'sub_h', customer_details: { email: 'paid@example.com' } });
r = await genReq({ notes: 'SECRET NOTE TEXT about the client', client_name: 'Jane R.', price: '$850', timeline: '3 days', mode: 'Change Order', ai_consent: true }, 'tok-paid');
assert.equal(r.status, 200); assert.equal(r.body.locked, false); assert.match(r.body.historyId, /^[A-Za-z0-9_-]{16}$/);
const hid = r.body.historyId;
r = await genReq({ notes: 'guest notes', ai_consent: true });
assert.equal(r.status, 401); assert.equal(r.body.historyId, undefined);
let list = await req(hist, '/api/history', { token: 'tok-paid', method: 'GET' });
assert.equal(list.body.items.length, 1); assert.equal(list.body.items[0].clientName, 'Jane R.');
let item = await req(hist, `/api/history/${hid}`, { token: 'tok-paid', id: hid, method: 'GET' });
assert.equal(item.body.item.client_message, 'SECRET MESSAGE'); assert.deepEqual(item.body.item.deliverables, ['A', 'B', 'C', 'D']);
assert.ok(!JSON.stringify(item.body).includes('SECRET NOTE TEXT'));
assert.equal((await req(hist, `/api/history/${hid}`, { token: 'tok-pack', id: hid, method: 'GET' })).status, 404);
assert.equal((await req(hist, '/api/history', { method: 'GET' })).status, 401);
await req(hist, `/api/history/${hid}`, { token: 'tok-paid', id: hid, method: 'DELETE' });
assert.equal((await req(hist, '/api/history', { token: 'tok-paid', method: 'GET' })).body.items.length, 0);
console.log('ok: scope history saved per account (no raw notes), private to its owner, deletable');

// 3. Client copy + certificate
const doc = { mode: 'Change Order', clientName: 'Jane', price: '$850', timeline: '3 days', document: 'INCLUDED DELIVERABLES -> 4 pot lights and faucet swap' };
const id = (await req(appr, '/api/approvals', { token: 'tok-paid', body: doc })).body.id;
r = await req(appr, `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: true, clientEmail: 'not-an-email' } }); assert.equal(r.status, 400);
const m0 = mails.length;
r = await req(appr, `/api/approvals/${id}/approve`, { id, ip: '5.6.7.8', body: { name: 'Jane Roe', consent: true, clientEmail: 'Jane@Client.com' } });
assert.equal(r.status, 200);
const newMails = mails.slice(m0);
assert.ok(newMails.some(m => m.to === 'paid@example.com' && /signed your change order/.test(m.subject)));
const copy = newMails.find(m => m.to === 'jane@client.com'); assert.ok(copy && copy.subject === 'Your signed change order · $850' && copy.html.includes('/approve/' + id));
assert.ok(!JSON.stringify((await req(appr, `/api/approvals/${id}`, { id, method: 'GET' })).body).includes('jane@client.com'));
console.log('ok: client can request a copy by email; contractor still alerted; client email not public');
r = await req(appr, `/api/approvals/${id}/certificate`, { id, method: 'GET' }); assert.equal(r.status, 401);
r = await req(appr, `/api/approvals/${id}/certificate`, { id, method: 'GET', token: 'tok-pack' }); assert.equal(r.status, 404);
r = await req(appr, `/api/approvals/${id}/certificate`, { id, method: 'GET', cookie: 'nf_jwt=tok-paid' });
assert.equal(r.status, 200); const c = r.body.certificate;
assert.equal(c.approval.ip, '5.6.7.8'); assert.equal(c.approval.name, 'Jane Roe'); assert.equal(c.approval.clientEmail, 'jane@client.com'); assert.equal(c.documentHash.length, 64); assert.match(c.approval.consentText, /agree to sign it electronically/);
console.log('ok: signing certificate (IP, device, consent, fingerprint) only for the contractor who sent it');

// 4. Report AI output + client errors
const m1 = mails.length;
r = await req(feedback, '/api/report', { body: { reason: 'offensive', details: 'rude wording', excerpt: 'some text' } });
assert.equal(r.status, 200); assert.equal(mails.at(-1).to, 'support@buildoath.com'); assert.match(mails.at(-1).subject, /offensive/);
const reports = await getStore({ name: 'content-reports', consistency: 'strong' }).list(); assert.equal(reports.blobs.length, 1);
r = await req(feedback, '/api/client-error', { body: { message: 'TypeError: x is undefined', source: 'https://quotes.buildoath.com/', line: 10 } });
assert.equal(r.status, 200);
console.log('ok: AI results can be reported from inside the app (Google Play); browser errors are collected');
await server.stop(); proxy.close();
