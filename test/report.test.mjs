import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validate, computeVerdict, renderComment, loadLedger } from '../lib/report.mjs';

function runDir(evidenceIds = ['ev-001', 'ev-002']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'));
  fs.mkdirSync(path.join(dir, 'evidence'));
  const rows = evidenceIds.map((id) => {
    fs.writeFileSync(path.join(dir, 'evidence', `${id}.log`), 'output');
    return JSON.stringify({ id, kind: 'cmd', label: 'x', file: `${id}.log`, exit: 0 });
  });
  fs.writeFileSync(path.join(dir, 'evidence', 'index.jsonl'), rows.join('\n') + '\n');
  return dir;
}

// Every criterion is reproduced on dev unless a test says otherwise.
const base = (criteria, issues = [], extra = {}) => ({
  repo: 'acme/shop', pr: 1, head_sha: 'abcdef1234', environments: [{ id: 'A', label: 'Docker A' }],
  criteria: criteria.map((c) => ('baseline' in c ? c : { baseline: { status: 'reproduced', evidence: ['ev-001'] }, ...c })), issues, ...extra,
});

function withShot(dir, id) {
  fs.writeFileSync(path.join(dir, 'evidence', `${id}.png`), 'png');
  fs.appendFileSync(path.join(dir, 'evidence', 'index.jsonl'), JSON.stringify({ id, kind: 'shot', label: id, file: `${id}.png` }) + '\n');
  return dir;
}

function judge(results, dir = runDir()) {
  const v = validate(results, loadLedger(dir), dir);
  return { ...v, verdict: computeVerdict(v.results) };
}

test('a pass with no evidence is downgraded and cannot make the run OK', () => {
  const { results, problems, verdict } = judge(base([{ id: 1, claim: 'x', results: { A: { status: 'pass' } } }]));
  assert.equal(results.criteria[0].results.A.status, 'unverified');
  assert.ok(problems.some((p) => p.includes('no captured evidence')));
  // Nothing proven either way and nothing found: no usable evidence.
  assert.equal(verdict, 'no_result');
});

test('evidence ids that were never captured do not count', () => {
  const { results } = judge(base([{ id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-999'] } } }]));
  assert.equal(results.criteria[0].results.A.status, 'unverified');
});

test('all criteria passing with evidence is OK', () => {
  assert.equal(judge(base([{ id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } }])).verdict, 'ok');
});

test('minor issues alone keep the verdict OK', () => {
  const r = base([{ id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } }],
    [{ severity: 'minor', title: 'copy', evidence: ['ev-001'] }]);
  assert.equal(judge(r).verdict, 'ok');
});

test('a failed criterion alone does not fail the PR; the comment counts it', () => {
  const r = base([
    { id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } },
    { id: 2, claim: 'y', results: { A: { status: 'fail', evidence: ['ev-001', 'ev-002'] } } },
  ]);
  const { results, verdict, problems } = judge(r);
  assert.equal(verdict, 'ok');
  assert.match(renderComment(results, verdict, { problems }), /^## ✅ FOUND OK\n\nNo release blockers found\. Passed with 1 failed criterion, listed below\./);
});

test('a confirmed blocker is NOT OK', () => {
  const r = base([{ id: 1, claim: 'x', results: { A: { status: 'fail', evidence: ['ev-001', 'ev-002'] } } }],
    [{ severity: 'blocker', title: 'data loss', evidence: ['ev-001', 'ev-002'] }]);
  assert.equal(judge(r).verdict, 'not_ok');
});

test('a blocker with no evidence is shown as unconfirmed and does not block', () => {
  const r = base([{ id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } }],
    [{ severity: 'blocker', title: 'guess' }]);
  const { results, verdict } = judge(r);
  assert.equal(results.issues[0].unconfirmed, true);
  assert.equal(verdict, 'ok');
});

test('claims the run could not settle are counted, they do not fail the PR', () => {
  const r = base([
    { id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } },
    { id: 2, claim: 'y', results: { A: { status: 'blocked' } } },
    { id: 3, claim: 'z', results: { A: { status: 'blocked' } } },
  ], [], { infra_problems: [{ what: 'MariaDB never became healthy', blocking: true }] });
  const { results, verdict, problems } = judge(r);
  assert.equal(verdict, 'ok');
  assert.match(renderComment(results, verdict, { problems }), /Passed with 2 unverified criteria/);
});

