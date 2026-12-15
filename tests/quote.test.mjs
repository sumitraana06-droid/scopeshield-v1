// Run with: npm test
// New Scope quotes: the AI's line items are cleaned, and an unpaid preview
// never carries the hidden items, rates or totals.
import assert from 'node:assert/strict';

const env = { ANTHROPIC_API_KEY: 'test-key' };
globalThis.Netlify = { env: { get: k => env[k] } };
const ROOT = new URL('../', import.meta.url);
const ai = await import(new URL('netlify/lib/ai.js', ROOT).href);
const { toPreview } = await import(new URL('netlify/functions/generate-scope.js', ROOT).href);

const items = ai.normalizeLineItems([
  { section: 'Demolition', description: '  Remove   old tub ', qty: 1, unit: 'lot', rate: 1200, often_missed: false },
  { section: 'Site', description: 'Disposal bin', qty: '1', unit: 'EACH', rate: '$450', often_missed: true },
  { section: 'Site', description: 'Contingency', qty: 5, unit: '%', rate: 99, often_missed: true },
  { section: 'X', description: '', qty: 1, unit: 'each', rate: 5 },
  { section: 'X', description: 'Negative', qty: -3, unit: 'furlongs', rate: -10 },
  'nonsense',
]);
assert.equal(items.length, 4);
assert.equal(items[0].description, 'Remove old tub');
assert.deepEqual([items[1].unit, items[1].rate, items[1].qty], ['each', 450, 1]);
assert.equal(items[2].rate, 0, 'a % line carries no rate');
assert.deepEqual([items[3].unit, items[3].qty, items[3].rate], ['each', 1, 0]);
console.log('ok: line items are cleaned, bad ones dropped');

assert.equal(ai.normalizeLineItems(Array.from({ length: 60 }, (_, i) => ({ description: `Item ${i}`, qty: 1, unit: 'each', rate: 1 }))).length, ai.MAX_LINE_ITEMS);
console.log('ok: line items are capped');

const normalized = ai.normalize({ line_items: items, exclusions: ['a', 'b'], payment_milestones: ['Deposit'], client_message: 'Hi' });
assert.deepEqual(normalized.deliverables, items.map(i => i.description));
assert.ok(ai.isUsable(normalized));
assert.equal(ai.normalize({ deliverables: ['x'], exclusions: [], payment_milestones: [], client_message: 'm' }).line_items, undefined);
console.log('ok: a quote still has a deliverables list; old results are unchanged');

// Which prompt and schema go to Anthropic for each mode.
let sent;
const fakeFetch = async (_url, init) => {
  sent = JSON.parse(init.body);
  const out = sent.output_config.format.schema.properties.line_items
    ? { line_items: [{ section: 'Plumbing', description: 'Swap faucet', qty: 1, unit: 'each', rate: 320, often_missed: false }], exclusions: ['x', 'y'], payment_milestones: ['Deposit', 'Final'], client_message: 'Hello' }
    : { deliverables: ['Swap faucet'], exclusions: ['x', 'y'], payment_milestones: ['50%'], client_message: 'Hello' };
  return Response.json({ content: [{ type: 'text', text: JSON.stringify(out) }] });
};
const quote = await ai.generateWithAnthropic({ mode: 'New Scope', notes: 'swap faucet' }, { fetchImpl: fakeFetch });
assert.ok(sent.output_config.format.schema.properties.line_items, 'New Scope asks for line items');
assert.match(sent.system, /line items/);
assert.equal(quote.line_items[0].rate, 320);
const change = await ai.generateWithAnthropic({ mode: 'Change Order', notes: 'swap faucet' }, { fetchImpl: fakeFetch });
assert.equal(sent.output_config.format.schema.properties.line_items, undefined, 'change orders keep the old format');
assert.equal(change.line_items, undefined);
console.log('ok: New Scope uses the quote prompt, change orders do not');

const full = ai.normalize({
  line_items: Array.from({ length: 10 }, (_, i) => ({ section: 'S', description: `Secret item ${i}`, qty: 2, unit: 'each', rate: 100 + i, often_missed: i >= 8 })),
  exclusions: ['e1', 'e2', 'e3'], payment_milestones: ['m1', 'm2'], client_message: 'secret message',
});
const preview = toPreview(full);
assert.equal(preview.line_items.length, 3);
assert.equal(preview.hidden.line_items, 7);
assert.equal(preview.hidden.often_missed, 2);
assert.equal(preview.client_message, '');
const json = JSON.stringify(preview);
for (let i = 3; i < 10; i++) assert.ok(!json.includes(`Secret item ${i}`), `item ${i} must not be in the preview`);
assert.ok(!json.includes('secret message'));
assert.ok(!json.includes('109'), 'hidden rates are not sent');
console.log('ok: a quote preview holds only the first 3 items and counts');
