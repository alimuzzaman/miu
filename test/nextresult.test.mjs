// The new result beside the old one in a run (lib/nextresult.mjs besideOld);
// test/crash.test.mjs has a real qa-run with both, test/replay.test.mjs the counting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { besideOld, besideLine, publishesNew, asVerdict, within } from '../lib/nextresult.mjs';
import { computeVerdict, renderComment, renderFull } from '../lib/report.mjs';

const results = (issues = [], claims = ['pass']) => ({ repo: 'acme/shop', pr: 1, head_sha: 'abcdef1', environments: [], builds: [], not_covered: [], infra_problems: [], observations: [], business: [], issues,
  criteria: claims.map((status, k) => ({ id: k + 1, claim: `claim ${k + 1}`, results: { A: { status, evidence: ['ev-001', 'ev-002'] } } })) });
const major = { severity: 'major', title: 'The cart is empty', evidence: ['ev-001', 'ev-002'] };

test('one line per pull request of a pair, and the suites count for both, by their repo', () => {
  const suites = { fast: '- PHP tests: FAILED (exit 1), passes on dev, so this PR introduced it', from: 'shop' };
  const b = besideOld([
    { key: 'acme/shop#1', results: results(), verdict: 'ok', ...suites },
    { key: 'acme/shop-pro#2', results: results([major]), verdict: 'ok', ...suites },
  ]);
  assert.deepEqual(b.map(besideLine), [
    'result of acme/shop#1: old OK, new OK with open problems; OK with open problems: shop PHP tests failed (passes on dev).',
    'result of acme/shop-pro#2: old OK, new OK with open problems; OK with open problems: 1 new major problem, shop PHP tests failed (passes on dev).',
  ]);
});

test('results it cannot count give a reason, never an error, and nothing it is given changes', () => {
  const good = { key: 'a#1', results: results([major]), verdict: 'ok', fast: '' }, was = structuredClone(good);
  const [bad, next] = besideOld([{ key: 'b#2', results: { criteria: null, issues: [] }, verdict: 'not_ok' }, good]);
  assert.equal(bad.new, null);
  assert.match(besideLine(bad), /^result of b#2: old NOT OK, new not counted \(.+\)$/);
  assert.equal(next.new, 'open_problems');
  assert.deepEqual(good, was);
});

test('a count that would take for ever ends', () => {
  assert.throws(() => within(100, () => /^(a+)+$/.test(`${'a'.repeat(60)}b`)), /timed out/);
  assert.equal(within(100, () => 7), 7);
});

test('the new result is published only on the exact word in the environment', () => {
  assert.equal(publishesNew({}), false);
  assert.equal(publishesNew({ MIU_PUBLISH_RESULT: 'old' }), false);
  assert.equal(publishesNew({ MIU_PUBLISH_RESULT: '1' }), false);
  assert.equal(publishesNew({ MIU_PUBLISH_RESULT: 'new' }), true);
});

test('a published new result: yellow heading and headline; without it the words stay today\'s', () => {
  const r = results([major]), v = computeVerdict(r), [next] = besideOld([{ results: r, verdict: v }]);
  assert.equal(asVerdict(next.new), 'ok');
  const comment = (o) => renderComment(r, v, { problems: [], ...o }), full = (o) => renderFull(r, v, { problems: [], ledger: new Map(), runDir: '/nowhere', ...o });
  assert.match(comment({ next }), /^## 🟡 FOUND OK WITH OPEN PROBLEMS\n\nOK with open problems: 1 new major problem\.\n/);
  assert.match(full({ next }), /## Verdict: OK with open problems: 1 new major problem\./);
  assert.match(comment(), /^## ✅ FOUND OK\n\nNo release blockers found\. Passed with 1 major finding, listed below\.\n/);
  assert.match(full(), /## Verdict: PASS, no blockers\n/);
  // What an agent writes in results.json is no setting.
  assert.equal(comment(), renderComment({ ...r, next, published: 'new' }, v, { problems: [] }));
});
