// The "Extra work your clients signed for" total on the Jobs screen.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const app = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const src = /function signedExtras\(jobs\) \{[\s\S]*?\n        \}/.exec(app)[0];
const fmt = (c, s) => s + (c / 100).toFixed(2);
const signedExtras = new Function('fmtCents', `${src}; return signedExtras;`)(fmt);
const co = (subtotalCents, status = 'approved') => ({ status, subtotalCents, amountCents: subtotalCents });
const r = signedExtras([
    { symbol: '$', changeOrders: [{ ...co(85000), amountCents: 96050 }, co(40000, 'pending'), co(-20000), co(null)] },
    { symbol: '$', changeOrders: [co(15000)] },
    { symbol: '$', changeOrders: [] },
]);
assert.deepEqual(r, { count: 2, jobCount: 2, total: '$1000.00' });
assert.equal(signedExtras(null).count, 0);
assert.equal(signedExtras([{ symbol: '$', changeOrders: [co(100)] }, { symbol: '€', changeOrders: [co(200)] }]).total, '$1.00 + €2.00');
console.log('ok: the extras total counts only signed change orders that add money, before tax');
