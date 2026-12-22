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



const { hit, LIMITS } = await import(new URL('netlify/lib/ratelimit.js', ROOT).href);
const appr = (await import(new URL('netlify/functions/approvals.js', ROOT).href)).default;
const alerts = await import(new URL('netlify/lib/alerts.js', ROOT).href);

// 1. guests can't generate at all, and no AI call is made for them
const gcall = (ip) => gen(new Request('https://getscopeshield.app/api/generate-scope', { method: 'POST', headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip }, body: JSON.stringify({ ai_consent: true, notes: 'pot lights' }) }), {});
const makeBefore = makeCalls;
const results = await Promise.all(Array.from({ length: 4 }, () => gcall('7.7.7.7')));
assert.deepEqual(results.map(r => r.status), [401, 401, 401, 401]);
assert.equal((await results[0].json()).code, 'signup_required'); assert.equal(makeCalls, makeBefore);
console.log('ok: guests are asked to sign up; no AI call is made');

// 2. a paying user on the same network still works
await sendEvent('checkout.session.completed', { id: 'cs_rl', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_rl', subscription: 'sub_rl', customer_details: { email: 'paid@example.com' } });
const pr = await gen(new Request('https://getscopeshield.app/api/generate-scope', { method: 'POST', headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': '7.7.7.7', authorization: 'Bearer tok-paid' }, body: JSON.stringify({ ai_consent: true, notes: 'x' }) }), {});
assert.equal(pr.status, 200); assert.equal((await pr.json()).locked, false);
console.log('ok: a paying user on the same network still works');

// 3. IP backstop
let last;
for (let i = 0; i < LIMITS.generateIp.max + 1; i++) last = await hit('generate-ip', '8.8.8.8', LIMITS.generateIp);
assert.equal(last.allowed, false); console.log('ok: per-network backstop kicks in after', LIMITS.generateIp.max);

// 4. window resets
const short = { max: 2, windowMs: 300 };
await hit('t', 'x', short); await hit('t', 'x', short); assert.equal((await hit('t', 'x', short)).allowed, false);
await new Promise(r => setTimeout(r, 350)); assert.equal((await hit('t', 'x', short)).allowed, true);
console.log('ok: window resets after it expires');

// 5. alert email content
const rec = { id: 'AbCdEfGhIjKlMnOpQrStUv', owner: 'mike@apex.test', mode: 'Change Order', clientName: 'Jane R. <script>', price: '$850', timeline: '3 days', paymentSplit: '50/50', contract: { total: '$12,850' }, approval: { name: 'Jane Roe', approvedAt: '2026-12-11T05:10:00Z' } };
const mail = alerts.buildSignedEmail(rec, 'https://getscopeshield.app/approve/AbCdEfGhIjKlMnOpQrStUv');
assert.equal(mail.subject, 'Jane Roe signed your change order · $850');
assert.ok(mail.html.includes('Jane R. &lt;script&gt;') && !mail.html.includes('<script>') && mail.html.includes('$12,850') && mail.html.includes('ABCDEFGH'));
assert.equal((await alerts.sendSignedAlert(rec, 'u')).reason, 'not-configured');
// A quote is called a quote, as on the signing page; anything else stays a scope of work.
assert.equal(alerts.buildSignedEmail({ ...rec, mode: 'New Scope', title: 'Quote' }, 'u').subject, 'Jane Roe signed your quote · $850');
assert.equal(alerts.buildSignedEmail({ ...rec, mode: 'New Scope', title: 'Scope of work' }, 'u').subject, 'Jane Roe signed your scope of work · $850');
console.log('ok: alert email built (HTML escaped); skipped cleanly when mailer not configured');

// 6. signing still succeeds when the mail server is down
env.ZOHO_SMTP_USER = 'support@getscopeshield.app'; env.ZOHO_SMTP_PASS = 'x'; env.ZOHO_SMTP_HOST = '127.0.0.1'; env.ZOHO_SMTP_PORT = '2599';
const A = async (method, path, { token, body, id, ip } = {}) => {
  const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip || '9.9.9.9' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await appr(new Request('https://getscopeshield.app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {} });
  return { status: r.status, body: await r.json() };
};
let r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { mode: 'Change Order', clientEmail: 'jane@client.test', price: '$850', document: 'INCLUDED DELIVERABLES -> 4 pot lights, faucet swap' } });
const id = r.body.id; const t0 = Date.now();
r = await A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: true, code: await codeFor(id) } });
assert.equal(r.status, 200); assert.equal(r.body.approval.status, 'approved');
console.log(`ok: signature saved even though the mail server is down (${Date.now() - t0} ms)`);

// 7. sign attempts are rate limited per IP
let codes2 = [];
for (let i = 0; i < 22; i++) codes2.push((await A('POST', `/api/approvals/${id}/approve`, { id, ip: '6.6.6.6', body: { name: 'X Y', consent: true } })).status);
assert.ok(codes2.includes(429)); console.log('ok: repeated signing attempts from one IP are throttled');
await server.stop(); proxy.close();