test('the comment uses the team headings and labels the run as automated', () => {
  const { results, problems, verdict } = judge(base([{ id: 1, claim: 'Saving works', results: { A: { status: 'pass', evidence: ['ev-001'] } } }]));
  const md = renderComment(results, verdict, { problems, reportUrl: 'https://example.test/r' });
  assert.match(md, /^## ✅ FOUND OK/);
  assert.match(md, /- \[x\] Saving works/);
  assert.match(md, /Full report: https:\/\/example.test\/r/);
  assert.match(md, /Not yet confirmed by a person/);
});

test('a claimed reproduction on dev without evidence is downgraded', () => {
  const r = base([{ id: 1, claim: 'x', baseline: { status: 'reproduced', evidence: ['ev-999'] }, results: { A: { status: 'pass', evidence: ['ev-001'] } } }]);
  const { results, problems } = judge(r);
  assert.equal(results.criteria[0].baseline.status, 'unverified');
  assert.ok(problems.some((p) => p.includes('baseline')));
});

test('a reproduction with real evidence is kept', () => {
  const r = base([{ id: 1, claim: 'x', baseline: { status: 'reproduced', evidence: ['ev-001'] }, results: { A: { status: 'pass', evidence: ['ev-001'] } } }]);
  assert.equal(judge(r).results.criteria[0].baseline.status, 'reproduced');
});

test('a visible claim without an after screenshot passes on its other evidence, with a note', () => {
  const dir = withShot(runDir(['ev-001']), 'ev-003');
  const r = base([{ id: 1, claim: 'The panel shows the new setting', visible: true, baseline: { status: 'absent_before', evidence: ['ev-003'] }, results: { A: { status: 'pass', evidence: ['ev-001'] } } }]);
  const { results, problems, verdict } = judge(r, dir);
  assert.equal(results.criteria[0].results.A.status, 'pass');
  assert.ok(problems.some((p) => p.includes('no after screenshot')));
  assert.equal(verdict, 'ok');
});

test('a visible claim with before and after screenshots passes', () => {
  const dir = withShot(withShot(runDir(['ev-001']), 'ev-002'), 'ev-003');
  const r = base([{ id: 1, claim: 'x', visible: true, baseline: { status: 'absent_before', evidence: ['ev-003'] }, results: { A: { status: 'pass', evidence: ['ev-002'] } } }]);
  assert.equal(judge(r, dir).verdict, 'ok');
});

test('a claim that was not reproduced on dev cannot pass', () => {
  const r = base([{ id: 1, claim: 'x', baseline: undefined, results: { A: { status: 'pass', evidence: ['ev-001'] } } }]);
  delete r.criteria[0].baseline;
  const { results, problems, verdict } = judge(r);
  assert.equal(results.criteria[0].results.A.status, 'unverified');
  assert.ok(problems.some((p) => p.includes('not reproduced on dev')));
  // Its only claim is not proven, and nothing was found: no result.
  assert.equal(verdict, 'no_result');
});

test('"not applicable" is no longer a baseline', () => {
  const r = base([{ id: 1, claim: 'x', baseline: { status: 'not_applicable' }, results: { A: { status: 'pass', evidence: ['ev-001'] } } }]);
  assert.equal(judge(r).results.criteria[0].results.A.status, 'unverified');
});

test('a regression check shown the same on dev passes', () => {
  const r = base([{ id: 1, claim: 'No new warnings', baseline: { status: 'same_before', evidence: ['ev-001'] }, results: { A: { status: 'pass', evidence: ['ev-001'] } } }]);
  assert.equal(judge(r).verdict, 'ok');
});

test('a visible claim whose before is proven without a screenshot still passes, with a note', () => {
  const dir = withShot(runDir(['ev-001']), 'ev-002');
  const r = base([{ id: 1, claim: 'x', visible: true, baseline: { status: 'absent_before', evidence: ['ev-001'] }, results: { A: { status: 'pass', evidence: ['ev-002'] } } }]);
  const { results, problems, verdict } = judge(r, dir);
  assert.equal(results.criteria[0].baseline.status, 'absent_before');
  assert.equal(results.criteria[0].results.A.status, 'pass');
  assert.ok(problems.some((p) => p.includes('no before screenshot')));
  assert.equal(verdict, 'ok');
});

// Hub #497: every claim held, one minor rounding issue, visible claims proven by
// API output rather than pictures. That is Found OK, not partially OK.
test('every claim proven with only a minor issue is OK, screenshots or not', () => {
  const dir = runDir(['ev-001', 'ev-002']);
  const r = base([1, 2, 3].map((id) => ({ id, claim: 'tile ' + id, visible: true, baseline: { status: 'absent_before', evidence: ['ev-001'] }, results: { A: { status: 'pass', evidence: ['ev-002'] } } })),
    [{ severity: 'minor', title: 'rounds before choosing the colour', evidence: ['ev-002'] }]);
  assert.equal(judge(r, dir).verdict, 'ok');
});

test('a major issue is listed with the pass, it does not fail the PR', () => {
  const r = base([{ id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } }],
    [{ severity: 'major', title: 'breaks for guests', evidence: ['ev-001', 'ev-002'] }]);
  const { results, verdict, problems } = judge(r);
  assert.equal(verdict, 'ok');
  const md = renderComment(results, verdict, { problems });
  assert.match(md, /Passed with 1 major finding, listed below/);
  assert.match(md, /\*\*breaks for guests\*\*/);
});

