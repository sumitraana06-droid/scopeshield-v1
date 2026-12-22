// Run with: npm test
import assert from 'node:assert/strict';
import { BADGE_CODE, badgeSnapshot, fetchBadge } from '../netlify/lib/groundproof.js';
import { cleanProfile } from '../netlify/lib/profile.js';

const ok = (name) => console.log(`ok: ${name}`);
const CODE = 'gpb_' + 'a1'.repeat(12);

assert.ok(BADGE_CODE.test(CODE));
assert.ok(!BADGE_CODE.test('gpb_short'));
ok('badge code format');

assert.equal(cleanProfile({ profileGroundproofBadge: ` ${CODE.toUpperCase()} ` }).profileGroundproofBadge, CODE);
assert.equal(cleanProfile({ profileGroundproofBadge: 'javascript:alert(1)' }).profileGroundproofBadge, '');
ok('profile keeps only a valid badge code');

const answer = {
  legal_name: 'ACME CONSTRUCTION',
  profile_url: 'https://groundproof.ca/c/acme-construction-1234567890',
  badges: { claimed: true, checks: [
    { kind: 'wsib_clearance', expires_on: '2027-02-01' },
    { kind: 'insurance', expires_on: '2027-06-30' },
    { kind: 'unknown_kind' },
  ] },
};
const snap = badgeSnapshot(answer, new Date('2026-12-22T12:00:00Z'));
assert.equal(snap.name, 'ACME CONSTRUCTION');
assert.equal(snap.asOf, '2026-12-22');
assert.deepEqual(snap.checks.map(c => c.label), ['WSIB clearance', 'Liability insurance']);
assert.equal(snap.checks[0].expiresOn, '2027-02-01');
ok('snapshot keeps known checks with dates');

assert.equal(badgeSnapshot({ ...answer, badges: { claimed: false, checks: [] } }), null);
assert.equal(badgeSnapshot({ ...answer, profile_url: 'javascript:alert(1)' }), null);
assert.equal(badgeSnapshot(null), null);
ok('no badge for unclaimed profiles or unsafe links');

let called = 0;
const fakeFetch = async (url, init) => {
  called += 1;
  assert.ok(url.endsWith('/rest/v1/rpc/gp_profile_badge'));
  assert.equal(JSON.parse(init.body).p_token, CODE);
  return new Response(JSON.stringify(answer), { status: 200 });
};
assert.equal((await fetchBadge(CODE, { fetchImpl: fakeFetch })).name, 'ACME CONSTRUCTION');
assert.equal(await fetchBadge('', { fetchImpl: fakeFetch }), null);
assert.equal(called, 1);
ok('fetches only for a valid code');

assert.equal(await fetchBadge(CODE, { fetchImpl: async () => { throw new Error('down'); } }), null);
assert.equal(await fetchBadge(CODE, { fetchImpl: async () => new Response('null', { status: 200 }) }), null);
assert.equal(await fetchBadge(CODE, { fetchImpl: async () => new Response('x', { status: 500 }) }), null);
ok('Groundproof being down never blocks a document');
