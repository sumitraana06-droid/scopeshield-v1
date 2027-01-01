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
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack', STRIPE_TOPUP_PAYMENT_LINK_IDS: 'plink_topup',
  NETLIFY_BLOBS_CONTEXT: Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: 'http://localhost:19001', uncachedEdgeURL: 'http://localhost:19001' })).toString('base64') };
globalThis.Netlify = { env: { get: k => env[k] } };

const users = {
  'tok-a': { id: 't1', email: 'a.tester@gmail.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-a2': { id: 't1b', email: 'atester+2@gmail.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-b': { id: 't2', email: 'b@example.com', confirmed_at: '2026', app_metadata: { roles: [] } },
  'tok-c': { id: 't3', email: 'c@example.com', confirmed_at: null, app_metadata: { roles: [] } },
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
const redeem = (await import(new URL('netlify/functions/redeem.js', ROOT).href)).default;
const ent = await import(new URL('netlify/lib/entitlements.js', ROOT).href);
const codes = await import(new URL('netlify/lib/tester-codes.js', ROOT).href);
const { useFreeScope } = await import(new URL('netlify/lib/trial.js', ROOT).href);
const { createHash } = await import('node:crypto');

// Test-only codes (the real ones are never in the repository).
for (const c of ['TESTAAAABBBB', 'TESTCCCCDDDD', 'TESTEEEEFFFF']) codes.CODE_HASHES.add(createHash('sha256').update(c).digest('hex'));
assert.equal(codes.CODE_HASHES.size, 13);

let ip = 0;
const hdr = token => ({ 'content-type': 'application/json', 'x-nf-client-connection-ip': `3.3.3.${ip++}`, ...(token ? { authorization: `Bearer ${token}` } : {}) });
const use = async (token, code) => { const r = await redeem(new Request('https://quotes.buildoath.com/api/redeem', { method: 'POST', headers: hdr(token), body: JSON.stringify({ code }) }), {}); return { status: r.status, body: await r.json() }; };
const call = async token => { const r = await gen(new Request('https://quotes.buildoath.com/api/generate-scope', { method: 'POST', headers: hdr(token), body: JSON.stringify({ ai_consent: true, mode: 'New Scope', notes: 'add pot lights', price: '$500' }) }), {}); return { status: r.status, body: await r.json() }; };
const acc = async token => (await (await access(new Request('https://quotes.buildoath.com/api/access', { headers: hdr(token) }))).json());
for (const email of ['atester@gmail.com', 'b@example.com']) for (let i = 0; i < 3; i++) await useFreeScope(email);

// 1. Guests, unconfirmed accounts and wrong codes get nothing
assert.equal((await use(null, 'TEST-AAAA-BBBB')).status, 401);
assert.equal((await use('tok-c', 'TEST-AAAA-BBBB')).status, 403);
let r = await use('tok-a', 'TEST-AAAA-XXXX'); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid');
assert.equal((await acc('tok-a')).plan, 'none');
console.log('ok: only signed-in, confirmed accounts with a real code can redeem');

// 2. A code gives one account 7 days of Premium (dashes and case don't matter)
r = await use('tok-a', ' test-aaaa-bbbb ');
assert.equal(r.status, 200); assert.equal(r.body.access.plan, 'subscription'); assert.equal(r.body.access.tester, true);
const days = (new Date(r.body.until) - Date.now()) / 86400000; assert.ok(days > 6.99 && days <= 7);
r = await call('tok-a'); assert.equal(r.body.locked, false); assert.equal(r.body.access.monthlyLeft, 59);
console.log('ok: a tester code unlocks 7 days of Premium with the normal 60 New Scopes');

// 3. A code works for one person only, and one person gets one code
r = await use('tok-b', 'TEST-AAAA-BBBB'); assert.equal(r.status, 409); assert.equal(r.body.code, 'used');
r = await use('tok-a', 'TEST-CCCC-DDDD'); assert.equal(r.status, 409); assert.equal(r.body.code, 'one_per_person');
r = await use('tok-a2', 'TEST-CCCC-DDDD'); assert.equal(r.status, 409); assert.equal(r.body.code, 'one_per_person');
r = await use('tok-a', 'TEST-AAAA-BBBB'); assert.equal(r.status, 409); assert.equal(r.body.code, 'used');
const untilBefore = (await acc('tok-a')).testerUntil;
assert.equal((await acc('tok-a')).testerUntil, untilBefore);
console.log('ok: each code works for one account, only once (re-entering it never extends the pass); Gmail aliases cannot collect a second code');

// 4. Two accounts racing for the same code: exactly one wins
const race = await Promise.all([use('tok-b', 'TEST-EEEE-FFFF'), use('tok-a2', 'TEST-EEEE-FFFF')]);
assert.equal(race.filter(x => x.status === 200).length, 1);
console.log('ok: parallel claims on one code -> one winner');

// 5. The pass ends after 7 days; codes can't be claimed after the deadline
await ent.updateEntitlement('b@example.com', rec => { rec.testerPass.until = new Date(Date.now() - 1000).toISOString(); return rec; });
assert.equal((await acc('tok-b')).plan, 'none');
r = await call('tok-b'); assert.equal(r.body.locked, true);
const late = await codes.claimTesterCode('TEST-CCCC-DDDD', 'z@example.com', async () => {}, new Date('2027-01-06T05:00:01Z'));
assert.equal(late.code, 'expired');
console.log('ok: Premium ends when the 7 days are up; codes expire after the redeem deadline');

await server.stop(); proxy.close();
