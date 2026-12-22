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
  STRIPE_PREMIUM_PAYMENT_LINK_IDS: 'plink_sub,plink_pack', MAILER_WEBHOOK_URL: 'https://hook.make.test/mail', MAILER_KEY: 'k3y',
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
let makeCalls = 0, makeFail = false; const mails = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.host === 'hook.make.test') { mails.push(JSON.parse(init.body)); return new Response('Accepted'); }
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
const A = async (method, path, { token, body, id, ip } = {}) => {
  const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip || '9.9.9.9', 'user-agent': 'TestPhone/1.0' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await appr(new Request('https://getscopeshield.app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {}, ip: ip || '9.9.9.9' });
  return { status: r.status, body: await r.json() };
};
const doc = { title: 'Hallway lighting', mode: 'Change Order', clientName: 'Jane', clientEmail: 'jane@client.test', price: '$850', timeline: '3 days', paymentSplit: '50/50', contract: { original: '$12,000', change: '$850', total: '$12,850' }, contractor: 'Apex Electric', document: 'INCLUDED DELIVERABLES\n→ 4 pot lights\nOUT OF SCOPE\n✕ Drywall' };

let r = await A('POST', '/api/approvals', { body: doc }); assert.equal(r.status, 401);
r = await A('POST', '/api/approvals', { token: 'tok-free', body: doc }); assert.equal(r.status, 402);
await sendEvent('checkout.session.completed', { id: 'cs_s', mode: 'subscription', payment_status: 'paid', payment_link: 'plink_sub', customer: 'cus_s', subscription: 'sub_s', customer_details: { email: 'paid@example.com' } });
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...doc, document: 'short' } }); assert.equal(r.status, 400);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: doc }); assert.equal(r.status, 201);
const id = r.body.id; assert.match(r.body.url, /\/approve\/[A-Za-z0-9_-]{22}$/);
console.log('ok: only paying, signed-in users can create links');

r = await A('GET', '/api/approvals/x', { id: 'bad id!' }); assert.equal(r.status, 404);
r = await A('GET', '/api/approvals/' + id, { id }); assert.equal(r.status, 200); assert.equal(r.body.approval.status, 'pending');
assert.ok(!JSON.stringify(r.body).includes('paid@example.com')); assert.equal(r.body.approval.documentHash.length, 64);
const hash = r.body.approval.documentHash;
console.log('ok: client can view; contractor email not exposed');

r = await A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'J', consent: true } }); assert.equal(r.status, 400);
r = await A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: false } }); assert.equal(r.status, 400);
r = await A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Jane Roe', consent: true, documentHash: 'nope' } }); assert.equal(r.status, 409);
r = await A('POST', `/api/approvals/${id}/approve`, { id, ip: '5.6.7.8', body: { name: 'Jane Roe', consent: true, code: await codeFor(id), documentHash: hash } });
assert.equal(r.status, 200); assert.equal(r.body.approval.status, 'approved'); assert.equal(r.body.approval.approval.name, 'Jane Roe');
assert.ok(!('ip' in r.body.approval.approval));
r = await A('POST', `/api/approvals/${id}/approve`, { id, body: { name: 'Someone Else', consent: true } });
assert.equal(r.body.alreadyApproved, true); assert.equal(r.body.approval.approval.name, 'Jane Roe');
console.log('ok: name + consent required, tampered doc rejected, first signature is final, IP kept private');

r = await A('GET', '/api/approvals', { token: 'tok-paid' }); assert.equal(r.body.approvals.length, 1); assert.equal(r.body.approvals[0].status, 'approved');
r = await A('GET', '/api/approvals', { token: 'tok-pack' }); assert.equal(r.body.approvals.length, 0);
r = await A('GET', '/api/approvals'); assert.equal(r.status, 401);
console.log('ok: contractor sees only their own approvals');

