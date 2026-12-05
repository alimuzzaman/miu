import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeVerdict, forMember, loadLedger, pairBlockers, renderComment, validate } from '../lib/report.mjs';
import { failuresOf } from '../lib/publish.mjs';
import { memberMatcher, writeRunWaivers } from '../lib/waivers.mjs';

// Redacted replay of #1109, xspeed-1109-gpt-6.2-sol-1205045442-nolabel-l2.
// Site IDs are stand-ins. Only the request and response fields used for proof
// are kept. The second PR probe used different source expiry values.
const DEV = 'https://qa-dev-2.rex:8543';
const PR = 'https://qa-pr-2.rex:8543';
const SHA = '24f5956d8e8e8ffe2060da6c5efcd9b6d95e182b';
const route = '/xspeed/v1/migration/apply';
const legacy = '/wp-json/xspeed/v1/migration-pro/profile/import/apply';
const sources = ['wp-rocket', 'w3-total-cache', 'litespeed-cache'];
const tierObserved = '"pro_active":false,"status":200,"outcome":"complete"';
const arrayObserved = '"status":200,"applied":["cdn_url"],"error":""';
const members = [
  { repo: 'WPDevelopers/xspeed', pr: 1109, key: 'wpdevelopers/xspeed#1109', label: 'Free' },
  { repo: 'WPDevelopers/xspeed-pro', pr: 443, key: 'wpdevelopers/xspeed-pro#443', label: 'Pro' },
];
const cases = [['WP Rocket', 2, 'm9c3b'], ['LiteSpeed Cache', 3, 'm32ac'], ['W3 Total Cache', 4, 'm6f24']];

