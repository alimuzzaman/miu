// `miu-queue post` on a real dashboard, with GitHub faked (fixtures/fake-github.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pickPost } from '../lib/queuectl.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);

test('which run a post means, and when it is refused', () => {
  const run = (name, started, members, more = {}) => ({ name, started, live: false, done: true, members, ...more });
  const m = (pr, more = {}) => ({ repo: 'o/r', pr, sha: A, ...more });
  const old = run('old', '2026-12-01T00:00:00Z', [m(1), m(2)]);
  const mid = run('mid', '2026-12-02T00:00:00Z', [m(1)]);
  assert.equal(pickPost('mid', [old, mid]).name, 'mid');
  assert.equal(pickPost('o/r#1', [old, mid]).name, 'mid', 'the newest run of the pull request');
  assert.throws(() => pickPost('old', [old, mid]), /a newer run tested o\/r#1: mid\. --force/);
  assert.throws(() => pickPost('o/r#2', [old, mid]), /newer run tested o\/r#1/, 'a pair is posted whole, so any newer run of it counts');
  assert.equal(pickPost('old', [old, mid], { force: true }).name, 'old');
  const cased = run('cased', '2026-12-02T00:00:00Z', [{ ...m(1), repo: 'O/R' }]);
  assert.equal(pickPost('o/r#1', [old, cased]).name, 'cased', 'GitHub reads a repo name in any case');
  assert.throws(() => pickPost('old', [old, cased]), /newer run tested/);

  const stopped = run('stopped', '2026-12-03T00:00:00Z', [m(1)], { done: false });
  assert.equal(pickPost('o/r#1', [old, mid, stopped]).name, 'mid', 'a run stopped before its verdict tested nothing');
  assert.throws(() => pickPost('stopped', [stopped]), /ended without a verdict/);
  const partner = run('partner', '2026-12-03T00:00:00Z', [m(9), m(1, { readOnly: true })]);
  assert.equal(pickPost('mid', [mid, partner]).name, 'mid', 'a settled partner was not tested for itself');
  const live = run('live', '2026-12-04T00:00:00Z', [m(1)], { live: true, done: false });
  assert.throws(() => pickPost('mid', [mid, live]), /live \(still going\)/);
  assert.throws(() => pickPost('live', [live], { force: true }), /still going/);
  assert.throws(() => pickPost('o/r#7', [old]), /No run tested o\/r#7/);
  assert.throws(() => pickPost('../x', [old]), /No run is named/);
});

test('miu-queue post: any verdict, every pull request of a pair, once, and not when stale', { timeout: 90000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-post-'));
  const runs = path.join(tmp, 'runs'), profiles = path.join(tmp, 'profiles');
  fs.mkdirSync(profiles); fs.mkdirSync(runs);
  fs.writeFileSync(path.join(profiles, 'project.json'), JSON.stringify({ owner: 'acme' }));
  const put = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); };
  const heads = (h) => put(path.join(tmp, 'heads.json'), h);
  const writes = () => { try { return fs.readFileSync(path.join(tmp, 'writes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const comments = () => writes().filter((w) => w.method === 'POST' && w.path.endsWith('/comments'));
  const makeRun = (name, started, pr, sha, verdict) => {
    const d = path.join(runs, name);
    put(path.join(d, 'qa-run.json'), { pid: 0, repo: 'acme/free', pr, started });
    put(path.join(d, 'context/pr.json'), { number: pr, url: `https://github.com/acme/free/pull/${pr}`, title: 'T', headRefOid: sha });
    put(path.join(d, 'results.json'), { criteria: [], issues: [] });
    put(path.join(d, 'report.md'), '# Report\n');
    put(path.join(d, 'comment.md'), `## Result of ${name}\n\nFull report: x\n\n<sub>Tested by Miu</sub>\n`);
    put(path.join(d, 'verdict.json'), { verdict, round: 1 });
    return d;
  };
  makeRun('bugs', '2026-12-01T00:00:00Z', 1, A, 'not_ok');
  const pair = makeRun('pair', '2026-12-01T01:00:00Z', 2, A, 'ok');
  put(path.join(pair, 'comment-pro-3.md'), '## Result for Pro\n\nFull report: x\n');
  put(path.join(pair, 'verdict.json'), { verdict: 'ok', round: 1, members: [
    { key: 'acme/free#2', repo: 'acme/free', pr: 2, sha: A, label: 'Free', round: 1, verdict: 'ok', comment: 'comment.md' },
    { key: 'acme/pro#3', repo: 'acme/pro', pr: 3, sha: B, label: 'Pro', round: 1, verdict: 'partial', comment: 'comment-pro-3.md' },
  ] });
  heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': C });

  const env = { ...process.env, HOME: tmp, MIU_PROFILES: profiles, MIU_AUTH: '', MIU_HOST: '127.0.0.1', MIU_SANDBOX_USER: '', MIU_SANDBOX_WORKER: '', GITHUB_TOKEN: 'test', CLOUDINARY_URL: '', AGENT_NOTES_MCP_URL: '', FAKE_GITHUB: tmp };
  const dash = spawn(process.execPath, ['--import', path.join(ROOT, 'test/fixtures/fake-github.mjs'), path.join(ROOT, 'bin/qa-dashboard'), '--port', String(40000 + Math.floor(Math.random() * 20000)), '--runs', runs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const button = (run) => fetch(`http://127.0.0.1:${dash.spawnargs[dash.spawnargs.indexOf('--port') + 1]}/api/runs/${run}/post`, { method: 'POST', headers: { 'x-qa-dashboard': '1' } }).then((r) => r.json());
  const cli = (...args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'bin/miu-queue'), ...args, '--runs', runs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  });
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const seen = (d) => { out += d; if (/listening on/.test(out)) resolve(); };
      dash.stdout.on('data', seen); dash.stderr.on('data', seen);
      dash.on('exit', (c) => reject(new Error(`exited ${c}:\n${out}`)));
    });

    let r = await cli('post', 'acme/free#1');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Posted: bugs \(\d.+Z\)\n  acme\/free#1  not_ok  https:\/\/github\.com\/acme\/free\/pull\/1#issuecomment-1\n$/);
    assert.equal(comments().length, 1);
    assert.match(comments()[0].body.body, /Result of bugs/);
    assert.doesNotMatch(comments()[0].body.body, /CI is still running/, 'nobody asked for CI');
    assert.equal(JSON.parse(fs.readFileSync(path.join(runs, 'bugs/posted.json'), 'utf8')).verdict, 'not_ok');

    r = await cli('post', 'bugs');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Already posted: bugs/);
    assert.equal(comments().length, 1, 'a second post writes nothing');

    r = await cli('post', 'pair');
    assert.equal(r.code, 1);
    assert.match(r.out, /Not posted: acme\/pro#3 moved to ccccccc since this run tested bbbbbbb/);
    assert.equal(comments().length, 1, 'neither of the pair is posted');

    heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': B });
    r = await cli('post', 'acme/pro#3', '--json');
    assert.equal(r.code, 0, r.out);
    const out = JSON.parse(r.out).result;
    assert.deepEqual([out.run, out.already, out.failed], ['pair', false, false]);
    assert.deepEqual(out.posted.map((p) => [p.key, p.verdict, !!p.url]), [['acme/free#2', 'ok', true], ['acme/pro#3', 'partial', true]]);
    assert.deepEqual(comments().slice(1).map((w) => w.path), ['/repos/acme/free/issues/2/comments', '/repos/acme/pro/issues/3/comments']);

    // A push while the report is being prepared: checked again right before the first comment.
    makeRun('raced', '2026-12-01T02:00:00Z', 4, A, 'ok');
    heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': B, 'acme/free#4': [A, B] });
    const n = comments().length;
    r = await cli('post', 'raced');
    assert.equal(r.code, 1);
    assert.match(r.out, /acme\/free#4 moved to bbbbbbb/);
    assert.equal(comments().length, n);

    // A push after that check too: read once more for each pull request, as its comment goes out. Unread is not current.
    for (const [last, why] of [[B, /acme\/free#4 moved to bbbbbbb/], [null, /could not read the head of acme\/free#4/]]) {
      makeRun(`raced-${last}`, '2026-12-01T02:30:00Z', 4, A, 'ok');
      heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': B, 'acme/free#4': [...Array(4 + (last ? 0 : 3)).fill(A), last] });
      const before = writes().length;
      r = await cli('post', `raced-${last}`);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, why);
      assert.equal(writes().length, before, 'no comment, status or label');
      assert.ok(!fs.existsSync(path.join(runs, `raced-${last}`, 'posted.json')));
    }

    // The dashboard's button goes the same way.
    makeRun('button', '2026-12-01T02:45:00Z', 4, A, 'ok');
    heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': B, 'acme/free#4': B });
    const written = writes().length;
    assert.match(String((await button('button')).error), /^Not posted: acme\/free#4 moved to bbbbbbb/);
    assert.equal(writes().length, written);

    // A newer run that starts while the last check reads the head counts too.
    makeRun('overtaken', '2026-12-01T03:00:00Z', 5, A, 'ok');
    heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': B, 'acme/free#5': A });
    const later = makeRun('later', '2026-12-01T04:00:00Z', 5, A, 'ok');
    fs.renameSync(later, path.join(tmp, 'later'));
    put(path.join(tmp, 'during.json'), { key: 'acme/free#5', read: 2, from: path.join(tmp, 'later'), to: later });
    r = await cli('post', 'overtaken');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /a newer run tested acme\/free#5: later/);
    assert.equal(comments().length, n);

    // An automatic run that reached only one of its pair: not "already posted", and a retry finishes it.
    const half = JSON.parse(fs.readFileSync(path.join(pair, 'posted.json'), 'utf8'));
    delete half.members[1].url;
    put(path.join(pair, 'posted.json'), half);
    r = await cli('post', 'pair');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Posted: pair/);
    assert.equal(comments().length, n, 'the same commit: its comments are edited, not posted again');
    assert.deepEqual(writes().filter((w) => w.method === 'PATCH').map((w) => w.path), ['/repos/acme/pro/issues/comments/' + (1 + writes().findIndex((w) => w.path === '/repos/acme/pro/issues/3/comments'))], 'only the one that was missing');
    // GitHub refuses the second comment: said so, and the exit code too.
    fs.writeFileSync(path.join(tmp, 'refuse'), '/repos/acme/pro/issues/3/comments');
    fs.rmSync(path.join(pair, 'posted.json')); fs.writeFileSync(path.join(tmp, 'writes.jsonl'), '');
    r = await cli('post', 'pair', '--json');
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(JSON.parse(r.out).result.posted.map((p) => p.failed), [false, true]);
    // The posted one moves on meanwhile and has a newer run: the retry leaves it alone, --force too, and finishes the other.
    const half2 = fs.readFileSync(path.join(pair, 'posted.json'), 'utf8');
    makeRun('free-again', '2026-12-01T05:00:00Z', 2, C, 'not_ok');
    heads({ 'acme/free#1': A, 'acme/free#2': C, 'acme/pro#3': B });
    fs.rmSync(path.join(tmp, 'refuse'));
    for (const more of [[], ['--force']]) {
      put(path.join(pair, 'posted.json'), half2); fs.writeFileSync(path.join(tmp, 'writes.jsonl'), '');
      r = await cli('post', 'pair', ...more);
      assert.equal(r.code, 0, r.out);
      assert.ok(writes().length && writes().every((w) => w.path.startsWith('/repos/acme/pro/')), 'nothing goes to the finished one');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pair, 'posted.json'), 'utf8')).members.map((m) => [m.key, !!m.url, !!m.failed]), [['acme/free#2', true, false], ['acme/pro#3', true, false]]);
    }
    put(path.join(pair, 'posted.json'), half2); fs.writeFileSync(path.join(tmp, 'writes.jsonl'), '');
    const pressed = await button('pair');
    assert.deepEqual([pressed.run, pressed.failed], ['pair', false]);
    assert.ok(writes().length && writes().every((w) => w.path.startsWith('/repos/acme/pro/')), 'the button too');
    // The unfinished one moved on: refused, and still unfinished.
    put(path.join(pair, 'posted.json'), half2); fs.writeFileSync(path.join(tmp, 'writes.jsonl'), '');
    heads({ 'acme/free#1': A, 'acme/free#2': C, 'acme/pro#3': C });
    r = await cli('post', 'pair');
    assert.equal(r.code, 1);
    assert.match(r.out, /Not posted: acme\/pro#3 moved to ccccccc/);
    assert.equal(writes().length, 0);
    // The dashboard dies between the two: what is on GitHub is on record.
    fs.rmSync(path.join(runs, 'free-again'), { recursive: true }); fs.rmSync(path.join(pair, 'posted.json'));
    heads({ 'acme/free#1': A, 'acme/free#2': A, 'acme/pro#3': B });
    fs.writeFileSync(path.join(tmp, 'hang'), '/repos/acme/pro/issues/3/comments');
    cli('post', 'pair');
    for (let i = 0; i < 100 && !writes().some((w) => /free\/issues\/2\/labels/.test(w.path)); i++) await new Promise((r2) => setTimeout(r2, 100));
    await new Promise((r2) => setTimeout(r2, 500));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pair, 'posted.json'), 'utf8')).members.map((m) => [m.key, !!m.url, !!m.failed]), [['acme/free#2', true, false], ['acme/pro#3', false, true]]);
    fs.rmSync(path.join(tmp, 'hang'));

    makeRun('newer', '2026-12-02T00:00:00Z', 1, B, 'ok');
    r = await cli('post', 'bugs', '--force');
    assert.equal(r.code, 0, r.out);
    r = await cli('post', 'acme/free#1');
    assert.equal(r.code, 1);
    assert.match(r.out, /acme\/free#1 moved to aaaaaaa since this run tested bbbbbbb/);
    r = await cli('post', 'acme/free#1', '--force');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /\(tested an older commit\)/);
    assert.equal((await cli('post')).code, 2, 'usage');
  } finally { dash.removeAllListeners('exit'); dash.kill('SIGKILL'); fs.rmSync(tmp, { recursive: true, force: true }); }
});
