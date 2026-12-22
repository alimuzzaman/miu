// bin/qa-replay: finished runs counted again with the proposed result
// (lib/nextresult.mjs). Each case is a run folder as Miu leaves it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nextResult, openChecks } from '../lib/nextresult.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EV = ['ev-001', 'ev-002'];
// claims: one string per claim, its combos' statuses joined by "+".
// issues: "blocker", "major-business", "major-ci", ...
function folder(runs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-replay-'));
  for (const [name, { claims = ['pass'], issues = [], old = 'ok', checks, edit = (r) => r }] of Object.entries(runs)) {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'context'));
    for (const id of EV) fs.writeFileSync(path.join(dir, 'evidence', `${id}.log`), 'x\n');
    fs.writeFileSync(path.join(dir, 'evidence/index.jsonl'), EV.map((id) => JSON.stringify({ id, kind: 'cmd', label: id, file: `${id}.log`, exit: 0 })).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(edit({
      repo: 'acme/shop', pr: 1, head_sha: 'x', environments: [{ id: 'c0', label: 'A' }, { id: 'c1', label: 'B' }],
      criteria: claims.map((s, k) => ({ id: k + 1, claim: `claim ${k + 1}`, visible: false, baseline: { status: 'same_before', evidence: EV },
        results: Object.fromEntries(s.split('+').map((status, j) => [`c${j}`, { status, evidence: EV, ...(status === 'untestable' ? { needs: 'server', note: 'needs a second web server here' } : {}) }])) })),
      issues: issues.map((x, k) => { const [severity, kind] = x.split('-'); return { severity, title: `finding ${k + 1}`, ...(kind ? { kind, rule: `rule ${k + 1}` } : {}), evidence: EV }; }),
    })));
    fs.writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify({ verdict: old }));
    if (checks) fs.writeFileSync(path.join(dir, 'context/fast-checks.md'), checks);
  }
  return root;
}
const replay = (root, ...flags) => execFileSync(process.execPath, [path.join(ROOT, 'bin/qa-replay'), root, ...flags], { encoding: 'utf8' });
const rows = (runs) => Object.fromEntries(JSON.parse(replay(folder(runs), '--json')).rows.map((r) => [r.run, r]));

test('the table: OK, OK with open problems, NOT OK', () => {
  const slow = '# Fast checks on the PR head\n\n- PHP tests: timed out after 1800s. No result.\n\n- build: passed\n';
  const r = rows({
    clean: { claims: ['pass', 'pass', 'skipped'], issues: ['minor'] },
    untested: { claims: ['pass', 'blocked', 'not_run', 'untestable', 'pass+blocked'] },
    major: { issues: ['major'] },
    failed: { claims: ['pass', 'fail'] },
    slow: { checks: slow },
    blocker: { issues: ['blocker', 'major'], claims: ['fail'], checks: slow },
    ci: { issues: ['major-ci'] },
    nothing: { claims: ['blocked'] },
    suite: { checks: '- PHP tests: FAILED (exit 1), passes on dev, so this PR introduced it\n\n- JavaScript tests: FAILED (exit 1), dev timed out after 1800s. No comparison.\n' },
    devToo: { checks: '- PHP tests: FAILED (exit 1), also fails on dev, so it is not from this PR\n' },
  });
  assert.deepEqual(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.headline])), {
    clean: 'OK.',
    untested: 'OK. 3 of 5 claims not tested (1 cannot be tested here). 1 claim tested only in part.',
    major: 'OK with open problems: 1 new major problem.',
    failed: 'OK with open problems: 1 failed claim.',
    slow: 'OK with open problems: PHP tests did not finish.',
    blocker: 'NOT OK: 1 new blocker, 1 new major problem, 1 failed claim, PHP tests did not finish.',
    ci: 'NOT OK: 1 new blocker.',
    nothing: 'NO RESULT. 1 of 1 claim not tested.',
    suite: 'OK with open problems: PHP tests failed (passes on dev), JavaScript tests failed (dev did not finish).',
    devToo: 'OK with open problems: PHP tests failed (dev fails too, not shown to be the same failure).',
  });
});

