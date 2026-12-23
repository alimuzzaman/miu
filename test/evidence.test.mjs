// What bin/qa-evidence promises the agent: an id it prints is an id the report
// can use, two captures never share one, and the browser helpers open the QA
// sites but no other site with a bad certificate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadLedger, BASELINE } from '../lib/report.mjs';
import { recordMcpEvidence } from '../lib/rules.mjs';
import { takeEvidenceId } from '../lib/evidenceid.mjs';
import { qaCertEnv } from '../lib/qacert.mjs';
import { resolveOpen } from '../lib/resolve.mjs';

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

test('an older run taken up again: new ids start after every row, file and taken id, and no file is replaced', linux, async () => {
  const dir = tmpRun(), ev = path.join(dir, 'evidence');
  // Its rows were lost, its files were not.
  for (const f of ['ev-001.log', 'ev-007.http', 'p-ev-003.log']) fs.writeFileSync(path.join(ev, f), 'old');
  fs.writeFileSync(path.join(ev, 'index.jsonl'), '{"id":"ev-004","file":"ev-004.log"}\n');
  assert.equal((await evidence(dir, ['run', 'x', '--', 'echo', 'new'])).last, 'ev-008');
  assert.equal(takeEvidenceId(ev), 'ev-009');
  assert.equal(fs.readFileSync(path.join(ev, 'ev-001.log'), 'utf8'), 'old');
  // A file of that name that turns up during the capture stays, and the capture fails.
  const r = await evidence(dir, ['run', 'clash', '--', 'sh', '-c', `echo kept > "${ev}/ev-010.log"`]);
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.last, /^ev-\d+$/);
  assert.equal(fs.readFileSync(path.join(ev, 'ev-010.log'), 'utf8'), 'kept\n');
});

test('the run folder\'s two accounts can both take ids, whichever came first', linux, (t) => {
  const dir = tmpRun(), ev = path.join(dir, 'evidence');
  // What shareRunDir (lib/agentuser.mjs) sets, with a stand-in for the other account.
  if (spawnSync('setfacl', ['-R', '-m', 'u:nobody:rwX,d:u:nobody:rwX,m::rwx,d:m::rwx', dir]).status !== 0) return t.skip('no ACLs here');
  const old = process.umask(0o077);
  try { takeEvidenceId(ev); } finally { process.umask(old); }
  assert.match(execFileSync('getfacl', ['-cp', path.join(ev, '.ids')], { encoding: 'utf8' }), /^user:nobody:rwx$/m, 'and no mask that takes it back');
});

test('a capture cut short by a full disk gives no id', linux, async () => {
  const dir = tmpRun();
  const server = http.createServer((req, res) => res.end('x'.repeat(req.url === '/' ? 5000 : 5)));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // Stands in for the full disk: every write past 1 KB of a file fails.
  const small = (...args) => run('bash', ['-c', 'trap "" XFSZ; ulimit -f 1; exec bash "$@"', 'x', path.join(ROOT, 'bin/qa-evidence'), ...args], { QA_EVIDENCE_DIR: path.join(dir, 'evidence'), QA_REDACT_FILE: '' });
  const big = `http://127.0.0.1:${server.address().port}/`;
  try {
    for (const args of [['run', 'big', '--', 'head', '-c', '5000', '/dev/zero'], ['http', 'big', big], ['http', 'big then small', big, '--next', '-sS', `${big}small`]]) {
      const r = await small(...args);
      assert.notEqual(r.code, 0, args[0]);
      assert.doesNotMatch(r.last, /^ev-\d+$/, args[0]);
      assert.match(r.err, /not saved whole/);
    }
    assert.equal(loadLedger(dir).size, 0);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'evidence')).filter((f) => f.startsWith('ev-')), []);
  } finally { server.close(); }
  // Output without a last newline is whole.
  const ok = await evidence(dir, ['run', 'no newline', '--', 'sh', '-c', 'printf x; exit 3']);
  assert.equal(loadLedger(dir).get(ok.last)?.exit, 3, ok.err);
});