test('a failure seen once is not reported as a failure', () => {
  const r = base([{ id: 1, claim: 'x', results: { A: { status: 'fail', evidence: ['ev-001'] } } }],
    [{ severity: 'major', title: 'broken once', evidence: ['ev-001'] }]);
  const { results, problems } = judge(r);
  assert.equal(results.criteria[0].results.A.status, 'unverified');
  assert.equal(results.issues[0].unconfirmed, true);
  assert.ok(problems.some((p) => p.includes('not confirmed by a second run')));
});

test('a carried result says which round it came from', () => {
  const { results, problems, verdict } = judge(base([{ id: 1, claim: 'Saving works', carried_from: { round: 1, sha: '9a54376abc' }, results: { A: { status: 'pass', evidence: ['ev-001'] } } }], [], { retest: { round: 1, sha: '9a54376abc', summary: '2 files changed; claims 2 and 3 re-tested.' } }));
  const md = renderComment(results, verdict, { problems });
  assert.match(md, /Saving works _\(unchanged since round 1 at `9a54376`\)_/);
  assert.match(md, /Re-test of round 1/);
});

test('a bug already fixed on dev, with proof, is ALREADY FIXED', () => {
  const r = base([{ id: 1, claim: 'Purge no longer fails', baseline: { status: 'not_reproduced', evidence: ['ev-001'] }, results: { A: { status: 'pass', evidence: ['ev-002'] } } }], [], { already_fixed: { by: '#812 (abc1234)', evidence: ['ev-002'] } });
  const { results, problems, verdict } = judge(r);
  assert.equal(verdict, 'already_fixed');
  assert.match(renderComment(results, verdict, { problems }), /^## ♻️ ALREADY FIXED ON DEV[\s\S]*#812 \(abc1234\) already fixed it/);
});

test('"already fixed" without proof is ignored', () => {
  const r = base([{ id: 1, claim: 'x', baseline: { status: 'not_reproduced', evidence: ['ev-001'] }, results: { A: { status: 'pass', evidence: ['ev-002'] } } }], [], { already_fixed: { by: '#812' } });
  const { verdict, problems } = judge(r);
  assert.equal(verdict, 'ok');
  assert.ok(problems.some((p) => p.includes('already fixed')));
});

test('a run with no claims has no result, which is not a verdict', () => {
  assert.equal(judge(base([])).verdict, 'no_result');
});

test('a business conflict makes the run not OK even when every claim passes', () => {
  const r = base([{ id: 1, claim: 'x', results: { A: { status: 'pass', evidence: ['ev-001'] } } }], [{ kind: 'business', severity: 'blocker', title: 'Free names Pro', evidence: ['ev-001', 'ev-001'], from_source_analysis: true }]);
  assert.equal(judge(r).verdict, 'not_ok');
});

test('a claim the QA machine cannot test is listed as not tested and does not hold the verdict back', () => {
  const r = judge(base([
    { id: 1, claim: 'Saves', baseline: { status: 'reproduced', evidence: ['ev-001'] }, visible: false, results: { A: { status: 'pass', evidence: ['ev-002'] } } },
    { id: 2, claim: 'Served immutable', visible: false, results: { A: { status: 'untestable', needs: 'server', note: 'needs the nginx rule installed and nginx reloaded' } } },
    { id: 3, claim: 'Other', baseline: { status: 'reproduced', evidence: ['ev-001'] }, visible: false, results: { A: { status: 'pass', evidence: ['ev-002'] } } },
    { id: 4, claim: 'More', baseline: { status: 'reproduced', evidence: ['ev-001'] }, visible: false, results: { A: { status: 'pass', evidence: ['ev-002'] } } },
  ]));
  assert.equal(r.verdict, 'ok');
  assert.match(r.results.not_covered.at(-1).why, /needs a server feature: needs the nginx rule/);
  assert.ok(!r.problems.some((p) => /criterion 2/.test(p)));
});

test('an untestable claim with no reason, or too many of them, counts as not proven', () => {
  const pass = (id) => ({ id, claim: `c${id}`, baseline: { status: 'reproduced', evidence: ['ev-001'] }, visible: false, results: { A: { status: 'pass', evidence: ['ev-002'] } } });
  const vague = judge(base([pass(1), pass(2), pass(3), { id: 4, claim: 'x', visible: false, results: { A: { status: 'untestable', note: 'no' } } }]));
  assert.equal(vague.verdict, 'ok');
  assert.equal(vague.results.criteria[3].results.A.status, 'blocked');
  const many = judge(base([pass(1), ...[2, 3].map((id) => ({ id, claim: `u${id}`, visible: false, results: { A: { status: 'untestable', needs: 'author', note: 'needs the author\'s Astra page and media' } } }))]));
  assert.equal(many.verdict, 'ok');
  assert.match(renderComment(many.results, many.verdict, { problems: many.problems }), /Passed with 2 unverified criteria/);
  assert.match(many.problems.join('\n'), /more than a run may set aside/);
});

test('a paired PR\'s OK never reads as the run\'s while the full report says FAIL', async () => {
  const { renderFull, forMember, pairBlockers } = await import('../lib/report.mjs');
  const dir = runDir();
  const pass = { status: 'pass', evidence: ['ev-001', 'ev-002'] };
  // #1088 on 12-01: Free's own claims pass, Pro's licence blocker belongs to Pro #436.
  const all = base([{ id: 1, claim: 'Free claim', results: { A: pass } }, { id: 2, claim: 'Pro claim', pr: 'Pro #436', results: { A: pass } }], [
    { title: 'Pro profiles apply with an inactive licence.', severity: 'blocker', pr: 'Pro #436', evidence: ['ev-001', 'ev-002'] },
    { title: 'Saving Cache settings undoes the import.', severity: 'major', pr: 'xspeed #1088', evidence: ['ev-001', 'ev-002'] },
  ]);
  const { results } = validate(all, loadLedger(dir), dir);
  assert.equal(computeVerdict(results), 'not_ok');
  const keyOf = (ref) => (/436/.test(ref) ? 'pro' : /1088/.test(ref) ? 'free' : null);
  const free = forMember(results, 'free', keyOf);
  free.pair_blockers = pairBlockers(results, free, (i) => (keyOf(i.pr) === 'pro' ? 'Pro #436' : null));
  assert.deepEqual(free.pair_blockers, ['Pro #436']);
  assert.equal(computeVerdict(free), 'ok', 'Free\'s own verdict stays OK');
  const comment = renderComment(free, 'ok', { problems: [] });
  assert.match(comment, /^## ❌ Paired run failed\n\nThis PR passed the release-blocker check\. Passed with 1 major finding, listed below\.\n\nPro #436 has 1 release blocker\. The full report covers both PRs\./);
  assert.doesNotMatch(comment, /FOUND OK|No release blockers found/);
  // The full report gives the run's verdict and each PR's own.
  results.member_verdicts = [{ label: 'xspeed', pr: 1088, verdict: 'ok' }, { label: 'Pro', pr: 436, verdict: 'not_ok' }];
  const full = renderFull(results, 'not_ok', { problems: [], ledger: loadLedger(dir), runDir: dir });
  assert.match(full, /## Verdict: FAIL, 1 blocker \+ 1 other\n\nEach PR's own verdict: xspeed #1088 FOUND OK, Pro #436 FOUND NOT OK\./);
  // A PR tested alone, or a pair with no blocker elsewhere: as before.
  const alone = base([{ id: 1, claim: 'c', results: { A: pass } }], [{ title: 'm', severity: 'major', evidence: ['ev-001', 'ev-002'] }]);
  assert.match(renderComment(validate(alone, loadLedger(dir), dir).results, 'ok', { problems: [] }), /^## ✅ FOUND OK\n\nNo release blockers found\. Passed with 1 major finding/);
});

test('a screenshot that is only on GitHub still proves a finished run, not one being judged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'));
  fs.mkdirSync(path.join(dir, 'evidence'));
  fs.writeFileSync(path.join(dir, 'evidence/index.jsonl'), ['a', 'b'].map((n) => JSON.stringify({ id: `ev-${n}`, file: `ev-${n}.png`, label: n })).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'screenshots.json'), JSON.stringify({ 'ev-a.png': 'https://github.com/user-attachments/assets/23457b38-f08a-4f4f-b2a4-7c10254b93cf' }));
  const raw = { criteria: [], issues: [{ id: 'I1', severity: 'minor', title: 't', evidence: ['ev-a', 'ev-b'] }] };
  const ids = (opts) => validate(raw, loadLedger(dir), dir, opts).results.issues[0].evidence;
  assert.deepEqual(ids({ uploaded: true }), ['ev-a']);
  assert.deepEqual(ids(), []);
});