// The contractor who sent a document can never sign it.
{
  const call = async (method, path, { token, cookie, body } = {}) => {
    const headers = { 'content-type': 'application/json', 'x-nf-client-connection-ip': '7.7.7.7' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (cookie) headers.cookie = cookie;
    const id = path.split('/')[3];
    const res = await appr(new Request('https://getscopeshield.app' + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), { params: id ? { id } : {}, ip: '7.7.7.7' });
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
  };
  const sign = { name: 'Jane Roe', consent: true };
  const sent = await call('POST', '/api/approvals', { token: 'tok-paid', body: doc });
  const url = `/api/approvals/${sent.body.id}`;
  assert.match(sent.cookie, /^ss_sender=[a-f0-9]{32}; .*HttpOnly; Secure/); assert.ok(!sent.cookie.includes('paid'));
  const mark = sent.cookie.split(';')[0];
  const other = (await call('GET', '/api/approvals', { token: 'tok-pack', cookie: mark })).cookie.split(';')[0];
  assert.ok(other.endsWith('.' + mark.split('=')[1]));

  // signed in, signed in by cookie, session expired, signed out, second account in the same browser
  for (const who of [{ token: 'tok-paid' }, { cookie: 'nf_jwt=tok-paid' }, { token: 'expired', cookie: mark }, { cookie: mark }, { token: 'tok-pack', cookie: other }]) {
    assert.equal((await call('GET', url, who)).body.sender, true);
    const res = await call('POST', url + '/approve', { ...who, body: sign });
    assert.equal(res.status, 403); assert.equal(res.body.sender, true);
    assert.equal((await call('POST', url + '/viewed', who)).body.owner, true);
  }
  assert.equal((await call('POST', url + '/messages', { cookie: mark, body: { message: 'Looks good to me' } })).status, 401);
  assert.equal((await call('GET', url)).body.approval.status, 'pending');

  // The client, and a client who is a contractor themselves, still can.
  assert.equal((await call('GET', url)).body.sender, false);
  const theirs = (await call('GET', '/api/approvals', { token: 'tok-pack' })).cookie.split(';')[0];
  const signed = await call('POST', url + '/approve', { token: 'tok-pack', cookie: theirs, body: { ...sign, code: await codeFor(sent.body.id) } });
  assert.equal(signed.status, 200); assert.equal(signed.body.approval.status, 'approved');
  console.log('ok: the contractor cannot sign their own document, signed in or out; the client can');
}

// stored audit record keeps IP + device
const { getStore } = await import('@netlify/blobs');
const rec = await getStore({ name: 'approvals', consistency: 'strong' }).get(id, { type: 'json' });
assert.equal(rec.approval.ip, '5.6.7.8'); assert.equal(rec.approval.userAgent, 'TestPhone/1.0'); assert.equal(rec.approval.documentHash, hash);
console.log('ok: audit record stores IP, device, time and document fingerprint');

// Edit a sent quote and resend it: same quote number, old link points to the new one.
const quoteDoc = { title: 'Quote', mode: 'New Scope', clientName: 'Apolo Manufacturing', clientEmail: 'buyer@apolo.test', clientPhone: '555-0100', price: '$14,000', timeline: '2 weeks', document: 'INCLUDED DELIVERABLES\n→ New panel\nOUT OF SCOPE\n✕ Permits',
  editor: { html: '<div id="quoteItems"><input class="q-rate" value="14000"></div>', fields: { price: '$14,000', notes: 'secret notes', client_name: 'Apolo Manufacturing' } } };
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: quoteDoc }); assert.equal(r.status, 201);
const q1 = r.body.id; const qNum = r.body.approval.quoteNumber; assert.match(qNum, /^Q-\d{4}$/);
r = await A('GET', '/api/approvals/' + q1, { id: q1 }); assert.ok(!('editor' in r.body.approval));
r = await A('GET', `/api/approvals/${q1}/edit`, { id: q1 }); assert.equal(r.status, 401);
r = await A('GET', `/api/approvals/${q1}/edit`, { id: q1, token: 'tok-pack' }); assert.equal(r.status, 404);
r = await A('GET', `/api/approvals/${q1}/edit`, { id: q1, token: 'tok-paid' }); assert.equal(r.status, 200);
assert.match(r.body.quote.editor.html, /q-rate/); assert.equal(r.body.quote.editor.fields.price, '$14,000'); assert.ok(!('notes' in r.body.quote.editor.fields));
assert.equal(r.body.quote.clientPhone, '555-0100');
console.log('ok: contractor (only) can open the editable copy of a sent quote; client view never includes it');