function replay(t, change = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-rex-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const evidence = path.join(dir, 'evidence');
  fs.mkdirSync(evidence);
  const ledgerPath = path.join(evidence, 'index.jsonl');
  const record = (id, row, header, body) => {
    const file = `${id}.log`;
    fs.writeFileSync(path.join(evidence, file), `${header}\n${body}\n`);
    fs.appendFileSync(ledgerPath, `${JSON.stringify({ id, file, exit: 0, ...row })}\n`);
  };
  const mcp = (id, side, args, rows, extra = {}, stderr = '') => record(id, { kind: 'mcp', tool: 'site_wp_run', label: 'Rex WordPress capture', ...extra },
    '$ rexenv site_wp_run ' + JSON.stringify({ site_id: `fixture-${side}`, args }),
    JSON.stringify({ succeeded: true, exitCode: 0, truncated: false, stdout: rows.map((r) => JSON.stringify(r)).join('\n') + '\n', stderr }));
  const imports = (values, changed) => sources.map((source, i) => ({
    source, pro_active: false, status: (changed === 'all' || changed && i === 0) ? 500 : 200, outcome: (changed === 'all' || changed && i === 0) ? 'failed' : 'complete',
    stored_expiry: values[i], applied: { cache: ['expiry'] },
  }));
  const expiryKeys = ['purge_cron_interval', 'pgcache.lifetime', 'cache-ttl_pub'];
  const args = (url, values, attempt = 21) => ['eval', [
    '$sources = [', ...sources.map((source, i) => `  '${source}' => ['settings', ['${expiryKeys[i]}' => ${values[i] ?? 1}, 'attempt' => ${attempt}]],`), '];',
    `new WP_REST_Request('POST', '${url}');`,
  ].join('\n')];
  const first = [1, 21, 43], second = [1, 22, 44];
  mcp('ev-435', 'dev', ['plugin', 'deactivate', 'xspeed-pro'], []);
  mcp('ev-437', 'dev', args(route, first), imports(first));
  mcp('ev-438', 'pr', args(route, first), imports(first));
  const repeat = imports(second, change.wholeWorse ? 'all' : change.worse);
  if (change.worseValue) Object.assign(repeat[0], { pro_active: true, stored_expiry: 99 });
  if (change.unexplainedExpiry) repeat[1].stored_expiry = 99;
  mcp('ev-452', change.sameSite ? 'dev' : 'pr', args(change.newPath ? '/xspeed/v1/migration/config' : route, change.unrelatedExpiryInput ? first : second, change.unrelatedExpiryInput ? 22 : 21),
    repeat, change.carried ? { carried_from: { round: 1 } } : {});
  if (change.extraNewPath) mcp('ev-460', 'pr', args('/xspeed/v1/migration/config', second), imports(second, 'all'));
  record('ev-467', { kind: 'cmd', cmd: 'read pinned feature table' }, '$ read pinned feature table', 'Pinned dev marks the imports Pro.');
  const oldArgs = args('/xspeed/v1/migration-pro/profile/import/apply', []);
  const legacyResult = (pr) => [
    { route: pr ? '/migration/config' : '/migration-pro/profile', preview_status: 200 },
    { invalid_array_response: [200, { results: { cdn: { applied: ['cdn_url'], error: '', ...(pr ? { skipped: [] } : {}) } } }],
      stored_host: 'array' },
  ];
  const warning = 'PHP Warning: Array to string conversion in /path/settings.php on line 10\n';
  mcp('ev-325', 'dev', oldArgs, legacyResult(false), {}, warning);
  for (const id of ['ev-324', 'ev-392']) {
    if (change.unrelatedLegacy) {
      record(id, { kind: 'cmd', cmd: `curl ${PR}/health` }, `$ curl ${PR}/health`, '{"ok":true}');
    } else mcp(id, 'pr', oldArgs, legacyResult(true), {}, warning.repeat(3));
  }
  for (const [id, origin] of [['ev-404', PR], ['ev-417', DEV], ...(change.legacyPath ? [['ev-470', PR]] : [])]) {
    const cmd = `node ./legacy-http.mjs ${origin}`;
    const url = origin + (change.legacyPath && origin === PR ? '/wp-json/xspeed/v1/migration/config/import/apply' : legacy);
    record(id, { kind: 'cmd', cmd }, `$ ${cmd}`, JSON.stringify({ url, status: 200, applied: ['cdn_url'], error: '' }));
  }
  if (change.httpMethod) {
    for (const [id, url, method] of [['ev-468', PR, 'POST'], ['ev-469', DEV, 'GET']]) {
      const args = `-X ${method} ${url}${route}`;
      record(id, { kind: 'http', args, status: '200' }, '$ curl ' + args, JSON.stringify(imports(first)[0]));
    }
  }
  const known = change.staleBase ? 'c'.repeat(40) : SHA;
  writeRunWaivers(dir, {
    members, waivers: change.waived ? [{ id: 'm9c3b', key: members[0].key, severity: 'blocker', by: 'owner' }] : [], testedBases: { 'free-dev': { repo: 'WPDevelopers/xspeed', sha: known,
      devUrls: [DEV], prUrls: [PR], devSiteId: 'fixture-dev', prSiteId: 'fixture-pr' } },
  });
  const results = {
    repo: 'WPDevelopers/xspeed', pr: 1109, head_sha: '75496a09750056c7bdfbc9c01026788bce66337d',
    criteria: [{ id: 1, claim: 'Probe ran', visible: false, baseline: { status: 'same_before', evidence: ['ev-437'] },
      results: { A: { status: 'pass', evidence: ['ev-438'] } } }],
    environments: [{ id: 'A', label: 'Free alone' }],
    issues: [...cases.map(([name, n]) => ({
      title: `Free imports ${name} settings despite the Pro tier entry.`,
      kind: 'business', rule: `| ${n} | Import from ${name} | 💎 | Pro. |`, severity: 'blocker', pr: 'WPDevelopers/xspeed#1109',
      evidence: ['ev-438', 'ev-452', 'ev-467', ...(change.extraNewPath ? ['ev-460'] : []), ...(change.httpMethod ? ['ev-468'] : [])], baseline: { status: 'same_failure', build: 'free-dev', sha: SHA,
        observed: change.observed ?? tierObserved, evidence: ['ev-435', 'ev-437', ...(change.httpMethod ? ['ev-469'] : [])], note: 'The same Free import completes on dev.' },
    })), {
      title: 'The legacy import accepts an array as the CDN address.',
      claim_broken: 'Invalid settings are skipped with a reason.', severity: 'major',
      evidence: ['ev-404', ...(change.legacyPath ? ['ev-470'] : []), ...(change.legacyMixed || change.unrelatedLegacy ? ['ev-324', 'ev-392'] : [])], baseline: { status: 'same_failure', build: 'free-dev', sha: SHA,
        observed: arrayObserved, evidence: ['ev-417', ...(change.legacyMixed ? ['ev-325'] : [])], note: 'The same legacy route applies the malformed address on dev.' },
    }, ...(change.separateNewLegacy ? [{
      title: 'The PR-only import accepts an array as the CDN address.', severity: 'major', pr: 'WPDevelopers/xspeed#1109',
      evidence: ['ev-324', 'ev-392'],
    }] : [])],
  };
  return validate(results, loadLedger(dir), dir);
}