test('a waived finding, one already on dev and an unconfirmed one are not open problems', () => {
  const r = { criteria: [{ id: 1, results: { A: { status: 'fail' } }, waived_with: 'm0000' }, { id: 2, results: { A: { status: 'fail' } }, already_on_dev_with: 'm0001' }],
    issues: [{ severity: 'major', waive_id: 'm0000', waived: { same: true } }, { severity: 'major', already_on_dev: true }, { severity: 'blocker', unconfirmed: true }] };
  const n = nextResult(r);
  assert.equal(n.result, 'ok');
  assert.equal(n.headline, 'OK. 1 unconfirmed blocker to check by hand.');
});

test('the runs whose NOT OK was right stay NOT OK', () => {
  const list = JSON.parse(fs.readFileSync(new URL('./fixtures/must-stay-not-ok.json', import.meta.url), 'utf8'));
  const r = rows(Object.fromEntries(list.map((x) => [x.run, { old: 'not_ok', issues: x.issues, claims: Object.entries(x.claims).flatMap(([s, k]) => Array(k).fill(s)) }])));
  assert.equal(Object.keys(r).length, 10);
  for (const [run, x] of Object.entries(r)) assert.equal(x.result, 'not_ok', `${run}: ${x.headline}`);
});

test('a check is open when it gave no answer or failed, and without a record of its tests a failure on dev too does not clear it', () => {
  assert.deepEqual(openChecks([
    '# Fast checks on the PR head', '', '- A: timed out after 1800s. No result.', '', '- B: running', '- C: waiting',
    '- D: FAILED (exit 1), also fails on dev, so it is not from this PR', '', '```', 'The process "phpunit" exceeded the timeout of 300 seconds.', '```',
    '- E: FAILED (exit 1), dev timed out after 1800s. No comparison.', '- F: not run (diff does not touch it)', '- G: passed',
    '- H: FAILED (exit 2), also fails on dev, so it is not from this PR', '- I: FAILED (exit 2), passes on dev, so this PR introduced it',
    '- J: FAILED (exit 2), could not be compared with dev (the dev checkout failed)', '- K: FAILED (exit 2)'].join('\n')),
  ['A did not finish', 'B did not finish', 'C did not finish', 'D did not finish', 'E failed (dev did not finish)', 'H failed (dev fails too, not shown to be the same failure)', 'I failed (passes on dev)', 'J failed (not compared with dev)', 'K failed (not compared with dev)']);
  assert.deepEqual(openChecks(null), []);
});

test('--must-stay: the report names each run on the list, and fails when one is missing or no longer NOT OK', () => {
  const root = folder({ 'shop-12-model-0101000000-l2': { issues: ['blocker'] }, 'shop-13-model-0102000000': {} });
  const file = path.join(root, '..', `${path.basename(root)}.json`);
  const check = (...runs) => {
    fs.writeFileSync(file, JSON.stringify(runs.map((run) => ({ run }))));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/qa-replay'), root, '--must-stay', file], { encoding: 'utf8' });
    return [r.status, r.stdout.match(/Must stay NOT OK: .*/)?.[0]];
  };
  assert.deepEqual(check('12 0101000000'), [0, 'Must stay NOT OK: 1 of 1 do.']);
  assert.deepEqual(check('12 0101000000', '13 0102000000'), [1, 'Must stay NOT OK: 1 of 2 do.']);
  assert.deepEqual(check('99 0101000000'), [1, 'Must stay NOT OK: 0 of 1 do.']);
  fs.rmSync(file);
});

test('it writes nothing in the runs, and says which it could not read', () => {
  const root = folder({ good: {}, broken: {} });
  fs.writeFileSync(path.join(root, 'broken/results.json'), '{');
  const seen = () => fs.readdirSync(root, { recursive: true }).map((f) => `${f} ${fs.statSync(path.join(root, f)).mtimeMs}`).sort();
  const before = seen();
  const out = replay(root);
  assert.deepEqual(seen(), before);
  assert.match(out, /\| good \| OK \| OK \| OK\. \|/);
  assert.match(out, /Not replayed: broken\./);
});