// Two authorities, each with a certificate for 127.0.0.1: the QA one and a stranger's.
function authority(dir, name) {
  const f = (x) => path.join(dir, `${name}-${x}`), ssl = (...a) => execFileSync('openssl', a, { stdio: 'ignore' });
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-keyout', f('ca.key'), '-out', f('ca.pem'));
  ssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', '/CN=qa', '-keyout', f('key.pem'), '-out', f('csr.pem'));
  fs.writeFileSync(f('ext'), 'subjectAltName=IP:127.0.0.1\n');
  ssl('x509', '-req', '-days', '2', '-in', f('csr.pem'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-extfile', f('ext'), '-out', f('cert.pem'));
  return { ca: f('ca.pem'), key: fs.readFileSync(f('key.pem')), cert: fs.readFileSync(f('cert.pem')) };
}
// A copy of Miu whose fixed authority file is this one.
function withAuthority(dir, ca) {
  const app = fs.mkdtempSync(path.join(dir, 'app-'));
  for (const d of ['bin', 'lib']) fs.cpSync(path.join(ROOT, d), path.join(app, d), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(app, 'node_modules'));
  const f = path.join(app, 'lib/qacert.mjs'), text = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, text.replace("'/usr/local/share/ca-certificates/rexenv-local-ca.crt'", () => JSON.stringify(ca)));
  return app;
}
test('the agent cannot choose the authority or the tool that adds it', linux, async () => {
  const dir = tmpRun(), other = authority(dir, 'other'), called = path.join(dir, 'called');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin/certutil'), `#!/bin/sh\ntouch "${called}"\n`, { mode: 0o755 });
  const app = withAuthority(dir, authority(dir, 'qa').ca);
  const code = `import { qaCertEnv } from ${JSON.stringify(path.join(app, 'lib/qacert.mjs'))}; import { execFileSync } from 'node:child_process';
    console.log(execFileSync('/usr/bin/certutil', ['-L', '-d', 'sql:' + qaCertEnv().HOME + '/.pki/nssdb', '-n', 'miu-qa'], { encoding: 'utf8' }));`;
  const r = await run(process.execPath, ['--input-type=module', '-e', code], { QA_CA_FILE: other.ca, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` });
  assert.equal(fs.existsSync(called), false, 'certutil comes from its fixed path');
  assert.match(r.out, /Subject: "CN=qa"/, r.err);
});

test('an authority that cannot be added fails the capture and says why; none at all changes nothing', linux, async () => {
  const dir = tmpRun(), broken = path.join(dir, 'broken.crt');
  fs.writeFileSync(broken, 'not a certificate');
  assert.throws(() => qaCertEnv(broken), /could not be told to trust the QA sites: certutil/);
  assert.throws(() => qaCertEnv(broken, '/nowhere/certutil'), /install libnss3-tools/);
  assert.equal(qaCertEnv(path.join(dir, 'none.crt')), undefined);
  const r = await run('bash', [path.join(withAuthority(dir, broken), 'bin/qa-evidence'), 'shot', 'x', 'https://127.0.0.1:1/'], { QA_EVIDENCE_DIR: path.join(dir, 'evidence'), QA_REDACT_FILE: '' });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /could not be told to trust the QA sites/);
  assert.doesNotMatch(r.last, /^ev-\d+$/);
});

test('shot and clip open a site with the QA certificate and refuse any other bad one', { ...linux, timeout: 120000 }, async () => {
  const dir = tmpRun();
  const qa = authority(dir, 'qa'), other = authority(dir, 'other');
  const servers = await Promise.all([qa, other].map((c) => new Promise((r) => {
    const s = https.createServer(c, (_, res) => res.end('<h1>hello</h1>')); s.listen(0, '127.0.0.1', () => r(s));
  })));
  const port = (s) => s.address().port;
  const steps = (name, url) => { const f = path.join(dir, `${name}.mjs`); fs.writeFileSync(f, `export default async ({ page }) => { console.log('a line of its own'); await page.goto('${url}'); };`); return f; };
  const app = withAuthority(dir, qa.ca);
  // What the agent might set to have a stranger trusted: nothing listens to it.
  const env = { QA_CA_FILE: other.ca };
  const evidence = (d, args, e) => run('bash', [path.join(app, 'bin/qa-evidence'), ...args], { QA_EVIDENCE_DIR: path.join(d, 'evidence'), QA_REDACT_FILE: '', ...e });
  const [good, bad] = servers.map((s) => `https://127.0.0.1:${port(s)}/`);
  try {
    const [shot, sandboxed, badShot, wrongName, clip, badClip] = await Promise.all([
      evidence(dir, ['shot', 'qa', good], env),
      evidence(dir, ['shot', 'qa in the agent sandbox', good], { ...env, QA_SANDBOXED: '1' }),
      evidence(dir, ['shot', 'stranger', bad], env),
      evidence(dir, ['shot', 'wrong name', good.replace('127.0.0.1', 'localhost')], env),
      evidence(dir, ['clip', 'qa', steps('good', good)], env),
      evidence(dir, ['clip', 'stranger', steps('bad', bad)], env),
    ]);
    for (const r of [shot, sandboxed, clip]) { assert.equal(r.code, 0, r.out + r.err); assert.match(r.last, /^ev-\d+$/); }
    assert.match(badShot.out, /ERR_CERT_AUTHORITY_INVALID/);
    assert.match(wrongName.out, /ERR_CERT_COMMON_NAME_INVALID/);
    assert.match(badClip.out, /ERR_CERT_AUTHORITY_INVALID/);
    for (const r of [badShot, wrongName]) { assert.notEqual(r.code, 0); assert.doesNotMatch(r.last, /^ev-\d+$/, 'no picture, no id'); }
  } finally { servers.forEach((s) => s.close()); }
});

test('the finish pass is told what a baseline is and every value the report takes', () => {
  const text = fs.readFileSync(path.join(ROOT, 'prompts/finish.md'), 'utf8');
  for (const s of BASELINE) assert.match(text, new RegExp(`\`${s}\``), s);
});

test('a second resolve pass is skipped only when the first captured nothing and left the same claims open', async () => {
  for (const [what, passes] of [['evidence', 2], ['settled', 2], ['nothing', 1], ['note', 1]]) {
    const dir = tmpRun(), log = [], results = path.join(dir, 'results.json');
    const save = (a, note) => fs.writeFileSync(results, JSON.stringify({ criteria: [{ id: 1, results: { A: { status: a } } }, { id: 2, results: { A: { status: 'blocked', note } } }] }));
    save('not_run');
    let n = 0;
    await resolveOpen(dir, async () => {
      n++;
      if (what === 'evidence') fs.appendFileSync(path.join(dir, 'evidence/index.jsonl'), JSON.stringify({ id: `ev-00${n}`, file: 'x' }) + '\n');
      if (what === 'settled') save('pass'); // from evidence it already had
      if (what === 'note') save('not_run', 'tried again');
      return 'success';
    }, (m) => log.push(m));
    assert.equal(n, passes, `${what}: ${log.join('; ')}`);
    assert.equal(log.some((l) => /pass 2 skipped/.test(l)), passes === 1, what);
  }
});