test('Free #1109 replay lists the Rex imports and legacy CDN case under Already on dev', (t) => {
  const { results, problems } = replay(t);
  assert.deepEqual(problems, []);
  assert.deepEqual(results.issues.map((i) => i.waive_id), [...cases.map(([, , id]) => id), 'm65be']);
  assert.deepEqual(results.issues.map((i) => i.baseline.matched),
    [['ev-438', 'ev-452'], ['ev-438', 'ev-452'], ['ev-438', 'ev-452'], ['ev-404']]);
  const verdict = computeVerdict(results);
  assert.equal(verdict, 'ok');
  assert.deepEqual(failuresOf({ verdict, results }), []);
  const forPro = forMember(results, members[1].key, memberMatcher(members));
  assert.deepEqual(pairBlockers(results, forPro, () => 'Free #1109'), []);
  const comment = renderComment(results, verdict, { problems });
  assert.match(comment, /Already on dev[\s\S]*WP Rocket[\s\S]*LiteSpeed[\s\S]*W3 Total Cache[\s\S]*legacy import/);
});

test('the replay still blocks a new path, worse response, wrong side, stale capture or different base', async (t) => {
  for (const key of ['newPath', 'worse', 'wholeWorse', 'sameSite', 'carried', 'staleBase', 'extraNewPath', 'worseValue', 'unexplainedExpiry', 'unrelatedExpiryInput', 'httpMethod']) {
    await t.test(key, (t) => {
      const { results } = replay(t, { [key]: true });
      assert.equal(computeVerdict(results), 'not_ok');
      assert.ok(results.issues.slice(0, 3).every((i) => !i.already_on_dev));
    });
  }
  const { results } = replay(t, { legacyPath: true });
  assert.equal(results.issues.at(-1).already_on_dev, undefined);
  assert.equal(failuresOf({ verdict: computeVerdict(results), results }).length, 1);
  for (const variant of [{ unrelatedLegacy: true }, { legacyMixed: true }]) {
    const mixed = replay(t, variant);
    assert.equal(mixed.results.issues.at(-1).already_on_dev, undefined);
    assert.equal(failuresOf({ verdict: computeVerdict(mixed.results), results: mixed.results }).length, 1);
  }
  const scoped = replay(t, { separateNewLegacy: true });
  assert.equal(scoped.results.issues.at(-2).already_on_dev, true);
  assert.equal(scoped.results.issues.at(-1).already_on_dev, undefined);
  assert.equal(failuresOf({ verdict: computeVerdict(scoped.results), results: scoped.results }).length, 1);
});

test('a proven baseline can also record an active waiver', (t) => {
  const { results, problems } = replay(t, { waived: true });
  const finding = results.issues[0];
  assert.ok(finding.already_on_dev);
  assert.equal(finding.waived.by, 'owner');
  const comment = renderComment(results, computeVerdict(results), { problems });
  assert.match(comment, /Already on dev[\s\S]*WP Rocket/);
  assert.match(comment, /Waived, tested and not counted:[\s\S]*m9c3b/);
});

test('Rex baseline proof can quote fields from the captured result without quoting a JSON string', (t) => {
  const observed = { pro_active: false, status: 200, outcome: 'complete' };
  const { results } = replay(t, { observed });
  assert.ok(results.issues.slice(0, 3).every((i) => i.already_on_dev));
  for (const variant of [{ observed, worse: true }, { observed: { ...observed, outcome: 'different' } },
    { observed: { pro_active: 'false' } }, { observed: {} }]) {
    const { results: rejected } = replay(t, variant);
    assert.ok(rejected.issues.slice(0, 3).every((i) => !i.already_on_dev));
  }
});