r = await A('POST', '/api/approvals', { token: 'tok-pack', body: { ...quoteDoc, replaces: q1 } }); assert.ok(r.status >= 400);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, mode: 'Change Order', replaces: q1 } }); assert.equal(r.status, 400);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, price: '$15,000', document: quoteDoc.document.replace('✕ Permits', '✕ Permits\n→ Haul away old panel'), replaces: q1 } }); assert.equal(r.status, 201);
assert.deepEqual(r.body.approval.changes.added, ['→ Haul away old panel']); assert.deepEqual(r.body.approval.changes.removed, []);
assert.equal(r.body.clientEmailed, true);
const q2 = r.body.id; assert.equal(r.body.approval.quoteNumber, qNum); assert.equal(r.body.approval.revision, 2);
assert.deepEqual(r.body.approval.changes.facts, [{ label: 'Price', from: '$14,000', to: '$15,000' }]);
r = await A('GET', '/api/approvals/' + q2, { id: q2 }); assert.equal(r.body.approval.changes.facts[0].to, '$15,000');
r = await A('GET', '/api/approvals/' + q1, { id: q1 }); assert.equal(r.body.approval.status, 'withdrawn'); assert.equal(r.body.approval.replacedBy, q2);
r = await A('POST', `/api/approvals/${q1}/approve`, { id: q1, body: { name: 'Jane Roe', consent: true } }); assert.equal(r.status, 410);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, replaces: q1 } }); assert.equal(r.status, 409);
console.log('ok: resending an edited quote keeps its number, retires the old link and points it to the new one');

r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, clientEmail: 'Client@Example.com', contractor: 'Apex Electric\n555-0199' } });
const e1 = r.body.id; const before = mails.length;
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, clientEmail: 'Client@Example.com', contractor: 'Apex Electric\n555-0199', price: '$16,000', replaces: e1 } });
assert.equal(r.status, 201); assert.equal(r.body.clientEmailed, true);
const sentMail = mails.slice(before).find(m => m.to === 'client@example.com');
assert.ok(sentMail); assert.match(sentMail.subject, /^Updated quote Q-\d{4} from Apex Electric$/);
assert.ok(sentMail.html.includes('$14,000 → $16,000')); assert.ok(sentMail.html.includes('/approve/' + r.body.id));
console.log('ok: the client is emailed when a quote is resent, with what changed and the new link');

