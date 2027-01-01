// The move from getscopeshield.app to quotes.buildoath.com.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.chdir(new URL('..', import.meta.url).pathname);
const toml = fs.readFileSync('netlify.toml', 'utf8');
const rules = toml.split('[[redirects]]').slice(1).map(block => ({
    from: /from = "([^"]+)"/.exec(block)[1],
    to: /to = "([^"]+)"/.exec(block)[1],
}));
const OLD = 'https://getscopeshield.app';
const moved = rules.filter(r => r.from.startsWith(OLD)).map(r => ({ ...r, path: r.from.slice(OLD.length) }));
const redirects = p => moved.some(r => (r.path.endsWith('/*') ? p.startsWith(r.path.slice(0, -1)) : p === r.path));

for (const p of ['/', '/help/', '/privacy', '/change-order-template/']) assert.ok(redirects(p), `${p} should move`);
for (const p of ['/approve/AbCdEfGhIjKlMnOpQrStUv', '/invoice/AbCdEfGhIjKlMnOpQrStUv', '/api/access', '/api/approvals', '/.netlify/functions/stripe-webhook', '/.netlify/identity/token', '/certificate', '/sw.js']) {
    assert.ok(!redirects(p), `${p} must keep answering on the old address`);
}
assert.ok(moved.every(r => r.to.startsWith('https://quotes.buildoath.com/')));
console.log('ok: old pages move; sent links, the API and Stripe notices stay on the old address');

// Customers should only meet the old name where we explain the change.
const ALLOWED = new Map([['public/index.html', 3], ['public/privacy.html', 2], ['public/terms.html', 2], ['public/certificate.html', 1]]);
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
for (const file of walk('public').filter(f => /\.(html|json|xml|txt)$/.test(f))) {
    const visible = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const count = (visible.match(/(?<![A-Za-z])ScopeShield(?![A-Za-z])/g) || []).length;
    assert.equal(count, ALLOWED.get(file) || 0, `${file} shows the old name ${count} times`);
    assert.ok(!visible.includes('getscopeshield.app'), `${file} still links to the old address`);
}
// Contractors are still recognised by the cookie set before the rename.
assert.ok(fs.readFileSync('netlify/functions/approvals.js', 'utf8').includes('scopeshield-sender:'));
console.log('ok: the old name only appears where the change is explained');

// "Scope creep" is for contractors. To a client it reads as blame.
for (const file of ['public/approve.html', 'public/invoice.html', 'public/certificate.html', 'netlify/lib/alerts.js', 'netlify/lib/reminders.js', 'netlify/lib/mailer.js', 'netlify/functions/approvals.js']) {
    assert.ok(!/scope creep/i.test(fs.readFileSync(file, 'utf8')), `${file} is seen by clients`);
}
const app = fs.readFileSync('public/index.html', 'utf8');
assert.ok(!/scope creep/i.test(/const EXTRAS_TERM = \{[\s\S]*?\};/.exec(app)[0]), 'the line on every quote is read by clients');
assert.ok(app.includes('Quotes that stop scope creep.'));
console.log('ok: scope creep is named for contractors and never on client pages, emails or quotes');
