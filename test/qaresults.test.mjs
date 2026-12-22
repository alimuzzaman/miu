// qa-results check: the report's own rules, for the agent, while it can still act.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadLedger, validate } from '../lib/report.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
function run(results, { waivers = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-res-'));
  fs.mkdirSync(path.join(dir, 'evidence'));
  fs.writeFileSync(path.join(dir, 'evidence/index.jsonl'), ['ev-001', 'ev-002'].map((id) => { fs.writeFileSync(path.join(dir, 'evidence', `${id}.log`), 'x'); return `${JSON.stringify({ id, kind: 'cmd', label: 'x', file: `${id}.log` })}\n`; }).join(''));
  if (results !== null) fs.writeFileSync(path.join(dir, 'results.json'), typeof results === 'string' ? results : JSON.stringify(results));
  if (waivers) fs.writeFileSync(path.join(dir, 'waivers.json'), JSON.stringify(waivers), { mode: 0o644 });
  const state = () => fs.readdirSync(dir, { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs]);
  const before = state();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/qa-results'), 'check'], { env: { ...process.env, QA_RUN_DIR: dir }, encoding: 'utf8' });
  assert.deepEqual(state(), before, 'it writes nothing');
  return { dir, code: r.status, out: r.stdout + r.stderr };
}
const dev = { status: 'reproduced', evidence: ['ev-001'] };
const of = (criteria, issues = []) => ({ environments: [{ id: 'rex', label: 'Rex' }], criteria: criteria.map((c, i) => ({ id: i + 1, claim: 'c', visible: false, baseline: dev, ...c })), issues });
const good = { results: { rex: { status: 'pass', evidence: ['ev-002'] } } };

test('a result with nothing to refuse and nothing open: exit 0', () => {
  const { code, out } = run(of([good]));
  assert.equal(out, 'Nothing is refused, and no claim is open.\n');
  assert.equal(code, 0);
});

test('it says what validate() says, and what is open and why', () => {
  const r = of([good, { results: { rex: { status: 'pass', evidence: ['ev-404'] } } }, { results: { rex: { status: 'blocked', note: 'no Stripe\naccount' } } }], [{ title: 'Broken', severity: 'major', evidence: ['ev-001'] }]);
  const { dir, code, out } = run(r);
  assert.equal(code, 1);
  const { problems } = validate({ repo: '-', pr: 0, head_sha: '-', ...r }, loadLedger(dir), dir);
  assert.equal(problems.length, 3);
  assert.deepEqual(out.trim().split('\n'), [...problems.map((p) => `- ${p}`), '- criterion 3/rex is open: blocked (no Stripe account)', '4 to look at.']);
});

test('a second row for the same criterion and column is named, and what it says is not hidden', () => {
  const r = of([good, { id: 1, results: { rex: { status: 'blocked', note: 'no Stripe account' } } }, { id: 1, results: { other: { status: 'pass', evidence: ['ev-002'] } } }]);
  r.environments.push({ id: 'other', label: 'Other' });
  const { code, out } = run(r);
  assert.equal(code, 1);
  assert.deepEqual(out.trim().split('\n'), ['- criterion 1/rex is there 2 times (pass, blocked): one row per claim, one result per column', '- criterion 1/rex is open: blocked (no Stripe account)', '2 to look at.']);
});

test('a missing, broken or odd file is said, not thrown', () => {
  for (const [f, what] of [[null, /cannot be read/], ['{', /cannot be read/], [{ criteria: 3 }, /cannot read this shape/], [{}, /no result/]]) {
    const { code, out } = run(f);
    assert.equal(code, 1); assert.match(out, what); assert.doesNotMatch(out, /\n\s+at /);
  }
});

test('it shows no waiver, and does not judge what Miu only compares after the run', () => {
  const issue = { title: 'Old bug', severity: 'major', evidence: ['ev-001', 'ev-002'], baseline: { status: 'same_failure', build: 'free-dev', sha: 'a'.repeat(40), evidence: ['ev-001'] } };
  const { code, out } = run(of([good], [issue]), { waivers: { waivers: [{ id: 'w-secret', by: 'someone', reason: 'private words' }], members: [] } });
  assert.equal(out, 'Not checked here: issue "Old bug": Miu compares it with dev after the run\nNothing is refused, and no claim is open.\n');
  assert.equal(code, 0);
});

test('the agent has the command and is told when to run it', () => {
  assert.match(read('bin/qa-run'), /\['qa-results', 'bin\/qa-results'\]/);
  assert.match(read('prompts/qa-agent.md'), /run `qa-results check` once.*run it again only after a fix/);
  assert.match(read('prompts/finish.md'), /Run `qa-results check` once/);
});
