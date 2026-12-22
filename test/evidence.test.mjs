// What bin/qa-evidence promises the agent: an id it prints is an id the report
// can use, two captures never share one, and the browser helpers open the QA
// sites but no other site with a bad certificate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadLedger } from '../lib/report.mjs';
import { recordMcpEvidence } from '../lib/rules.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const linux = { skip: process.platform === 'linux' ? false : 'needs bash and Chromium as on the QA server' };
const tmpRun = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-evidence-')); fs.mkdirSync(path.join(d, 'evidence')); return d; };
const run = (cmd, args, env = {}) => new Promise((resolve) => {
  const c = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => resolve({ code, out, err, last: out.trim().split('\n').pop() }));
});
const evidence = (dir, args, env) => run('bash', [path.join(ROOT, 'bin/qa-evidence'), ...args], { QA_EVIDENCE_DIR: path.join(dir, 'evidence'), QA_REDACT_FILE: '', ...env });

test('an id that qa-evidence prints has its file and its ledger row', linux, async () => {
  const dir = tmpRun();
  const r = await evidence(dir, ['run', 'say hello', '--', 'echo', 'hello']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.last, 'ev-001');
  const row = loadLedger(dir).get('ev-001');
  assert.equal(row?.label, 'say hello', 'the row is in the ledger');
  assert.equal(row.exit, 0);
  assert.match(fs.readFileSync(path.join(dir, 'evidence', row.file), 'utf8'), /hello/);
});

test('a row that cannot be saved gives no id and a failing exit', linux, async () => {
  const dir = tmpRun();
  // The command swaps the ledger for a folder, so the row has nowhere to go.
  const r = await evidence(dir, ['run', 'lost', '--', 'sh', '-c', `rm -f "${dir}/evidence/index.jsonl"; mkdir "${dir}/evidence/index.jsonl"`]);
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.last, /^ev-\d+$/);
  assert.match(r.err, /the ledger row was not written/);
});

test('captures at the same moment, from the shell and from rexenv, never share an id', linux, async () => {
  const dir = tmpRun();
  const mcp = `import { recordMcpEvidence } from ${JSON.stringify(path.join(ROOT, 'lib/rules.mjs'))}; console.log(recordMcpEvidence(${JSON.stringify(dir)}, { tool_name: 'mcp__rexenv__site_info', tool_input: {}, tool_response: 'x' }));`;
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) => [
    evidence(dir, ['run', `shell ${i}`, '--', 'echo', String(i)]),
    run(process.execPath, ['--input-type=module', '-e', mcp]),
  ]).flat());
  const ids = all.map((r) => r.last);
  assert.equal(new Set(ids).size, 12, ids.join(' '));
  assert.deepEqual([...loadLedger(dir).keys()].sort(), [...ids].sort());
});

test('ids go on after rows carried from an earlier round', () => {
  const dir = tmpRun();
  fs.writeFileSync(path.join(dir, 'evidence/index.jsonl'), '{"id":"ev-p001","file":"a"}\n{"id":"ev-p002","file":"b"}\n');
  assert.equal(recordMcpEvidence(dir, { tool_name: 'mcp__rexenv__site_info', tool_input: {}, tool_response: 'x' }), 'ev-003');
});