r = await A('POST', `/api/approvals/${q2}/approve`, { id: q2, body: { name: 'Jane Roe', consent: true, code: await codeFor(q2) } }); assert.equal(r.status, 200);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, replaces: q2 } }); assert.equal(r.status, 409);
r = await A('POST', '/api/approvals', { token: 'tok-paid', body: quoteDoc }); assert.notEqual(r.body.approval.quoteNumber, qNum);
console.log('ok: a signed quote cannot be replaced, and the next new quote gets the next number');
// Signing takes a code emailed to the client.
{
  const store = getStore({ name: 'approvals', consistency: 'strong' });
  const send = async (extra = {}) => A('POST', '/api/approvals', { token: 'tok-paid', body: { ...quoteDoc, ...extra } });
  const act = (id, action, body, ip = '4.4.4.4') => A('POST', `/api/approvals/${id}/${action}`, { id, ip, body });
  const sign = { name: 'Jane Roe', consent: true };
  const codeIn = mail => /^(\d{6}) is your code/.exec(mail.subject)[1];
  const wrong = code => String((Number(code) + 1) % 1000000).padStart(6, '0');

  for (const clientEmail of ['', 'nope', 'PAID@example.com']) {
    const res = await send({ clientEmail }); assert.equal(res.status, 400); assert.equal(res.body.field, 'clientEmail');
  }
  console.log('ok: sending needs a client email that is not the contractor\'s own');

  let id = (await send()).body.id;
  let res = await A('GET', '/api/approvals/' + id, { id });
  assert.equal(res.body.approval.codeEmail, 'b•••@apolo.test'); assert.ok(!JSON.stringify(res.body).includes('buyer@'));
  res = await act(id, 'approve', sign); assert.equal(res.status, 400); assert.equal(res.body.needsCode, true);
  res = await act(id, 'approve', { ...sign, code: '123456' }); assert.equal(res.status, 400); // none sent yet
  let n = mails.length;
  res = await act(id, 'code', { email: 'contractor.other@example.com' });
  assert.equal(res.status, 200); assert.equal(res.body.to, 'b•••@apolo.test'); assert.equal(mails.length, n + 1);
  assert.equal(mails.at(-1).to, 'buyer@apolo.test'); // never the typed address
  const code = codeIn(mails.at(-1));
  assert.ok(!JSON.stringify(res.body).includes(code));
  assert.ok(!JSON.stringify(await getStore({ name: 'signing-codes', consistency: 'strong' }).get(id, { type: 'json' })).includes(`"${code}"`));
  res = await act(id, 'approve', { ...sign, code: wrong(code) }); assert.equal(res.status, 400);
  res = await act(id, 'approve', { ...sign, name: 'J', code }); assert.equal(res.status, 400);
  n = mails.length;
  res = await act(id, 'approve', { ...sign, code: `${code.slice(0, 3)} ${code.slice(3)}` });
  assert.equal(res.status, 200); assert.equal(res.body.approval.status, 'approved'); assert.ok(!JSON.stringify(res.body).includes('buyer@'));
  assert.ok(mails.slice(n).some(m => m.to === 'buyer@apolo.test' && /^Your signed quote/.test(m.subject)));
  res = await A('GET', `/api/approvals/${id}/certificate`, { id, token: 'tok-paid' });
  assert.equal(res.body.certificate.approval.code.email, 'buyer@apolo.test'); assert.equal(res.body.certificate.approval.code.source, 'document');
  assert.equal(await getStore({ name: 'signing-codes', consistency: 'strong' }).get(id), null);
  console.log('ok: only the code emailed to the client signs, the page never sees it, and the certificate records it');

  // Five wrong tries use a code up; an old or another document's code fails.
  id = (await send()).body.id; const other = (await send()).body.id;
  await act(id, 'code', {}); const first = codeIn(mails.at(-1));
  await act(other, 'code', {}); const others = codeIn(mails.at(-1));
  if (others !== first) assert.equal((await act(id, 'approve', { ...sign, code: others })).status, 400);
  const guesses = await Promise.all(Array.from({ length: 7 }, () => act(id, 'approve', { ...sign, code: wrong(first) }, '4.4.4.5')));
  assert.ok(guesses.every(g => g.status === 400));
  res = await act(id, 'approve', { ...sign, code: first }); assert.equal(res.status, 400); assert.match(res.body.error, /Too many wrong/);
  await act(id, 'code', {}); const second = codeIn(mails.at(-1));
  if (first !== second) assert.equal((await act(id, 'approve', { ...sign, code: first }, '4.4.4.6')).status, 400);
  const codes = getStore({ name: 'signing-codes', consistency: 'strong' });
  const saved = await codes.get(id, { type: 'json' });
  await codes.setJSON(id, { ...saved, expiresAt: Date.now() - 1 });
  res = await act(id, 'approve', { ...sign, code: second }, '4.4.4.6'); assert.equal(res.status, 400); assert.match(res.body.error, /expired/);
  const sends = []; for (let i = 0; i < 5; i += 1) sends.push((await act(id, 'code', {}, `4.4.5.${i}`)).status);
  assert.deepEqual(sends, [200, 200, 200, 429, 429]);
  assert.equal((await A('POST', `/api/approvals/${other}/code`, { id: other, token: 'tok-paid', body: {} })).status, 403);
  console.log('ok: codes run out after 5 wrong tries or 15 minutes, resends are limited, the sender cannot ask for one');

  // Sent before a client email was required: the client gives theirs.
  id = (await send()).body.id;
  await store.setJSON(id, { ...(await store.get(id, { type: 'json' })), clientEmail: '' });
  res = await A('GET', '/api/approvals/' + id, { id }); assert.equal(res.body.approval.codeEmail, null);
  assert.equal((await act(id, 'code', {}, '4.4.6.1')).status, 400);
  assert.equal((await act(id, 'code', { email: 'Paid@example.com' }, '4.4.6.1')).status, 400);
  assert.equal((await act(id, 'code', { email: 'Jane@Home.test' }, '4.4.6.1')).status, 200);
  assert.equal(mails.at(-1).to, 'jane@home.test');
  res = await act(id, 'approve', { ...sign, code: codeIn(mails.at(-1)) }, '4.4.6.1'); assert.equal(res.status, 200);
  res = await A('GET', `/api/approvals/${id}/certificate`, { id, token: 'tok-paid' });
  assert.equal(res.body.certificate.approval.code.source, 'signer'); assert.equal(res.body.certificate.approval.code.email, 'jane@home.test');
  // Mail down: say so, and leave no code behind.
  id = (await send()).body.id;
  const key = env.MAILER_KEY; env.MAILER_KEY = '';
  assert.equal((await act(id, 'code', {}, '4.4.6.2')).status, 502); env.MAILER_KEY = key;
  assert.equal(await codes.get(id), null);
  console.log('ok: older quotes without a client email can still be signed, and a failed email is reported');
}
await server.stop(); proxy.close();
