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

const { generateScope, AiError } = await import(new URL('netlify/lib/ai.js', ROOT));
const { track, dayCounts, today } = await import(new URL('netlify/lib/metrics.js', ROOT));
const { summarize, buildReport } = await import(new URL('netlify/functions/daily-report.js', ROOT));
const feedback = (await import(new URL('netlify/functions/feedback.js', ROOT))).default;

const good = { deliverables: ['Install 4 pot lights'], exclusions: ['Painting'], payment_milestones: ['50% upfront'], client_message: 'Hi Sam' };
const input = { mode: 'Change Order', notes: 'pot lights', client_name: 'Sam', price: '$850', timeline: '1 day', payment_split: '50/50', language: 'English', tone: 'Friendly' };
const calls = [];
const fake = handlers => async (url, init) => {
  const host = new URL(url).host; calls.push(host);
  return handlers[host](JSON.parse(init.body));
};
const anthropicOk = () => Response.json({ content: [{ type: 'text', text: JSON.stringify(good) }], stop_reason: 'end_turn' });
const makeOk = () => Response.json(good);

// 1. Without an Anthropic key, Make is used.
calls.length = 0;
let out = await generateScope(input, { fetchImpl: fake({ 'make.test': makeOk }) });
assert.equal(out.provider, 'make'); assert.deepEqual(calls, ['make.test']);
console.log('ok: no Anthropic key uses Make');

// 2. With a key, Anthropic is used, with the same prompt and structured output.
env.ANTHROPIC_API_KEY = 'sk-test';
let sent;
calls.length = 0;
out = await generateScope(input, { fetchImpl: fake({ 'api.anthropic.com': b => { sent = b; return anthropicOk(); } }) });
assert.equal(out.provider, 'anthropic'); assert.deepEqual(out.result.deliverables, good.deliverables);
assert.equal(sent.model, 'claude-sonnet-4-6'); assert.equal(sent.output_config.format.type, 'json_schema');
assert.match(sent.messages[0].content, /Notes: pot lights/); assert.match(sent.system, /reply APPROVED/);
console.log('ok: Anthropic path sends the Make prompt and schema');

// 3. Anthropic error falls back to Make.
calls.length = 0;
out = await generateScope(input, { fetchImpl: fake({ 'api.anthropic.com': () => Response.json({ error: { type: 'overloaded_error' } }, { status: 529 }), 'make.test': makeOk }) });
assert.equal(out.provider, 'make_fallback'); assert.deepEqual(calls, ['api.anthropic.com', 'make.test']);
console.log('ok: Anthropic error falls back to Make');

// 4. Anthropic timeout does not fall back (no time left).
calls.length = 0;
const timeout = async (url) => { calls.push(new URL(url).host); throw Object.assign(new Error('t'), { name: 'TimeoutError' }); };
await assert.rejects(generateScope(input, { fetchImpl: timeout }), AiError);
assert.deepEqual(calls, ['api.anthropic.com']);
console.log('ok: Anthropic timeout fails without trying Make');

// 5. Make's error route ({status:"error"}) is a failure, not an empty scope.
delete env.ANTHROPIC_API_KEY;
await assert.rejects(generateScope(input, { fetchImpl: fake({ 'make.test': () => Response.json({ status: 'error', message: 'The AI took too long' }) }) }), /took too long/);
await assert.rejects(generateScope(input, { fetchImpl: fake({ 'make.test': () => Response.json({ deliverables: [], exclusions: [], payment_milestones: [], client_message: '' }) }) }), /empty/);
console.log('ok: Make error and empty results are failures');

// 6. Counters add up under parallel writes.
await Promise.all(Array.from({ length: 8 }, () => track('generate_full')));
await track('visit:google'); await track('bad key!');
let counts = await dayCounts(today());
assert.equal(counts.generate_full, 8); assert.equal(counts['visit:google'], 1); assert.equal(Object.keys(counts).length, 2);
console.log('ok: counters are exact and reject bad names');

// 7. Browser events: only listed names count; unknown sources become "other".
const ev = body => feedback(new Request('http://x/api/event', { method: 'POST', body: JSON.stringify(body) }), { ip: '9.9.9.9' });
assert.equal((await ev({ name: 'visit', source: 'reddit' })).status, 204);
await ev({ name: 'visit', source: 'evil.com' });
await ev({ name: 'drop_table', source: 'google' });
await ev({ name: 'checkout_click' });
counts = await dayCounts(today());
assert.equal(counts['visit:reddit'], 1); assert.equal(counts['visit:other'], 1); assert.equal(counts.checkout_click, 1); assert.equal(counts.drop_table, undefined);
console.log('ok: event endpoint only counts allowed events');

// 8. Daily report sums sources and flags problems.
const s = summarize({ 'visit:google': 3, 'guide_visit:google': 2, 'visit:direct': 1, generate_failed: 2, 'ai:make_fallback': 1, 'ai:anthropic': 9 });
assert.match(s.topSources, /^google 5, direct 1$/);
assert.equal(s.rows.find(r => r[0] === 'Generation failures')[1], '2');
assert.equal(s.warnings.length, 2);
const report = await buildReport(new Date());
assert.match(report.subject, /daily report/); assert.match(report.html, /Paid scopes generated/); assert.match(report.html, /Free scopes used/);
console.log('ok: daily report summarizes counts');

await server.stop(); proxy.close();
process.exit(0);
