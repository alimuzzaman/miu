// CI for every pull request of a paired run (Free, Pro, Hub), the CI section
// of the result comment, the job's failing tests, node for container jobs,
// and the owner's rule that Miu never runs a deploy (2026-11-18).
// Namespace and dynamic imports, so that each test fails on its own where a
// piece is missing rather than the whole file.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ci from '../lib/ci.mjs';
import * as sandboxci from '../lib/sandboxci.mjs';
import { createFastChecks } from '../lib/fastchecks.mjs';

const WORKER = fileURLToPath(new URL('../bin/miu-sandbox-ci', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-ci-linked-'));
const hasYaml = spawnSync('python3', ['-c', 'import yaml']).status === 0;
const needsYaml = { skip: hasYaml ? false : 'needs python3 with PyYAML' };
const SHA = 'a'.repeat(40);
const settle = () => new Promise((r) => setTimeout(r, 30));
const ubuntu = (extra = {}) => ({ 'runs-on': 'ubuntu-latest', steps: [{ run: 'npm test' }], ...extra });
const cicomment = () => import('../lib/cicomment.mjs').catch(() => ({}));

// ---- the line, with stand-ins for git and the worker (as in ci.test.mjs)
function line({ workflows, prCi, runSha, runShaFor, dir = fs.mkdtempSync(path.join(tmp, 'ci-')) }) {
  const started = [];
  const c = ci.createCi({
    dir, parallel: () => 8, now: () => 1000, prCiFor: () => prCi,
    parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', runSha, runShaFor, workflows: Object.entries(workflows).map(([p, d]) => ({ path: p, text: JSON.stringify(d) })) }),
    runJob: (check, gitDir, sha) => new Promise((resolve) => { started.push({ job: check.sandbox_ci.job, workflow: check.sandbox_ci.workflow, sha }); resolve({ status: 0, out: '' }); }),
  });
  return { ci: c, started, dir };
}

// ---- 7. never a deploy

const NEVER_FILES = ['deploy.yml', 'deploy-dev.yml', 'deploy-dev-fast.yml', 'release-tag.yml', 'announce-release.yml', 'slack-release.yml', 'website-sync.yml', 'close-issues-on-dev-merge.yml', 'publish.yml', 'tag.yml'];

test('a deploy, release or notification workflow listed in pr_ci is refused with a clear error, and nothing runs', async () => {
  for (const f of NEVER_FILES) {
    assert.match(ci.prCiProblem([{ workflow: `.github/workflows/${f}` }]) ?? '', new RegExp(`lists \\.github/workflows/${f.replace(/\./g, '\\.')}: .*Miu never runs`), f);
  }
  assert.match(ci.prCiProblem([{ workflow: '.github/workflows/ci.yml', jobs: ['php', 'deploy'] }]) ?? '', /lists job deploy of \.github\/workflows\/ci\.yml: .*never runs/);
  assert.match(ci.prCiProblem([{ workflow: '.github/workflows/ci.yml', jobs: ['release-tag'] }]) ?? '', /never runs/);
  assert.equal(ci.prCiProblem([{ workflow: '.github/workflows/ci.yml', jobs: ['php', 'js', 'hub', 'security', 'app', 'admin'] }]), null, 'CI jobs are fine');

  const l = line({ workflows: { '.github/workflows/deploy.yml': { on: { workflow_dispatch: {} }, jobs: { build: ubuntu() } } }, prCi: [{ workflow: '.github/workflows/deploy.yml', jobs: ['build'] }] });
  l.ci.ensure('o/r', 1, SHA); await settle();
  const rec = l.ci.get('o/r', 1, SHA);
  assert.equal(rec.state, 'not_run');
  assert.match(rec.reason, /pr_ci is not valid: "pr_ci" lists \.github\/workflows\/deploy\.yml: deploy\.yml is a deploy, release or notification workflow, which Miu never runs/);
  assert.equal(l.started.length, 0);
});

test('the default rule (no pr_ci) never picks a deploy, release or notification workflow or job, whatever triggers it', async () => {
  const on = { pull_request: {}, push: {} };
  const workflows = Object.fromEntries(NEVER_FILES.map((f) => [`.github/workflows/${f}`, { on, jobs: { a: ubuntu() } }]));
  workflows['.github/workflows/ci.yml'] = { name: 'CI', on, jobs: {
    test: ubuntu(),
    'tag-release': ubuntu(),
    publish_docs: ubuntu(),
    build: ubuntu({ name: 'Release tag' }),
    site: ubuntu({ name: 'Website sync' }),
    up: ubuntu({ environment: 'production' }),
    after: ubuntu({ needs: 'tag-release' }),
  } };
  const l = line({ workflows, prCi: undefined });
  l.ci.ensure('o/r', 1, SHA); await settle();
  assert.deepEqual(l.started.map((s) => `${path.basename(s.workflow)}:${s.job}`), ['ci.yml:test']);
  const rec = l.ci.get('o/r', 1, SHA);
  for (const j of rec.jobs.filter((x) => x.job !== 'test')) assert.equal(j.status, 'skipped', `${j.workflow} ${j.job}`);
});

test('a job named for a release or a tag is not run even when pr_ci lists its workflow', () => {
  const jobs = ci.jobsOf('.github/workflows/ci.yml', { on: { workflow_dispatch: {} }, jobs: { unit: ubuntu(), cut: ubuntu({ name: 'Cut the release' }), tag: ubuntu() } }, { listed: { workflow: '.github/workflows/ci.yml' } });
  assert.ok(jobs.find((j) => j.job === 'unit').check);
  assert.match(jobs.find((j) => j.job === 'cut').skip, /name says it releases, deploys or notifies/);
  assert.match(jobs.find((j) => j.job === 'tag').skip, /name says/);
});

// ---- 2. the Hub's pr_ci: its CI jobs, never its deploys

// The jobs of xspeed-hub's .github/workflows/ci.yml (dev, 2026-11-18), as they bear on Sandbox CI.
const pg = { image: 'postgres:16-alpine', env: { POSTGRES_USER: 'xspeed', POSTGRES_PASSWORD: 'xspeed', POSTGRES_DB: 'xspeed_hub' }, ports: ['5433:5432'], options: '--health-cmd "pg_isready -U xspeed" --health-interval 10s --health-timeout 5s --health-retries 5' };
const setup = [{ uses: 'actions/checkout@v4' }, { uses: 'actions/setup-node@v4', with: { 'node-version-file': '.nvmrc', cache: 'npm' } }, { run: 'npm ci' }];
const HUB_CI = { name: 'CI', on: { workflow_dispatch: {}, workflow_call: {} }, jobs: {
  hub: { name: 'Hub (server)', 'runs-on': 'ubuntu-latest', services: { postgres: pg }, steps: [...setup, { run: 'npm run typecheck' }, { run: 'npm test' }, { run: 'npm run test:db', env: { DATABASE_URL: 'postgres://xspeed:xspeed@localhost:5433/xspeed_hub', DB_DRIVER: 'prisma' } }, { run: 'npm run build' }] },
  security: { name: 'Security suite', 'runs-on': 'ubuntu-latest', 'timeout-minutes': 15, permissions: { contents: 'read', 'pull-requests': 'write' }, services: { postgres: pg }, steps: [...setup, { run: 'node scripts/security-test.mjs --require-db --report security-report.md' }, { if: "${{ always() && hashFiles('security-report.md') != '' }}", env: { GH_TOKEN: '${{ github.token }}' }, run: 'bash scripts/pr-comment.sh "$MODE" "$SHA" x security-report.md "$RUN_URL"' }] },
  app: { name: 'App (SPA)', 'runs-on': 'ubuntu-latest', steps: [...setup, { run: 'npm test', 'working-directory': 'app' }] },
  admin: { name: 'Admin (console)', 'runs-on': 'ubuntu-latest', steps: [...setup, { run: 'npm test', 'working-directory': 'admin' }] },
  'capture-provider': { name: 'Guarded capture provider (unreleased)', 'runs-on': 'ubuntu-22.04', if: false, steps: setup },
} };
export const HUB_PR_CI = [{ workflow: '.github/workflows/ci.yml', jobs: ['hub', 'security', 'app', 'admin'] }];

test('the Hub profile\'s pr_ci runs the server, app and admin jobs, and lists the security suite as not run with the reason', () => {
  assert.equal(ci.prCiProblem(HUB_PR_CI), null);
  assert.equal(ci.jobsOf('.github/workflows/ci.yml', HUB_CI).length, 0, 'without pr_ci a manual-only workflow is not run');
  const jobs = ci.jobsOf('.github/workflows/ci.yml', HUB_CI, { listed: HUB_PR_CI[0] });
  const by = Object.fromEntries(jobs.map((j) => [j.job, j]));
  for (const id of ['hub', 'app', 'admin']) assert.equal(by[id].check?.sandbox_ci.event, 'workflow_dispatch', id);
  assert.match(by.security.skip, /tests only, and it asks for write access to the repository or pull requests/);
  assert.equal(by['capture-provider'], undefined, 'not listed, not shown');
  for (const f of ['deploy-dev.yml', 'deploy-dev-fast.yml', 'release-tag.yml', 'announce-release.yml', 'website-sync.yml']) assert.match(ci.prCiProblem([{ workflow: `.github/workflows/${f}` }]) ?? '', /never runs/, f);
});

// ---- 1. linked pull requests

test('a paired run\'s Free, Pro and Hub pull requests each get CI, on their own repo', () => {
  assert.equal(typeof ci.linkedPrs, 'function');
  const pair = [
    { role: 'pro', repo: 'WPDevelopers/xspeed-pro', label: 'Pro', number: 246, headRefOid: '1aa96aff'.padEnd(40, '0') },
    { role: 'hub', repo: 'WPDevelopers/xspeed-hub', label: 'Hub', number: 276, headRefOid: '0b39e816'.padEnd(40, '0') },
    { repo: 'evil/other', number: 1 }, { repo: 'WPDevelopers/xspeed-hub', number: 276 }, { repo: 'WPDevelopers/xspeed-pro', number: '7' },
  ];
  assert.deepEqual(ci.linkedPrs(pair, ['WPDevelopers/xspeed', 'WPDevelopers/xspeed-pro', 'WPDevelopers/xspeed-hub']), [
    { repo: 'WPDevelopers/xspeed-pro', pr: 246, label: 'Pro', sha: '1aa96aff'.padEnd(40, '0') },
    { repo: 'WPDevelopers/xspeed-hub', pr: 276, label: 'Hub', sha: '0b39e816'.padEnd(40, '0') },
  ]);
  assert.deepEqual(ci.linkedPrs(null, ['a/b']), []);
});

// ---- 3. the sibling at two refs

function gitRepo() {
  const dir = fs.mkdtempSync(path.join(tmp, 'git-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  return { dir, g, env };
}
// Free with main and a branch; Pro's clone fetches from it as if from GitHub.
function freeAndPro() {
  const free = gitRepo();
  free.g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(free.dir, 'free.php'), 'main');
  free.g('add', '-A'); free.g('commit', '-qm', 'main');
  free.g('checkout', '-qb', 'feat/x');
  fs.writeFileSync(path.join(free.dir, 'free.php'), 'feat');
  free.g('commit', '-qam', 'feat');
  const pro = gitRepo();
  pro.g('init', '-q', '--bare');
  const git = (args, env) => new Promise((resolve, reject) => {
    const a = args.map((x) => (x === 'https://github.com/acme/free.git' ? free.dir : x));
    const r = spawnSync('git', ['-C', pro.dir, ...a], { encoding: 'utf8', env: { ...process.env, ...(env ?? {}) } });
    r.status ? reject(new Error(r.stderr)) : resolve(r.stdout.trim());
  });
  return { free, pro, git };
}
const checkoutFree = (ref) => ({ uses: 'actions/checkout@v4', with: { repository: 'acme/free', path: 'free', ...(ref ? { ref } : {}) } });

test('Pro\'s own CI and its deploy check Free out at different refs: only the jobs that run count, no clash', async () => {
  assert.equal(typeof ci.shipSiblings, 'function');
  const { git } = freeAndPro();
  const workflows = [
    { path: '.github/workflows/ci.yml', doc: { on: { workflow_dispatch: {} }, jobs: { php: ubuntu({ steps: [{ id: 'freeref', run: 'echo ref=main >> "$GITHUB_OUTPUT"' }, checkoutFree('${{ steps.freeref.outputs.ref }}')] }), js: ubuntu({ steps: [checkoutFree('${{ steps.freeref.outputs.ref }}')] }) } } },
    { path: '.github/workflows/deploy.yml', doc: { on: { push: { tags: ['*'] }, workflow_dispatch: {} }, jobs: { build: ubuntu({ steps: [checkoutFree('feat/x')] }) } } },
  ];
  const groups = ci.runningGroups(workflows, { list: [{ workflow: '.github/workflows/ci.yml' }] });
  const v = await ci.shipSiblings({ git, siblingRepo: 'acme/free', headRef: 'feat/none', docs: workflows.map((w) => w.doc), names: workflows.map((w) => w.path), groups });
  assert.equal(v.length, 1);
  assert.deepEqual(v[0].tops.sort(), ['.github/workflows/ci.yml\0js', '.github/workflows/ci.yml\0php']);
  assert.match(v[0].from, /acme\/free@main [0-9a-f]{7} at free/);
});

test('two jobs that run and check the sibling out at different refs each get their own run commit, not a refusal', async () => {
  const { git, free } = freeAndPro();
  const workflows = [{ path: '.github/workflows/ci.yml', doc: { on: { workflow_dispatch: {} }, jobs: { a: ubuntu({ steps: [checkoutFree('main')] }), b: ubuntu({ steps: [checkoutFree('feat/x')] }), c: ubuntu() } } }];
  const groups = ci.runningGroups(workflows, { list: [{ workflow: '.github/workflows/ci.yml' }] });
  const v = await ci.shipSiblings({ git, siblingRepo: 'acme/free', headRef: 'feat/x', docs: workflows.map((w) => w.doc), names: workflows.map((w) => w.path), groups });
  assert.equal(v.length, 3, 'main, feat/x, and none for the job that checks out nothing');
  const treeOf = (top) => v.find((x) => x.tops.includes(top)).extra[0]?.tree;
  assert.equal(treeOf('.github/workflows/ci.yml\0a'), free.g('rev-parse', 'main^{tree}'));
  assert.equal(treeOf('.github/workflows/ci.yml\0b'), free.g('rev-parse', 'feat/x^{tree}'));
  assert.equal(treeOf('.github/workflows/ci.yml\0c'), undefined);
  // One job and what it needs still need one tree at one path.
  const clash = [{ path: '.github/workflows/ci.yml', doc: { on: { workflow_dispatch: {} }, jobs: { a: ubuntu({ needs: 'b', steps: [checkoutFree('main')] }), b: ubuntu({ steps: [checkoutFree('feat/x')] }) } } }];
  await assert.rejects(ci.shipSiblings({ git, siblingRepo: 'acme/free', headRef: 'x', docs: clash.map((w) => w.doc), names: clash.map((w) => w.path), groups: ci.runningGroups(clash, { list: [{ workflow: '.github/workflows/ci.yml' }] }) }), /at different refs/);
});

test('the line runs each job on the run commit made for its sibling', async () => {
  const RUN = 'c'.repeat(40), OTHER = 'd'.repeat(40);
  const l = line({ workflows: { '.github/workflows/ci.yml': { on: { workflow_dispatch: {} }, jobs: { a: ubuntu(), b: ubuntu() } } }, prCi: [{ workflow: '.github/workflows/ci.yml' }], runSha: RUN, runShaFor: { '.github/workflows/ci.yml\0a': RUN, '.github/workflows/ci.yml\0b': OTHER } });
  l.ci.ensure('o/r', 1, SHA); await settle();
  assert.deepEqual(Object.fromEntries(l.started.map((s) => [s.job, s.sha])), { a: RUN, b: OTHER });
});

// ---- 5. failing tests survive the log's tail

test('the failing tests the worker reads from the job\'s report are kept with the job and shown', async () => {
  assert.equal(typeof sandboxci.testsIn, 'function');
  const line1 = `miu-ci-tests ${JSON.stringify({ total: 1830, passed: 1826, failedCount: 4, failed: [{ file: 'tests-js/components/railItems.test.tsx', name: 'railItems > renders the plan', message: 'Error: boom' }] })}`;
  assert.equal(sandboxci.testsIn(`noise\n${line1}\n{"ok":false}`).failedCount, 4);
  assert.equal(sandboxci.testsIn('miu-ci-tests not json'), null);
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const c = ci.createCi({ dir, now: () => 1000, prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { js: ubuntu() } }) }] }),
    runJob: async () => ({ status: 1, out: 'tail only', tests: sandboxci.testsIn(line1), secrets: 'none' }), scrub: (t) => t.replace('boom', '[scrubbed]') });
  c.ensure('o/r', 1, SHA); await settle(); await settle();
  const v = c.view(c.get('o/r', 1, SHA));
  assert.equal(v.jobs[0].status, 'failed');
  assert.deepEqual(v.jobs[0].tests, { total: 1830, passed: 1826, failedCount: 4, failed: [{ file: 'tests-js/components/railItems.test.tsx', name: 'railItems > renders the plan', message: 'Error: [scrubbed]' }] });
});

// ---- 6. the CI section of the result comment

// Jobs whose worker said no CI secrets of Sandbox's own reached them, unless a test says otherwise.
// The worker's one result record (bin/miu-sandbox-ci, lib/sandboxci.mjs reportIn).
const resultIn = (stdout) => { const l = String(stdout).split('\n').filter((x) => x.startsWith('miu-ci-result v2 ')); assert.equal(l.length, 1, String(stdout).slice(0, 300)); return JSON.parse(l[0].slice(17)); };
const rec = (over) => ({ repo: 'WPDevelopers/xspeed', pr: 696, sha: '96684089'.padEnd(40, '0'), at: 1, state: 'ready', jobs: [], ...over, jobs: (over?.jobs ?? []).map((j) => ({ ...('secrets' in j ? {} : { secrets: 'none' }), classV: 3, ...j })) });
const ENTRIES = () => [
  { label: 'Free', repo: 'WPDevelopers/xspeed', pr: 696, sha: '96684089'.padEnd(40, '0'), rec: rec({ jobs: [
    { label: 'CI: JS — Vitest + tsc + Vite', status: 'failed', tests: { total: 1830, passed: 1826, failedCount: 4, failed: [{ file: 'tests-js/components/railItems.test.tsx', name: 'railItems > renders `x` @someone', message: 'Error: boom' }] } },
    { label: 'CI: php (8.3)', status: 'passed', tests: { total: 120, passed: 120, failedCount: 0, failed: [] } },
    { label: 'CI: php (7.4)', status: 'not_run', reason: 'a reason' },
  ] }) },
  { label: 'Pro', repo: 'WPDevelopers/xspeed-pro', pr: 246, sha: '1aa96aff'.padEnd(40, '0'), rec: rec({ repo: 'WPDevelopers/xspeed-pro', pr: 246, sha: '1aa96aff'.padEnd(40, '0'), jobs: [{ label: 'CI: js', status: 'running' }] }) },
  { label: 'Hub', repo: 'WPDevelopers/xspeed-hub', pr: 276, sha: '0b39e816'.padEnd(40, '0'), rec: null },
];

test('the comment\'s CI section: each linked pull request, each job, failing test names, the commit, and whether CI is still running', async () => {
  const { ciBlock, putCiBlock, CI_START, CI_END } = await cicomment();
  assert.equal(typeof ciBlock, 'function');
  const { text, pending } = ciBlock(ENTRIES());
  assert.equal(pending, true);
  assert.ok(text.startsWith(CI_START) && text.endsWith(CI_END));
  assert.match(text, /CI is still running\. This comment is updated when it finishes\./);
  assert.match(text, /\*\*Free #696\*\* at `9668408`: 1 passed, 1 failed, 1 not run/);
  assert.match(text, /❌ CI: JS — Vitest \+ tsc \+ Vite: failed, 4 of 1830 tests failed/);
  assert.match(text, /  - `railItems › renders  x  @\u200bsomeone` in tests-js\/components\/railItems\.test\.tsx\n    <details><summary>Message<\/summary>\n\n    ```text\n    Error: boom\n    ```\n    <\/details>/, 'a backtick in a name cannot end its code span');
  assert.match(text, /  - and 3 more/);
  assert.match(text, /✅ CI: php \(8\.3\): passed \(120 of 120 tests, 0 failed\)/);
  assert.match(text, /⚪ CI: php \(7\.4\): not run: a reason/);
  assert.match(text, /\*\*Pro #246\*\* at `1aa96af`: 1 running/);
  assert.match(text, /\*\*Hub #276\*\* at `0b39e81`: CI has not started yet\./);
  // Put in before the footer, then replaced in place.
  const body = '## Verdict\n\nstuff\n\n<sub>Tested by Miu at `abc`</sub>';
  const once = putCiBlock(body, text);
  assert.ok(once.indexOf(CI_START) < once.indexOf('<sub>Tested by Miu') && once.indexOf(CI_START) > once.indexOf('stuff'));
  const done = ciBlock([{ ...ENTRIES()[0] }]);
  assert.equal(done.pending, false);
  const twice = putCiBlock(once, done.text);
  assert.equal(twice.split(CI_START).length, 2, 'one section, replaced');
  assert.doesNotMatch(twice, /still running/);
});

test('a comment posted while CI runs is edited in place when CI finishes, never posted again', async () => {
  const { ciBlock, putCiBlock, savePending, sweepCiComments, CI_WAIT_MS } = await cicomment();
  assert.equal(typeof sweepCiComments, 'function');
  const dir = fs.mkdtempSync(path.join(tmp, 'pending-'));
  const members = [{ label: 'Free', repo: 'o/free', pr: 1, sha: SHA }, { label: 'Hub', repo: 'o/hub', pr: 2, sha: SHA }];
  const recs = new Map([['o/free#1', rec({ repo: 'o/free', pr: 1, sha: SHA, jobs: [{ label: 'js', status: 'running' }] })], ['o/hub#2', rec({ repo: 'o/hub', pr: 2, sha: SHA, jobs: [{ label: 'hub', status: 'passed' }] })]]);
  const lookup = (r, n) => recs.get(`${r}#${n}`) ?? null;
  const first = ciBlock(members.map((m) => ({ ...m, rec: lookup(m.repo, m.pr) })));
  assert.equal(first.pending, true);
  const bodies = new Map([[11, putCiBlock('## Free verdict\n\n<sub>Tested by Miu</sub>', first.text)], [22, putCiBlock('## Hub verdict\n\n<sub>Tested by Miu</sub>', first.text)]]);
  const calls = [];
  const rest = async (method, p, opts = {}) => {
    calls.push([method, p, opts.token ?? null, opts.fallback ?? null]);
    const id = Number(p.split('/').pop());
    if (method === 'GET') return { body: bodies.get(id), user: { login: id === 22 ? 'person' : 'miu[bot]' } };
    if (method === 'PATCH') { bodies.set(id, opts.body.body); return {}; }
    throw new Error(`no ${method} here`);
  };
  savePending(dir, 'xspeed-1-1', { members, text: first.text, comments: [{ repo: 'o/free', id: 11, fallback: false }, { repo: 'o/hub', id: 22, fallback: true }], now: 1000 });
  const collaborator = () => ({ login: 'Person', token: 'collab-token' });
  assert.equal(await sweepCiComments({ dir, lookup, rest, collaborator, now: 2000 }), 0, 'nothing new: nothing edited');
  assert.equal(calls.length, 0);
  recs.get('o/free#1').jobs[0] = { label: 'js', status: 'failed', secrets: 'none', classV: 3, tests: { total: 3, passed: 2, failedCount: 1, failed: [{ name: 'adds up' }] } };
  assert.equal(await sweepCiComments({ dir, lookup, rest, collaborator, now: 3000 }), 2);
  assert.ok(calls.every(([m]) => m === 'GET' || m === 'PATCH'), 'never a POST');
  assert.deepEqual(calls.filter(([m]) => m === 'PATCH').map(([, p, token, fallback]) => [p, token, fallback]), [['repos/o/free/issues/comments/11', null, false], ['repos/o/hub/issues/comments/22', 'collab-token', null]], 'each edited by its author');
  for (const b of bodies.values()) { assert.match(b, /`adds up`/); assert.doesNotMatch(b, /still running/); assert.equal(b.split('<!-- miu-ci -->').length, 2); }
  assert.deepEqual(fs.readdirSync(dir), [], 'done: nothing left to wait for');

  // A comment a later round folded is left alone; one that waited too long says so once.
  calls.length = 0;
  bodies.set(11, `${putCiBlock('old', first.text)}\n<!-- miu-superseded -->`);
  recs.get('o/free#1').jobs[0] = { label: 'js', status: 'queued' };
  savePending(dir, 'xspeed-1-2', { members, text: 'older', comments: [{ repo: 'o/free', id: 11 }, { repo: 'o/hub', id: 22 }], now: 1000 });
  await sweepCiComments({ dir, lookup, rest, collaborator, now: 1000 + CI_WAIT_MS + 1 });
  assert.deepEqual(calls.filter(([m]) => m === 'PATCH').map(([, p]) => p), ['repos/o/hub/issues/comments/22']);
  assert.match(bodies.get(22), /CI did not finish within 4 hours/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a report posted as a review gets its CI section through the review, beside a comment with the same number', async () => {
  const { ciBlock, putCiBlock, savePending, sweepCiComments } = await cicomment();
  const { ciTargets } = await import('../lib/publish.mjs');
  const dir = fs.mkdtempSync(path.join(tmp, 'pending-'));
  const members = [{ label: 'Free', repo: 'o/free', pr: 1, sha: SHA }];
  const now = rec({ repo: 'o/free', pr: 1, sha: SHA, jobs: [{ label: 'js', status: 'running' }] });
  const first = ciBlock([{ ...members[0], rec: now }]);
  const body = putCiBlock('## Verdict\n\n<sub>Tested by Miu</sub>', first.text);
  const calls = [];
  const rest = async (method, p) => { calls.push(`${method} ${p}`); return { body, user: { login: 'miu[bot]' } }; };
  const comments = ciTargets([{ repo: 'o/free', url: 'https://github.com/o/free/pull/1#pullrequestreview-11' }, { repo: 'o/free', url: 'https://github.com/o/free/pull/1#issuecomment-11' }, { repo: 'o/free', url: null }], true);
  assert.deepEqual(comments, [{ repo: 'o/free', id: 11, fallback: true, kind: 'review', pr: 1 }, { repo: 'o/free', id: 11, fallback: true }]);
  savePending(dir, 'free-1-1', { members, text: first.text, comments: [comments[0]], now: 1000 });
  savePending(dir, 'free-1-2', { members, text: first.text, comments: [comments[1]], now: 1000 });
  assert.equal(fs.readdirSync(dir).length, 2, 'a review and a comment with one number are not the same report');
  now.jobs[0] = { label: 'js', status: 'passed' };
  assert.equal(await sweepCiComments({ dir, lookup: () => now, rest, collaborator: () => null, now: 2000 }), 2);
  assert.deepEqual(calls, ['GET repos/o/free/pulls/1/reviews/11', 'PUT repos/o/free/pulls/1/reviews/11', 'GET repos/o/free/issues/comments/11', 'PATCH repos/o/free/issues/comments/11']);
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ---- the worker: never a deploy, node for container jobs, the job's test reports

const script = (file, body) => fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
const SELF = `${process.getuid()}:${process.getgid()}`;
const git = (dir, ...args) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
function prRepo(files) {
  const dir = fs.mkdtempSync(path.join(tmp, 'repo-'));
  for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x');
  return dir;
}
// The real worker with a stand-in `sb` (it keeps the workflow it was given and
// can play the job writing its reports) and a stand-in `docker`.
// Root's stamp for the CI network (bin/miu-ci-net) names the network the stand-in docker reports.
const NET_ID = 'f00dfeed'.repeat(8);
// The CI lock files root makes, the live marks' folder and the drain's stamp.
// A run taken up that started after this release's drain: its class stands.
const afterDrain = () => ({ startedAt: Date.now(), lockDir: lockEnv().MIU_CI_LOCK_DIR });
function lockEnv(dir = fs.mkdtempSync(path.join(tmp, 'lock-'))) {
  for (const f of ['ci.lock', 'ci.lock.gate']) fs.writeFileSync(path.join(dir, f), '', { mode: 0o644 });
  sandboxci.enableCiText(dir, undefined, 0);
  return { MIU_CI_LOCK_DIR: dir, MIU_CI_LOCK: path.join(dir, 'ci.lock') };
}
function server({ help = '', docker = 'exit 0', plan = '{"jobs":[{"id":"a","cells":[{"matrix":{}}]}]}', cells = '[{"label":"a","status":"passed","exit_code":0,"output":"[t/a]   🏁  Job succeeded"}]', job = '' } = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const bin = fs.mkdtempSync(path.join(tmp, 'bin-'));
  const sb = path.join(home, 'sandbox/sb-src/sb');
  fs.mkdirSync(path.dirname(sb), { recursive: true });
  script(sb, `if [ "$2" = plan ]; then echo '${plan}'; exit 0; fi\nif [ "$3" = --help ]; then echo '${help}'; exit 0; fi\nprintf '%s\\n' "$@" > "${home}/argv"\ncp "$3" "${home}/workflow"\nproject="$6"\n${job}\necho '{"ok":true,"cells":${cells}}'`);
  script(path.join(bin, 'sudo'), 'shift 4\nexec "$@"');
  // No gh login on this account (the worker's host check), unless a test gives one.
  script(path.join(bin, 'gh'), 'exit 1');
  script(path.join(bin, 'timeout'), 'shift 3\nexec "$@"');
  script(path.join(bin, 'docker'), `printf '%s\\n' "$*" >> "${bin}/docker-calls"\nif [ "$1 $2" = "network inspect" ]; then echo ${NET_ID}; exit 0; fi\n${docker}`);
  const stamp = path.join(fs.mkdtempSync(path.join(tmp, 'net-')), 'ok');
  fs.writeFileSync(stamp, `${NET_ID}\n`);
  script(path.join(bin, 'curl'), 'cat > /dev/null');
  const names = path.join(fs.mkdtempSync(path.join(tmp, 'names-')), 'ci-secret-names');
  fs.writeFileSync(names, '');
  const node = path.join(home, 'node');
  fs.writeFileSync(node, '#!/bin/true\n');
  return {
    bin,
    env: { ...process.env, ...lockEnv(), HOME: home, PATH: `${bin}:${process.env.PATH}`, MIU_SANDBOX_USER: 'ubuntu', MIU_SANDBOX_WORKER: WORKER, TMPDIR: fs.mkdtempSync(path.join(tmp, 'run-')), MIU_CI_SLOTS_DIR: fs.mkdtempSync(path.join(tmp, 'slots-')), MIU_CI_FREE_MEM_GB: '20', MIU_CI_MIRRORS_CONF: path.join(tmp, 'no-keys'), MIU_CI_APPLY_LOCKS: path.join(tmp, 'no.lock'), MIU_CI_RUNNER_UID: String(process.getuid()), MIU_CI_SECRET_NAMES: names, MIU_CI_SECRET_NAMES_OWNER: SELF, MIU_CI_NODE_BIN: node, MIU_CI_NET_STAMP: stamp, MIU_CI_NET_STAMP_OWNER: String(process.getuid()) },
    node,
    ran: () => fs.existsSync(path.join(home, 'workflow')),
    argv: () => fs.readFileSync(path.join(home, 'argv'), 'utf8').trim().split('\n'),
    workflow: () => fs.readFileSync(path.join(home, 'workflow'), 'utf8'),
    docker: () => { try { return fs.readFileSync(path.join(bin, 'docker-calls'), 'utf8'); } catch { return ''; } },
  };
}
const check = (workflow = '.github/workflows/test.yml', job = 'a', matrix) => ({ label: 'CI', sandbox_ci: { workflow, job, ...(matrix ? { matrix } : {}) } });

test('the worker refuses a deploy, release or notification workflow or job, whatever Miu\'s account sends it', needsYaml, async () => {
  const wf = (jobs) => `on: workflow_dispatch\njobs:\n${jobs}`;
  const cases = [
    ['.github/workflows/deploy.yml', 'a', wf('  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n'), /deploy\.yml: it is a deploy, release or notification workflow, which Miu never runs/],
    ['.github/workflows/release-tag.yml', 'a', wf('  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n'), /never runs/],
    ['.github/workflows/test.yml', 'a', `name: Slack release\n${wf('  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n')}`, /never runs/],
    ['.github/workflows/test.yml', 'deploy', wf('  deploy:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n'), /job deploy is named for a deploy/],
    ['.github/workflows/test.yml', 'a', wf('  a:\n    name: Publish the zip\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n'), /job a is named for a deploy/],
    ['.github/workflows/test.yml', 'a', wf('  a:\n    runs-on: ubuntu-latest\n    needs: tag\n    steps: [{ run: id }]\n  tag:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n'), /job tag is named for a deploy/],
    ['.github/workflows/test.yml', 'a', wf('  a:\n    runs-on: ubuntu-latest\n    environment: production\n    steps: [{ run: id }]\n'), /job a deploys to an environment/],
  ];
  for (const [file, job, text, why] of cases) {
    const s = server();
    const r = await sandboxci.runSandboxCi(check(file, job), prRepo({ [file]: text }), s.env);
    assert.match(r.notRun ?? '', why, `${file} ${job}`);
    assert.equal(s.ran(), false, `${file} ${job}: Sandbox never ran`);
  }
});

const PHP = 'on: workflow_dispatch\njobs:\n  php:\n    runs-on: ubuntu-22.04\n    container:\n      image: php:${{ matrix.php }}-cli\n    strategy:\n      matrix:\n        php: ["7.4", "8.3"]\n    steps:\n      - uses: actions/checkout@v4\n      - run: vendor/bin/phpunit --testsuite unit --log-junit /tmp/phpunit.xml\n';
const plan83 = '{"jobs":[{"id":"php","cells":[{"matrix":{"php":"7.4"}},{"matrix":{"php":"8.3"}}]}]}';

test('a container job whose image has no node gets this server\'s node, read only, and the CI caps; one with node keeps its own', needsYaml, async () => {
  const yaml = (t) => JSON.parse(spawnSync('python3', ['-c', 'import json,sys,yaml; print(json.dumps(yaml.safe_load(sys.stdin)))'], { input: t, encoding: 'utf8' }).stdout);
  // `docker run ... command -v node` exits 1: no node in the image.
  const none = server({ plan: plan83, docker: 'case "$1" in run) exit 3;; esac; exit 0' });
  const r = await sandboxci.runSandboxCi(check('.github/workflows/test.yml', 'php', { php: '8.3' }), prRepo({ '.github/workflows/test.yml': PHP }), none.env);
  assert.equal(r.status, 0, JSON.stringify(r));
  assert.match(none.docker(), /run --rm .*--entrypoint sh php:8\.3-cli -c command -v node >\/dev\/null 2>&1 && exit 0; exit 3/);
  const c = yaml(none.workflow()).jobs.php.container;
  assert.equal(c.image, 'php:${{ matrix.php }}-cli', 'the image stays as the workflow wrote it');
  assert.equal(c.options, `--memory=2g --memory-swap=2g --cpus=2 --cgroup-parent=miu-ci.slice --volume=${none.node}:/usr/local/bin/node:ro`);
  // The probe is named for this run, capped, and removed after.
  assert.match(none.docker(), /run --rm --name miu-probe-miu-ci\.\w+ --pull=missing --network=none --memory=256m --cpus=0\.5 --pids-limit=64 /);
  assert.match(none.docker(), /^rm -f miu-probe-miu-ci\.\w+$/m);
  assert.match(r.log, /^Note: php:8\.3-cli has no node, so Miu gave job php this server's node/);
  assert.match(none.workflow(), /^'on': workflow_dispatch$/m, '`on` stays the trigger key, not YAML 1.1\'s true');

  const has = server({ plan: plan83 });
  await sandboxci.runSandboxCi(check('.github/workflows/test.yml', 'php', { php: '8.3' }), prRepo({ '.github/workflows/test.yml': PHP }), has.env);
  assert.equal(yaml(has.workflow()).jobs.php.container.options, '--memory=2g --memory-swap=2g --cpus=2 --cgroup-parent=miu-ci.slice');
});

const VITEST = 'on: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-22.04\n    steps:\n      - run: npm ci\n      - run: npm test -- --run --reporter=json --outputFile=/tmp/vitest.json\n      - run: npm run junit -- --junitxml=out/j.xml\n        working-directory: app\n';
// What the added last step does in the job: copy the reports into the workspace.
const writes = (files) => Object.entries(files).map(([f, t]) => `mkdir -p "$project/.miu-ci-reports"; printf '%s' '${t.replace(/'/g, "'\\''")}' > "$project/.miu-ci-reports/${f}"`).join('\n');

test('the job\'s own test reports come back as its failing tests, so they survive the log\'s tail', needsYaml, async () => {
  const report = JSON.stringify({ numTotalTests: 1830, numPassedTests: 1826, testResults: [
    { name: '__ROOT__/tests-js/components/railItems.test.tsx', status: 'failed', assertionResults: [{ fullName: 'railItems > renders the plan', status: 'failed', failureMessages: ['\u001b[31mError: boom\u001b[39m\n    at x'] }, { fullName: 'ok one', status: 'passed' }] },
    { name: '__ROOT__/tests-js/broken.test.ts', status: 'failed', message: 'SyntaxError: nope', assertionResults: [] },
  ] });
  const junit = '<testsuites><testsuite><testcase classname="Free\\PlanTest" name="test_items" file="tests/PlanTest.php"><failure message="Failed asserting that false is true."/></testcase><testcase name="ok"/></testsuite></testsuites>';
  const s = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a]   ❌  Failure - Main Vitest\\n[t/a] 🏁  Job failed"}]', job: `${writes({ '0.json': report, '1.xml': junit })}\nsed -i "s#__ROOT__#$project#g" "$project/.miu-ci-reports/0.json"` });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), s.env);
  assert.equal(r.status, 1, JSON.stringify(r));
  const wf = s.workflow();
  assert.match(wf, /name: 'Miu-[0-9a-f]{12}: keep the test reports'/);
  assert.match(wf, /cp "\/tmp\/vitest\.json" "\$d\/0\.json"/);
  assert.match(wf, /cp "\$GITHUB_WORKSPACE\/app\/out\/j\.xml" "\$d\/1\.xml"/);
  // The file that failed to load is listed, and counted on its own line, not as a failed test.
  // The JSON report gives no failure count and lists 2 of its 1830 tests, so its count is unknown.
  assert.deepEqual(r.tests, { total: 1832, passed: 1827, failedCount: null, loadErrors: 1, failed: [
    { file: 'tests-js/components/railItems.test.tsx', name: 'railItems > renders the plan', message: 'Error: boom' },
    { file: 'tests-js/broken.test.ts', name: '(the test file failed to run)', message: 'SyntaxError: nope', load: true },
    { file: 'tests/PlanTest.php', name: 'Free\\PlanTest::test_items', message: 'Failed asserting that false is true.' },
  ] });
});

test('a report the job made into a link, or XML with entities, is not read', needsYaml, async () => {
  const secret = path.join(tmp, 'sandbox-secret.json');
  fs.writeFileSync(secret, JSON.stringify({ numTotalTests: 1, testResults: [{ name: 'SECRET', status: 'failed', assertionResults: [] }] }));
  const link = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]', job: `mkdir -p "$project/.miu-ci-reports"; ln -s "${secret}" "$project/.miu-ci-reports/0.json"\nprintf '%s' '<!DOCTYPE x [<!ENTITY a "b">]><testsuite><testcase name="&a;"><failure/></testcase></testsuite>' > "$project/.miu-ci-reports/1.xml"` });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), link.env);
  assert.equal(r.status, 1);
  assert.equal(r.tests, undefined);
  const dirLink = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]', job: `mkdir -p "${tmp}/elsewhere"; cp "${secret}" "${tmp}/elsewhere/0.json"; ln -s "${tmp}/elsewhere" "$project/.miu-ci-reports"` });
  assert.equal((await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), dirLink.env)).tests, undefined);
});

// ---- review fixes

test('names that only start with a never-run word, or hide it in camelCase, are refused too', () => {
  for (const n of ['deployment', 'deploys', 'releases', 'prerelease', 'deploy2', 'autodeploy', 'DeployToProd', 'tags', 'closeIssues']) assert.ok(ci.NEVER_RUN.test(n), n);
  for (const n of ['ci', 'unit', 'stage', 'tagline', 'Hub (server)', 'Security suite', 'App (SPA)', 'Dist — build + inspect the Pro zip', 'PHP — PHPUnit (PHP 8.3)', 'JS — Vitest + tsc + Vite']) assert.equal(ci.NEVER_RUN.test(n), false, n);
  assert.match(ci.prCiProblem([{ workflow: '.github/workflows/deployment.yml' }]) ?? '', /never runs/);
});

test('the worker refuses deployment-like names and release events too', needsYaml, async () => {
  const wf = 'on: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n  autoDeploy:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n';
  for (const [file, job, event, why] of [['.github/workflows/deployment.yml', 'a', undefined, /never runs/], ['.github/workflows/test.yml', 'autoDeploy', undefined, /job autoDeploy is named/], ['.github/workflows/test.yml', 'a', 'release', /never plays the release event/]]) {
    const s = server();
    const r = await sandboxci.runSandboxCi({ label: 'CI', sandbox_ci: { workflow: file, job, ...(event ? { event } : {}) } }, prRepo({ [file]: wf }), s.env);
    assert.match(r.notRun ?? '', why, `${file} ${job} ${event}`);
    assert.equal(s.ran(), false);
  }
});

test('what the worker adds to the workflow leaves the job\'s checkout clean', needsYaml, async () => {
  const s = server({ plan: plan83, job: 'git -C "$project" status --porcelain > "$HOME/status"' });
  await sandboxci.runSandboxCi(check('.github/workflows/test.yml', 'php', { php: '8.3' }), prRepo({ '.github/workflows/test.yml': PHP }), s.env);
  assert.match(s.workflow(), /--cgroup-parent=miu-ci\.slice/, 'the workflow was changed');
  assert.equal(fs.readFileSync(path.join(s.env.HOME, 'status'), 'utf8'), '', 'git status sees nothing');
});

test('text from the pull request\'s run cannot plant Miu\'s markers or mentions in the comment', async () => {
  const { ciBlock, putCiBlock, CI_START, CI_END } = await cicomment();
  const evil = '<!-- miu-sha=abc --> <!-- /miu-ci --> <!-- miu-superseded --> @owner';
  const { text } = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [{ label: evil, status: 'not_run', reason: evil }, { label: 'js', status: 'failed', tests: { failedCount: 1, failed: [{ name: evil, file: evil, message: evil }] } }] }) }]);
  assert.equal(text.split('<!--').length, 3, 'only the section\'s own two markers');
  assert.doesNotMatch(text, /@owner/);
  const again = putCiBlock(putCiBlock('a\n<sub>Tested by Miu</sub>', text), text);
  assert.equal(again.split(CI_START).length, 2);
  assert.equal(again.split(CI_END).length, 2);
});

test('the CI section stays small enough to edit into any comment', async () => {
  const { ciBlock, CI_MAX } = await cicomment();
  const failed = Array.from({ length: 50 }, (_, i) => ({ name: `test ${i} ${'x'.repeat(280)}`, file: 'f'.repeat(190), message: 'm'.repeat(290) }));
  const jobs = Array.from({ length: 24 }, (_, i) => ({ label: `job ${i}`, status: 'failed', tests: { total: 99, passed: 49, failedCount: 50, failed } }));
  const entries = ['a', 'b', 'c'].map((r, k) => ({ label: r, repo: `o/${r}`, pr: k + 1, sha: SHA, rec: rec({ repo: `o/${r}`, pr: k + 1, sha: SHA, jobs }) }));
  const { text } = ciBlock(entries);
  assert.ok(text.length <= CI_MAX, String(text.length));
  assert.ok(text.endsWith('<!-- /miu-ci -->'));
  const { commentWithFullReport } = await import('../lib/publish.mjs');
  assert.ok(commentWithFullReport('c', 'x'.repeat(100000), null, CI_MAX).length + CI_MAX < 65536);
});

test('a deleted comment is not waited for; a rerun\'s file takes over the comment it edits', async () => {
  const { savePending, sweepCiComments } = await cicomment();
  const dir = fs.mkdtempSync(path.join(tmp, 'pending-'));
  const members = [{ label: 'Free', repo: 'o/free', pr: 1, sha: SHA }];
  const done = rec({ repo: 'o/free', pr: 1, sha: SHA, jobs: [{ label: 'js', status: 'passed' }] });
  savePending(dir, 'run-1', { members, text: 'x', comments: [{ repo: 'o/free', id: 11 }, { repo: 'o/free', id: 12 }], now: 1000 });
  savePending(dir, 'run-2', { members, text: 'x', comments: [{ repo: 'o/free', id: 11 }], now: 1000 });
  const p1 = JSON.parse(fs.readFileSync(path.join(dir, 'run-1.json'), 'utf8'));
  assert.deepEqual(p1.comments.map((c) => c.id), [12], 'comment 11 is run-2\'s now');
  const rest = async (method) => { if (method === 'GET') throw new Error('GitHub GET repos/o/free/issues/comments/12: HTTP 404 Not Found'); return {}; };
  await sweepCiComments({ dir, lookup: () => done, rest: async (m, p) => (p.endsWith('/12') ? rest(m) : m === 'GET' ? { body: '<!-- miu-ci -->x<!-- /miu-ci -->', user: { login: 'b' } } : {}), collaborator: () => null, now: 2000 });
  assert.deepEqual(fs.readdirSync(dir), [], 'both done: one edited, one gone');
});

// ---- the orchestrator's scope addition (2026-11-18): stale records, whole logs, git in a container job

test('an open pull request whose CI an older worker made runs again at its current head, one at a time, and then not again', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const OLD = 'b'.repeat(40), NEW = 'e'.repeat(40);
  // The two 11-15 failures: Sandbox's old blocking-id format, and Pro's sibling checkout with no token.
  fs.writeFileSync(path.join(dir, `xspeed-208-${OLD.slice(0, 12)}.json`), JSON.stringify({ key: `xspeed-208-${OLD.slice(0, 12)}`, repo: 'o/xspeed', pr: 208, sha: OLD, at: 100, rules: 6, state: 'ready', jobs: [{ n: 0, label: 'CI: js', status: 'not_run', reason: 'Sandbox refused this workflow: , ' }] }));
  fs.writeFileSync(path.join(dir, `xspeed-pro-30-${OLD.slice(0, 12)}.json`), JSON.stringify({ key: `xspeed-pro-30-${OLD.slice(0, 12)}`, repo: 'o/xspeed-pro', pr: 30, sha: OLD, at: 200, rules: 6, state: 'ready', jobs: [{ n: 0, label: 'CI: php', status: 'failed', reason: null, hasLog: true }] }));
  const started = [];
  let busy = false;
  const c = ci.createCi({ dir, now: () => 1000, parallel: () => 1, prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { a: ubuntu() } }) }] }),
    runJob: (check, d, sha) => new Promise((resolve) => { started.push(sha); busy = true; setTimeout(() => { busy = false; resolve({ status: 0, out: '' }); }, 5); }) });
  assert.equal(typeof c.refreshStale, 'function');
  const open = [{ repo: 'o/xspeed', number: 208, headRefOid: NEW }, { repo: 'o/xspeed-pro', number: 30, headRefOid: NEW }, { repo: 'o/xspeed', number: 999, headRefOid: NEW }];
  assert.deepEqual(c.refreshStale(open, { max: 1, room: 1 }), ['o/xspeed#208'], 'the oldest first, one at a time');
  assert.deepEqual(c.refreshStale(open, { max: 1, room: 1 }), [], 'not while one is being read');
  await settle(); await settle();
  assert.equal(busy, false);
  assert.deepEqual(c.refreshStale(open, { max: 1, room: 1 }), ['o/xspeed-pro#30']);
  await settle(); await settle();
  assert.deepEqual(started, [NEW, NEW], 'each at its current head');
  assert.equal(c.get('o/xspeed', 208, NEW).worker, ci.CI_WORKER);
  assert.deepEqual(c.refreshStale(open, { max: 5, room: 5 }), [], 'current now: not again, and a PR that never had CI is left to the queue');
});

test('the worker asks Sandbox for each job\'s whole output when Sandbox can keep it', needsYaml, async () => {
  const yes = server({ help: '  --output-limit BYTES   keep this much of each output (0: all)' });
  await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': 'on: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n' }), yes.env);
  const argv = yes.argv();
  assert.equal(argv[argv.indexOf('--output-limit') + 1], '2097152');
  const old = server({ help: '  --timeout SECONDS' });
  await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': 'on: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: id }]\n' }), old.env);
  assert.equal(old.argv().includes('--output-limit'), false, 'an older Sandbox would refuse it');
});

test('a container job trusts its workspace for git first, as actions/checkout does on GitHub', needsYaml, async () => {
  const s = server({ plan: plan83 });
  await sandboxci.runSandboxCi(check('.github/workflows/test.yml', 'php', { php: '8.3' }), prRepo({ '.github/workflows/test.yml': PHP }), s.env);
  const steps = JSON.parse(spawnSync('python3', ['-c', 'import json,sys,yaml; print(json.dumps(yaml.safe_load(sys.stdin)))'], { input: s.workflow(), encoding: 'utf8' }).stdout).jobs.php.steps;
  assert.match(steps[0].name, /^Miu-[0-9a-f]{12}: trust the workspace for git$/);
  assert.equal(steps[0].shell, 'sh');
  // What the step does, in a shell like the container's.
  const home = fs.mkdtempSync(path.join(tmp, 'gh-'));
  spawnSync('sh', ['-c', steps[0].run], { env: { ...process.env, HOME: home, GITHUB_WORKSPACE: '/tmp/miu-ci.abc' } });
  assert.equal(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8'), '[safe]\n\tdirectory = /tmp/miu-ci.abc\n');
  assert.equal(steps[1].uses, 'actions/checkout@v4', 'then the job as it was');
});

// ---- the CI report reads like a failure, not a name (Free #831 and Pro #315, 2026-11-30)
// Fixtures: test/fixtures/ci-report. The JUnit files are what PHPUnit 9.6 writes
// for the failures each run of #831 printed (Miu keeps the log, not the report);
// the Pro log is #315's PHP 8.3 job, cut to its failing step.
const FIX = fileURLToPath(new URL('./fixtures/ci-report/', import.meta.url));
const fixture = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const phpJob = (php, extra) => ({ label: `CI: php (${php})`, workflow: '.github/workflows/ci.yml', job: 'php', matrix: { php }, status: 'failed', ...extra });
async function junitTests(xml) {
  const s = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a]   ❌  Failure - Main PHPUnit (unit suite)\\n[t/a] 🏁  Job failed"}]', job: `${writes({ '0.xml': xml })}\nsed -i.bak "s#__ROOT__#$project#g" "$project/.miu-ci-reports/0.xml"` });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), s.env);
  assert.equal(r.status, 1, JSON.stringify(r));
  return r.tests;
}

test('a PHPUnit failure shows its assertion and where it failed, not the test\'s name again', needsYaml, async () => {
  const t83 = await junitTests(fixture('xspeed-831-php83.junit.xml'));
  assert.equal(t83.failedCount, 1);
  const [f] = t83.failed;
  assert.equal(f.file, 'tests/Unit/PurgeAssetsInvalidatesPagesTest.php');
  assert.equal(f.at, 'tests/Unit/PurgeAssetsInvalidatesPagesTest.php:294');
  assert.match(f.message, /^Failed asserting that file "\/tmp\/xspeed-tests-\w+\/xspeed-tests\/wp-content\/cache\/xspeed\/example\.test\/71860c77c6745379b0d44304d66b6a13\.html" exists\.$/);
  assert.doesNotMatch(f.message, /::test_/, 'PHPUnit\'s first body line, the name, is not the message');
  const t74 = await junitTests(fixture('xspeed-831-php74.junit.xml'));
  assert.equal(t74.failed.length, 8);
  assert.equal(t74.failed[0].message, 'Failed asserting that 0.0 is greater than 40.');
  assert.equal(t74.failed[0].at, 'tests/Unit/Modules/CloudflareEdgeRulesModuleTest.php:1911', 'phpvfscomposer:// frames are not the test\'s');
  assert.equal(t74.failed[1].message, 'Reads before the floor is known sent more than the counter read.\nFailed asserting that 0 is identical to 1.', 'the test\'s own one-line message, then PHPUnit\'s');
  const t85 = await junitTests(fixture('xspeed-831-php85.junit.xml'));
  assert.equal(t85.failed[0].message, 'Failed asserting that null is of type "array".', 'a dump before the assertion is left out');
  assert.equal(t85.failed[0].at, 'tests/Unit/ObjectCacheTopologyTest.php:601');
});

test('an expected/actual diff and Vitest\'s and Jest\'s JUnit come through the same way', needsYaml, async () => {
  const x = (body, attr = '') => `<testcase name="test_x" class="A\\BTest" classname="A.BTest" file="__ROOT__/tests/BTest.php"><failure${attr ? ` message="${attr}"` : ''} type="T">${body}</failure></testcase>`;
  const xml = `<testsuites><testsuite>${[
    x("A\\BTest::test_x\nFailed asserting that two strings are identical.\n--- Expected\n+++ Actual\n@@ @@\n-'cached'\n+'bypass'\n\n__ROOT__/tests/BTest.php:41\n"),
    '<testcase classname="tests-js/nav.test.ts" name="nav &gt; opens the panel" time="0.01"><failure message="expected 1 to be 2 // Object.is equality" type="AssertionError">AssertionError: expected 1 to be 2 // Object.is equality\n\n- Expected\n+ Received\n\n- 2\n+ 1\n\n ❯ tests-js/nav.test.ts:12:5\n</failure></testcase>',
    '<testcase classname="t" name="adds" time="0.01"><failure message="Error: expect(received).toBe(expected)">Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 2\nReceived: 1\n    at Object.&lt;anonymous&gt; (__ROOT__/src/add.test.js:5:13)\n    at __ROOT__/node_modules/jest-circus/build/x.js:1:1</failure></testcase>',
  ].join('')}</testsuite></testsuites>`;
  const t = await junitTests(xml);
  assert.deepEqual(t.failed.map((f) => [f.message, f.at]), [
    ["Failed asserting that two strings are identical.\n-'cached'\n+'bypass'", 'tests/BTest.php:41'],
    ['AssertionError: expected 1 to be 2 // Object.is equality\n- 2\n+ 1', 'tests-js/nav.test.ts:12'],
    ['Error: expect(received).toBe(expected) // Object.is equality\nExpected: 2\nReceived: 1', 'src/add.test.js:5'],
  ]);
});

test('the same failing test across the PHP matrix is listed once, with the versions it failed on', async () => {
  const { ciBlock } = await cicomment();
  const purge = { file: 'tests/Unit/PurgeAssetsInvalidatesPagesTest.php', name: 'XSpeed.Tests.Unit.PurgeAssetsInvalidatesPagesTest::test_purges_under_an_unsearchable_parent_of_the_cache_roots_are_incomplete', message: 'Failed asserting that file "/tmp/xspeed-tests-1536c73afc52/x.html" exists.', at: 'tests/Unit/PurgeAssetsInvalidatesPagesTest.php:294' };
  const floor = { file: 'tests/Unit/ObjectCacheDeferredGenerationTest.php', name: 'XSpeed.Tests.Unit.ObjectCacheDeferredGenerationTest::test_a_write_before_alloptions_reads_the_floor_from_the_database', message: 'Failed asserting that false is true.', at: 'tests/Unit/ObjectCacheDeferredGenerationTest.php:122' };
  const jobs = [
    phpJob('7.4', { tests: { total: 8415, passed: 8329, failedCount: 2, failed: [floor, { ...purge, message: 'Failed asserting that file "/tmp/xspeed-tests-aacc0c6f1565/x.html" exists.' }] } }),
    phpJob('8.3', { tests: { total: 8415, passed: 8351, failedCount: 1, failed: [purge] } }),
    phpJob('8.5', { tests: { total: 8415, passed: 8349, failedCount: 1, failed: [purge] } }),
    { label: 'CI: JS — Vitest + tsc + Vite', workflow: '.github/workflows/ci.yml', job: 'js', matrix: null, status: 'passed', tests: { total: 849, passed: 849, failedCount: 0, failed: [] } },
  ];
  const { text } = ciBlock([{ label: 'Free', repo: 'WPDevelopers/xspeed', pr: 831, sha: SHA, rec: rec({ pr: 831, sha: SHA, jobs }) }]);
  assert.equal(text.split('PurgeAssetsInvalidatesPagesTest::test_purges').length, 2, text);
  assert.match(text, /^- ❌ CI: php \(7\.4\): failed, 2 of 8415 tests failed, 8329 passed\n- ❌ CI: php \(8\.3\): failed, 1 of 8415 tests failed, 8351 passed\n- ❌ CI: php \(8\.5\): failed, 1 of 8415 tests failed, 8349 passed\n- ✅ CI: JS — Vitest \+ tsc \+ Vite: passed \(849 of 849 tests, 0 failed\)\n- Failing tests, CI: php \(7\.4, 8\.3, 8\.5\):\n  - `PurgeAssetsInvalidatesPagesTest::test_purges_under_an_unsearchable_parent_of_the_cache_roots_are_incomplete` in tests\/Unit\/PurgeAssetsInvalidatesPagesTest\.php:294 \(php 7\.4, 8\.3, 8\.5\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    Failed asserting that file "\/tmp\/\*\/x\.html" exists\.\n    ```\n    <\/details>\n  - `ObjectCacheDeferredGenerationTest::test_a_write_before_alloptions_reads_the_floor_from_the_database` in tests\/Unit\/ObjectCacheDeferredGenerationTest\.php:122 \(php 7\.4\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    Failed asserting that false is true\.\n    ```\n    <\/details>$/m);
  assert.doesNotMatch(text, /XSpeed\.Tests/);
});

test('a failed job with no test report says which step failed and why, from its log', async () => {
  assert.equal(typeof sandboxci.failureIn, 'function');
  const pro = sandboxci.failureIn(fixture('xspeed-pro-315-php83.act.txt'));
  assert.deepEqual(pro, { step: 'PHPUnit (unit suite)', exit: 2, lines: [
    'Tests: 4015, Assertions: 10649, Errors: 19, Skipped: 207.',
    '1) CloudflareApoEdgeRulesTest::test_turning_apo_on_removes_a_live_edge_rule_and_keeps_tiered_cache: fopen(/tmp/xspeed/tests/Fixtures/EdgeLockDatabase.php): Failed to open stream: No such file or directory',
  ] });
  const act = (step, out, exit = 1) => [`[CI/x] ⭐ Run Main ${step}`, ...out.map((l) => `[CI/x]   | ${l}`), `[CI/x]   ❌  Failure - Main ${step} [2s]`, `[CI/x] exitcode '${exit}': failure`, '[CI/x] ⭐ Run Main Miu-0123456789ab: keep the test reports', '[CI/x]   ❌  Failure - Main Miu-0123456789ab: keep the test reports [1ms]', '[CI/x] 🏁  Job failed'].join('\n');
  const cases = [
    [act('Install Composer dependencies', ['Loading composer repositories with package information', 'Your requirements could not be resolved to an installable set of packages.', '', '  Problem 1', '    - Root composer.json requires php ^8.1 but your php version (7.4.33) does not satisfy that requirement.'], 2),
      ['Composer: Your requirements could not be resolved to an installable set of packages.', '- Root composer.json requires php ^8.1 but your php version (7.4.33) does not satisfy that requirement.']],
    [act('Install', ['  Problem 1', '    - Root composer.json requires PHP extension ext-redis * but it is missing from your system. Install or enable PHP\'s redis extension.', 'Your lock file does not contain a compatible set of packages.']),
      ['Missing PHP extension: Root composer.json requires PHP extension ext-redis * but it is missing from your system. Install or enable PHP\'s redis extension.']],
    [act('PHPUnit', ['PHP Fatal error:  Uncaught Error: Class "Redis" not found in /tmp/miu-ci.Ab12/src/Cache.php:12', 'Stack trace:', '#0 {main}', '  thrown in /tmp/miu-ci.Ab12/src/Cache.php on line 12'], 255),
      ['PHP Fatal error:  Uncaught Error: Class "Redis" not found in …/src/Cache.php:12']],
    [act('Lint', ['Parse error: syntax error, unexpected token "}" in src/A.php on line 9']), ['PHP Parse error: syntax error, unexpected token "}" in src/A.php on line 9']],
    [act('PHPUnit', ['PHP Fatal error:  Allowed memory size of 134217728 bytes exhausted (tried to allocate 20480 bytes) in vendor/x.php on line 3'], 255),
      ['Out of memory: PHP Fatal error:  Allowed memory size of 134217728 bytes exhausted (tried to allocate 20480 bytes) in vendor/x.php on line 3']],
    [act('Build', ['FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory']), ['Out of memory: FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory']],
    [act('Build', ['webpack 5'], 137), ['Killed (exit 137): most often out of memory']],
    [act('E2E', ['Error: page.goto: Timeout 30000ms exceeded.', 'Test timed out after 30000ms']), ['Timed out: Test timed out after 30000ms']],
    [act('Typecheck', ['src/a.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.']), ['src/a.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.']],
    [act('Vitest', [' FAIL  tests-js/nav.test.ts > nav > opens', ' Test Files  1 failed | 106 passed (107)', '      Tests  1 failed | 848 passed (849)']), ['Test Files  1 failed | 106 passed (107)', 'FAIL  tests-js/nav.test.ts > nav > opens']],
    [act('Check', ['checking...', 'ERROR: the bundle is out of date', 'done']), ['ERROR: the bundle is out of date']],
  ];
  for (const [log, lines] of cases) assert.deepEqual(sandboxci.failureIn(log).lines, lines, log);
  assert.equal(sandboxci.failureIn(cases[0][0]).step, 'Install Composer dependencies', 'Miu\'s own step after it is not the one that failed');
  assert.equal(sandboxci.failureIn(cases[0][0]).exit, 2);
  assert.equal(sandboxci.failureIn('[CI/x] 🏁  Job succeeded'), null);
});

test('the comment says why: the failed step and its reason, once for runs that failed the same way', async () => {
  const { ciBlock } = await cicomment();
  const failure = sandboxci.failureIn(fixture('xspeed-pro-315-php83.act.txt'));
  const failure85 = sandboxci.failureIn(fixture('xspeed-pro-315-php83.act.txt').replaceAll('PHP 8.3', 'PHP 8.5'));
  const jobs = [phpJob('7.4', { status: 'passed', tests: null }), phpJob('8.3', { tests: null, failure }), phpJob('8.5', { tests: null, failure: failure85 }), { label: 'CI: JS — tsc + Vite build', workflow: '.github/workflows/ci.yml', job: 'js', status: 'passed' }];
  const { text } = ciBlock([{ label: 'Pro', repo: 'WPDevelopers/xspeed-pro', pr: 315, sha: SHA, rec: rec({ repo: 'WPDevelopers/xspeed-pro', pr: 315, sha: SHA, jobs }) }]);
  assert.doesNotMatch(text, /No test report names/);
  assert.match(text, /^- ❌ CI: php \(8\.3\): failed at step "PHPUnit \(unit suite\)" \(exit 2\)\n- ❌ CI: php \(8\.5\): failed at step "PHPUnit \(unit suite\)" \(exit 2\)\n- ✅ CI: JS — tsc \+ Vite build: passed\n- Why they failed, CI: php \(8\.3, 8\.5\):\n  - Step "PHPUnit \(unit suite\)" \(exit 2\) \(php 8\.3, 8\.5\):\n    ```text\n    Tests: 4015, Assertions: 10649, Errors: 19, Skipped: 207\.\n    1\) CloudflareApoEdgeRulesTest::test_turning_apo_on_removes_a_live_edge_rule_and_keeps_tiered_cache: fopen\(\/tmp\/xspeed\/tests\/Fixtures\/EdgeLockDatabase\.php\): Failed to open stream: No such file or directory\n    ```$/m);
  // One run alone: the reason under it; no reason at all: the dashboard pointer, as before.
  const one = ciBlock([{ label: 'Pro', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [phpJob('8.3', { failure, matrix: null }), { label: 'js', status: 'failed' }] }) }]).text;
  assert.match(one, /- ❌ CI: php \(8\.3\): failed at step "PHPUnit \(unit suite\)" \(exit 2\)\n  ```text\n  Tests: 4015/);
  assert.match(one, /- ❌ js: failed\n  - No test report names the failing tests; the job's log is on the dashboard's CI tab\./);
});

test('the reason and where a test failed are kept with the job, scrubbed', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const c = ci.createCi({ dir, now: () => 1000, prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { js: ubuntu() } }) }] }),
    runJob: async () => ({ status: 1, out: 'x', secrets: 'none', tests: { total: 2, passed: 1, failedCount: 1, failed: [{ file: 'a.php', name: 'A::b', message: 'boom\n-1\n+2', at: 'a.php:3' }] }, failure: { step: 'PHPUnit', exit: 1, lines: ['boom here', 42] } }),
    scrub: (t) => t.replace('boom', '[scrubbed]') });
  c.ensure('o/r', 1, SHA); await settle(); await settle();
  const j = c.view(c.get('o/r', 1, SHA)).jobs[0];
  assert.deepEqual(j.tests.failed, [{ file: 'a.php', name: 'A::b', message: '[scrubbed]\n-1\n+2', at: 'a.php:3' }]);
  assert.deepEqual(j.failure, { step: 'PHPUnit', exit: 1, lines: ['[scrubbed] here'] });
});

test('the worker\'s result carries the failed step\'s reason from the job\'s log', needsYaml, async () => {
  const s = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] ⭐ Run Main Install\\n[t/a]   | Your requirements could not be resolved to an installable set of packages.\\n[t/a]   ❌  Failure - Main Install [1s]\\n[t/a] 🏁  Job failed"}]' });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), s.env);
  assert.equal(r.status, 1);
  assert.deepEqual(r.failure, { step: 'Install', exit: null, lines: ['Composer: Your requirements could not be resolved to an installable set of packages.'] });
});

// ---- review of the CI report (Sol, 2026-11-30): speed, secrets, grouping, causes, Markdown, reporters

test('a failed step is read from its last 256 KB, each line from its first 4 KB, whatever the log holds', () => {
  // About what Sandbox keeps of a job (2 MiB), most of it one failed step.
  const fill = Array.from({ length: 2300 }, (_, i) => `[CI/x]   | ${'.'.repeat(900)} ${i}`);
  const step = (lines) => ['[CI/x] ⭐ Run Main Build', ...lines, '[CI/x]   ❌  Failure - Main Build [1s]', "[CI/x] exitcode '1': failure"].join('\n');
  const early = step(['[CI/x]   | PHP Fatal error:  Uncaught Error: early', ...fill]);
  assert.ok(early.length > 2 * 1024 * 1024 * 0.9 && early.length < 2.5 * 1024 * 1024, String(early.length));
  assert.doesNotMatch(sandboxci.failureIn(early).lines.join('\n'), /early/, 'more than 256 KB before the end of the step is not read');
  assert.deepEqual(sandboxci.failureIn(step([...fill, '[CI/x]   | PHP Fatal error:  Uncaught Error: late'])).lines, ['PHP Fatal error:  Uncaught Error: late']);
  const longLine = step([`[CI/x]   | ${'x'.repeat(5000)} Allowed memory size of 1 bytes exhausted ${'y'.repeat(1024 * 1024)}`, '[CI/x]   | done']);
  assert.deepEqual(sandboxci.failureIn(longLine).lines, ['done'], 'a line is read to 4 KB only');
  const spaced = step([`[CI/x]${' '.repeat(1024 * 1024)}| ERROR: hidden`, '[CI/x]   | ERROR: seen']);
  assert.deepEqual(sandboxci.failureIn(spaced).lines, ['ERROR: seen'], 'a marker past 4 KB is not one');
});

test('the step that failed the job is the cause: not a later cleanup, not a passing summary, not a step only named like Miu\'s', () => {
  const step = (name, out, { fail = true, exit = 1, more = [] } = {}) => [`[CI/x] ⭐ Run Main ${name}`, ...out.map((l) => `[CI/x]   | ${l}`), fail ? `[CI/x]   ❌  Failure - Main ${name} [2s]` : `[CI/x]   ✅  Success - Main ${name} [2s]`, ...(fail ? [`[CI/x] exitcode '${exit}': failure`] : []), ...more];
  const fatalAfterPass = step('PHPUnit', ['OK (12 tests, 30 assertions)', 'Tests: 12, Assertions: 30.', 'PHP Fatal error:  Uncaught RuntimeException: shutdown hook in src/Boot.php:9'], { exit: 255 }).join('\n');
  assert.deepEqual(sandboxci.failureIn(fatalAfterPass).lines, ['PHP Fatal error:  Uncaught RuntimeException: shutdown hook in src/Boot.php:9']);
  const cleanupAfter = [...step('Build', ["src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'."], { exit: 2 }), ...step('Upload coverage', ['Error: no coverage file found'], { exit: 1 })].join('\n');
  assert.deepEqual(sandboxci.failureIn(cleanupAfter), { step: 'Build', exit: 2, lines: ["src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'."] });
  const continued = [...step('Lint docs', ['ERROR: a link is broken'], { more: ['[CI/x]   Failed but continue next step'] }), ...step('Unit', ['FAIL  tests/a.test.ts > a', ' Test Files  1 failed | 3 passed (4)'])].join('\n');
  assert.equal(sandboxci.failureIn(continued).step, 'Unit', 'a continue-on-error step did not fail the job');
  const named = [...step('Miu-0123456789ab: trust the workspace for git', ['oops']), ...step('Miu: lint', ['ERROR: tabs'])].join('\n');
  assert.equal(sandboxci.failureIn(named, 'Miu-0123456789ab').step, 'Miu: lint', 'the job\'s own step named "Miu: " counts; the marked one does not');
  assert.equal(sandboxci.failureIn(step('Miu-0123456789ab: keep the test reports', ['x']).join('\n'), 'Miu-0123456789ab'), null);
  assert.equal(sandboxci.markIn('noise\nmiu-ci-mark Miu-0123456789ab\n{"ok":true}'), 'Miu-0123456789ab');
  assert.equal(sandboxci.markIn('miu-ci-mark Miu: x'), null);
});

const SECRET = 'Zq9vXk2Lm7Wp4Rt8Yn3B';
const leaks = (text) => { const out = []; for (let i = 0; i + 6 <= SECRET.length; i++) if (text.includes(SECRET.slice(i, i + 6))) out.push(SECRET.slice(i, i + 6)); return out; };
const GHS = `ghs_${'A1b2C3d4'.repeat(4)}`;
// No piece of the installation token (past its prefix) or of SECRET in a text, as it is or without its controls.
const noPiece = (text) => {
  const flat = sandboxci.canonText(text);
  const pieces = [];
  for (let i = 4; i + 8 <= GHS.length; i++) pieces.push(GHS.slice(i, i + 8));
  for (let i = 0; i + 6 <= SECRET.length; i++) pieces.push(SECRET.slice(i, i + 6));
  return pieces.filter((p) => text.includes(p) || flat.includes(p));
};

test('a value Miu sent never leaves the worker: the run is class token, its text masked', needsYaml, () => {
  const xml = `<testsuites><testsuite>${[
    `<testcase name="test_x" class="A\\BTest" classname="A.BTest" file="__ROOT__/tests/BTest.php"><failure type="T">A\\BTest::test_x\nFailed asserting that two strings are identical.\n--- Expected\n+++ Actual\n@@ @@\n-'${'x'.repeat(150)}${SECRET}'\n+'${SECRET}'\n\n__ROOT__/tests/${SECRET}/BTest.php:41\n</failure></testcase>`,
    `<testcase name="test_y" classname="A.BTest" file="__ROOT__/tests/${SECRET}.php"><failure message="token ${SECRET} rejected">Failed asserting that ${'y'.repeat(285)}${SECRET} is true.\n\n__ROOT__/tests/${SECRET}.php:7</failure></testcase>`,
  ].join('')}</testsuite></testsuites>`;
  const output = `${SECRET.slice(7)} the end of an earlier line\\n[t/a] ⭐ Run Main deploy ${SECRET}\\n[t/a]   | using ${SECRET} for ${'z'.repeat(4090)}${SECRET}\\n[t/a]   ❌  Failure - Main deploy ${SECRET} [1s]\\n[t/a] 🏁  Job failed`;
  const s = server({ cells: `[{"label":"a","status":"failed","exit_code":1,"output":"${output}"}]`, job: `${writes({ '0.xml': xml })}\nsed -i.bak "s#__ROOT__#$project#g" "$project/.miu-ci-reports/0.xml"` });
  const dir = prRepo({ '.github/workflows/test.yml': VITEST });
  const tar = spawnSync('tar', ['-c', '-C', dir, '--exclude=.git', '.']);
  const r = spawnSync(WORKER, ['.github/workflows/test.yml', 'workflow_dispatch', '60', 'a'], { input: Buffer.concat([Buffer.from(`miu-ci-secrets 1\nAPI_PASS=${SECRET}\n`), tar.stdout]), env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  // Miu sent a value, so the run is class "token": its text leaves the worker
  // masked, and Miu shows it only once the token is confirmed revoked.
  assert.equal(r.stdout.split('\n')[0], 'miu-ci-secrets-class v3 token');
  assert.deepEqual(leaks(r.stdout + r.stderr), [], 'no six characters of it in a row');
  const t = sandboxci.testsIn(r.stdout);
  assert.deepEqual([t.failedCount, t.failed.length, t.withheld], [2, 2, undefined]);
  const cells = resultIn(r.stdout).cells;
  assert.deepEqual(cells[0].miu_closed, ['failed']);
  assert.match(cells[0].output, /Run Main deploy \[secret removed\]/);
});

test('the same test failing differently on two versions is two lines, each with its versions', async () => {
  const { ciBlock } = await cicomment();
  const name = 'Acme.Tests.ClientTest::test_fetch';
  const jobs = [
    phpJob('7.4', { tests: { total: 9, passed: 8, failedCount: 1, failed: [{ file: 'tests/ClientTest.php', name, message: 'Failed asserting that false is true.', at: 'tests/ClientTest.php:20' }] } }),
    phpJob('8.3', { tests: { total: 9, passed: 8, failedCount: 1, failed: [{ file: 'tests/ClientTest.php', name, message: 'TypeError: count(): Argument #1 must be of type Countable', at: 'src/Client.php:14' }] } }),
    phpJob('8.5', { tests: { total: 9, passed: 8, failedCount: 1, failed: [{ file: 'tests/ClientTest.php', name, message: 'TypeError: count(): Argument #1 must be of type Countable', at: 'src/Client.php:14' }] } }),
  ];
  const { text } = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs }) }]);
  assert.match(text, /  - `ClientTest::test_fetch` in src\/Client\.php:14 \(php 8\.3, 8\.5\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    TypeError: count\(\): Argument #1 must be of type Countable\n    ```\n    <\/details>\n  - `ClientTest::test_fetch` in tests\/ClientTest\.php:20 \(php 7\.4\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    Failed asserting that false is true\.\n/);
});

test('a workflow, job or step name cannot make a link or formatting in the comment', async () => {
  const { ciBlock } = await cicomment();
  const evil = 'Build [click here](https://evil.example/x) **now** www.evil.example _x_';
  const jobs = [{ label: evil, status: 'not_run', reason: evil }, { label: 'b', status: 'failed', failure: { step: evil, exit: 1, lines: [evil] } }];
  const { text } = ciBlock([{ label: evil, repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs }) }]);
  // A fenced block and a code span show text as it is: nothing in them links or formats.
  const outside = text.replace(/^ *```text\n[\s\S]*?\n *```$/gm, '').replace(/`[^`\n]*`/g, '');
  assert.doesNotMatch(outside, /(?<!\\)\[click here(?<!\\)\]/);
  assert.doesNotMatch(outside, /https:\/\/|(?<!\\)\*\*now|\bwww\.evil|(?<!\\)_x/);
  assert.match(outside, /\\\[click here\\\]/);
});

test('node --test\'s JUnit gives its assertion once, and an exception its throw site', needsYaml, async () => {
  const t = await junitTests(fixture('node-test.junit.xml'));
  assert.deepEqual(t.failed.map((f) => [f.name, f.message, f.at]), [
    ['test::adds', 'Expected values to be strictly equal:\n2 !== 3', 'test/a.test.mjs:4'],
    ['test::objects', "Expected values to be strictly deep-equal:\n+   b: 'cached'\n-   b: 'bypass'", 'test/a.test.mjs:5'],
    ['test::throws from src', 'the token is missing', 'src/client.js:1'],
  ]);
  const php = await junitTests('<testsuite><testcase name="test_fetch" class="A\\ClientTest" classname="A.ClientTest" file="__ROOT__/tests/ClientTest.php"><error type="RuntimeException">A\\ClientTest::test_fetch\nRuntimeException: the API said 500\n\n__ROOT__/src/Client.php:14\n__ROOT__/tests/ClientTest.php:20\n</error></testcase></testsuite>');
  assert.deepEqual([php.failed[0].message, php.failed[0].at], ['RuntimeException: the API said 500', 'src/Client.php:14']);
});

test('node --test\'s reporter destination is kept, whatever the file is called', needsYaml, async () => {
  const wf = 'on: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-22.04\n    steps:\n      - run: node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=out/node-junit.txt\n';
  const s = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]', job: `${writes({ '0.json': fixture('node-test.junit.xml') })}\nsed -i.bak "s#__ROOT__#$project#g" "$project/.miu-ci-reports/0.json"` });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': wf }), s.env);
  assert.match(s.workflow(), /cp "\$GITHUB_WORKSPACE\/out\/node-junit\.txt" "\$d\/0\.json"/);
  assert.doesNotMatch(s.workflow(), /GITHUB_WORKSPACE\/stdout/);
  assert.equal(r.tests.failedCount, 3, 'read as JUnit by what it holds');
});

test('an empty report leaves the log\'s reason; a cancelled job is not run, with no reason made up', needsYaml, async () => {
  const failedStep = '[t/a] ⭐ Run Main Unit\\n[t/a]   | ERROR: the database is not reachable\\n[t/a]   ❌  Failure - Main Unit [1s]\\n[t/a] 🏁  Job failed';
  const empty = server({ cells: `[{"label":"a","status":"failed","exit_code":1,"output":"${failedStep}"}]`, job: writes({ '0.xml': '', '1.json': '', '2.xml': '<testsuites/>' }) });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), empty.env);
  assert.equal(r.status, 1);
  assert.equal(r.tests, undefined);
  assert.deepEqual(r.failure, { step: 'Unit', exit: null, lines: ['ERROR: the database is not reachable'] });
  const cancelled = server({ cells: `[{"label":"a","status":"cancelled","exit_code":null,"output":"${failedStep.replace('🏁  Job failed', '')}"}]` });
  const c = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), cancelled.env);
  assert.ok(c.notRun, JSON.stringify(c));
  assert.equal(c.failure, undefined);
});

test('the dashboard\'s CI tab shows where a test failed, its message lines and the failed step', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../lib/dashboard.html', import.meta.url)), 'utf8');
  const fn = (name) => { const a = html.indexOf(`function ${name}(`); return html.slice(a, html.indexOf('\n}\n', a) + 2); };
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const withheld = html.slice(html.indexOf('const CI_WITHHELD'), html.indexOf('\n', html.indexOf('const CI_WITHHELD')));
  const { ciTests, ciFailure } = new Function('esc', `${withheld}\n${fn('ciTests')}\n${fn('ciFailure')}\nreturn { ciTests, ciFailure };`)(esc);
  const tests = ciTests({ status: 'failed', tests: { total: 2, passed: 1, failedCount: 1, failed: [{ name: 'A::b', file: 'tests/A.php', at: 'tests/A.php:3', message: 'Failed <x>\n-1\n+2' }] } });
  assert.match(tests, /<small>tests\/A\.php:3<\/small>/);
  assert.match(tests, /white-space:pre-wrap">Failed &lt;x&gt;\n-1\n\+2</);
  const why = ciFailure({ status: 'failed', tests: null, failure: { step: 'Unit <b>', exit: 2, lines: ['ERROR: <x>'] } });
  assert.match(why, /Step <span class="mono">Unit &lt;b&gt;<\/span> failed \(exit 2\)/);
  assert.match(why, /<li><small class="mono">ERROR: &lt;x&gt;<\/small><\/li>/);
  assert.equal(ciFailure({ status: 'failed', tests: { failed: [{ name: 'x' }] }, failure: { step: 's', lines: [] } }), '', 'named tests say it already');
  assert.equal(ciFailure({ status: 'passed', failure: null }), '');
  const hidden = ciTests({ status: 'failed', tests: { total: 2, passed: 1, failedCount: 1, withheld: true, failed: [{ name: 'A::b', file: 'tests/A.php', at: 'tests/A.php:3', message: 'secret-ish' }] } });
  assert.match(hidden, /2 tests, 1 passed, 1 failed/);
  assert.doesNotMatch(hidden, /secret-ish|A\.php:3|A::b/);
  assert.match(ciFailure({ status: 'failed', withheld: true, tests: null, failure: null }), /Details withheld/);
  assert.match(ciFailure({ status: 'failed', withheld: true, tests: { total: 2, withheld: true, failed: [] }, failure: null }), /Details withheld/, 'the note, on its own, beside the counts');
});

// ---- second review of the CI report (Sol, 2026-11-30)

// The real worker, given a header and the pull request's files, with the stand-in sb.
function workerRun(s, header, files = { '.github/workflows/test.yml': VITEST }) {
  const dir = prRepo(files);
  const tar = spawnSync('tar', ['-c', '-C', dir, '--exclude=.git', '.']);
  return spawnSync(WORKER, ['.github/workflows/test.yml', 'workflow_dispatch', '60', 'a'], { input: Buffer.concat([Buffer.from(header), tar.stdout]), env: s.env, encoding: 'utf8' });
}

// One credential the worker cannot know (Sandbox's own), everywhere Miu shows a job.
const CRED = 'db-pass-from-sandbox-77';
test('a job that may get Sandbox\'s own CI secrets shows status and counts only: comment, dashboard API, log and fast checks', needsYaml, async () => {
  const xml = `<testsuites><testsuite><testcase name="test_${CRED.replace(/-/g, '_')}" classname="A.DbTest" file="__ROOT__/tests/${CRED}.php"><failure type="T">A\\DbTest::test_db\nFailed asserting that "${CRED}" is "x".\n--- Expected\n+++ Actual\n-'x'\n+'${CRED}'\n\n__ROOT__/tests/DbTest.php:9\n</failure></testcase><testcase name="ok" classname="A.DbTest"/></testsuite></testsuites>`;
  const cells = `[{"label":"a","status":"failed","exit_code":1,"error":"${CRED}","output":"[t/a] ⭐ Run Main Unit ${CRED}\\n[t/a]   | ERROR: login as ${CRED} refused\\n[t/a]   ❌  Failure - Main Unit ${CRED} [1s]\\n[t/a] 🏁  Job failed"}]`;
  const s = server({ cells, job: `${writes({ '0.xml': xml })}\nsed -i.bak "s#__ROOT__#$project#g" "$project/.miu-ci-reports/0.xml"\necho "sb: ${CRED.replace(/./g, (c, i) => (i ? c : c))}" >&2` });
  fs.writeFileSync(s.env.MIU_CI_SECRET_NAMES, 'o/r CI_DB_PASS\n');
  const out = workerRun(s, 'miu-ci-secrets 0 repo=o/r allow=CI_DB_PASS\n', { '.github/workflows/test.yml': VITEST.replace('npm ci', 'npm ci\n        env: { DB: "${{ secrets.CI_DB_PASS }}" }') });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 sandbox', 'said first');
  assert.ok(!out.stdout.includes(CRED), 'no text of the job leaves the worker on stdout');
  const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  assert.equal(r.status, 1);
  assert.equal(r.secrets, 'sandbox');
  assert.deepEqual(r.tests, { total: 2, passed: 1, failedCount: 1, failed: [], withheld: true });
  assert.equal(r.failure, undefined);
  assert.equal(r.log, sandboxci.WITHHELD_LOG);
  // The dashboard's record, API view and log endpoint.
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const c = ci.createCi({ dir, now: () => 1000, prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { js: ubuntu() } }) }] }),
    runJob: async () => r });
  c.ensure('o/r', 1, SHA); await settle(); await settle();
  const raw = c.get('o/r', 1, SHA);
  const view = c.view(raw);
  assert.equal(view.jobs[0].status, 'failed');
  assert.equal(view.jobs[0].withheld, true);
  // The note and each cell's outcome and exit code: fixed words only.
  assert.equal(c.readLog(raw.key, 0), `${sandboxci.WITHHELD_LOG}- job 1 (failed, exit 1)\n`);
  const { ciBlock } = await cicomment();
  const comment = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: raw }]).text;
  assert.match(comment, /❌ ci\.yml: js: failed, 1 of 2 tests failed, 1 passed\n  - Details withheld: this job may have received a credential/);
  const fast = sandboxci.fastCheckOutput(r);
  for (const [where, text] of [['the record', JSON.stringify(raw)], ['the API', JSON.stringify(view)], ['the log', c.readLog(raw.key, 0)], ['the comment', comment], ['fast-checks.md', fast], ['the log file', fs.readFileSync(path.join(dir, raw.key, '0.log'), 'utf8')]]) {
    assert.ok(!text.includes(CRED) && !/DbTest|Failed asserting|Unit/.test(text), `${where}: ${text.slice(0, 300)}`);
  }
});

test('a run with no secrets class (a spool taken up after a crash, an older worker or record) is withheld', async () => {
  const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
  fs.writeFileSync(`${spool}.out`, `miu-ci-tests {"total":3,"passed":2,"failedCount":1,"failed":[{"file":"t.php","name":"A::${CRED}","message":"${CRED}"}]}\nmiu-ci-result v2 {"ok":false,"cells":[{"label":"a","status":"failed","exit_code":1,"output":"[t/a]   | ${CRED}\\n[t/a]   ❌  Failure - Main Unit [1s]\\n[t/a] 🏁  Job failed"}]}\n`);
  fs.writeFileSync(`${spool}.err`, '');
  const r = await sandboxci.adoptSandboxCi(check(), { pid: 0, live: false, spool });
  assert.equal(r.status, 1);
  assert.equal(r.secrets, 'unknown');
  assert.ok(!JSON.stringify(r).includes(CRED), JSON.stringify(r));
  assert.deepEqual(r.tests, { total: 3, passed: 2, failedCount: 1, failed: [], withheld: true });
  // An older record's job has no class: the comment and the API show counts only.
  const { ciBlock } = await cicomment();
  const legacy = { label: 'js', status: 'failed', secrets: undefined, tests: { total: 3, passed: 2, failedCount: 1, failed: [{ file: 't.php', name: `A::${CRED}`, message: CRED }] }, failure: { step: CRED, exit: 1, lines: [CRED] } };
  const text = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [legacy] }) }]).text;
  assert.ok(!text.includes(CRED), text);
  assert.equal(ci.withheldJob(legacy), true);
  assert.equal(sandboxci.secretsClassIn(`noise\nmiu-ci-secrets-class v3 none\n`), 'unknown', 'only the first line says it');
  assert.equal(ci.CI_WORKER, 5, 'older records are from an older worker');
});

test('on a none run, Git\'s Base64 forms of an installation token, and Sandbox\'s errors, are masked too; protocol keys stay; a lone surrogate is no crash', needsYaml, () => {
  // No credential reached a none run; the masker still takes out anything shaped like an installation token.
  const b64 = Buffer.from(`x-access-token:${GHS}`).toString('base64');
  const plain64 = Buffer.from(GHS).toString('base64');
  const cells = `[{"label":"a","status":"failed","exit_code":1,"matrix":{"${GHS}":"x","exit_code":"y"},"output":"[t/a]   | [command]/usr/bin/git config --local http.https://github.com/.extraheader AUTHORIZATION: basic ${b64}\\n[t/a]   | token ${plain64}\\n[t/a]   | Authorization: BaSiC Zm9vOmJhcmJhejEyMw==\\n[t/a]   | odd \\ud800 char\\n[t/a]   ❌  Failure - Main Unit [1s]\\n[t/a] 🏁  Job failed"}]`;
  const xml = `<testsuites><testsuite><testcase name="t" classname="A" file="x.php"><failure message="header AUTHORIZATION: basic ${b64}">${plain64}</failure></testcase></testsuite></testsuites>`;
  // Sandbox's errors: more than the 64 KB kept, a value at the start (cut away) and at the end.
  const s = server({ cells, job: `${writes({ '0.xml': xml })}\necho "${GHS} first" >&2; head -c 200000 /dev/zero | tr '\\0' x >&2; echo >&2; echo "sb: could not use ${GHS} or ${plain64}" >&2` });
  const r = workerRun(s, 'miu-ci-secrets 0\n');
  assert.equal(r.status, 0, r.stderr);
  for (const out of [r.stdout, r.stderr]) {
    assert.deepEqual(noPiece(out), []);
    assert.ok(!out.includes(b64) && !out.includes(plain64), out.slice(0, 400));
  }
  assert.match(r.stderr, /sb: could not use \[secret removed\] or \[secret removed\]/);
  const report = resultIn(r.stdout);
  assert.equal(report.cells[0].exit_code, 1, 'a protocol key stays where Sandbox put it');
  assert.deepEqual(Object.keys(report.cells[0].matrix), ['[secret removed]', 'exit_code'], 'a data key is masked, a protocol name or not');
  assert.match(report.cells[0].output, /AUTHORIZATION: basic \[secret removed\]\n/);
  assert.match(report.cells[0].output, /Authorization: BaSiC \[secret removed\]/, 'one Basic-header rule, whatever the case of the scheme');
  assert.ok(r.stderr.length <= 64 * 1024, String(r.stderr.length));
  assert.ok(!fs.readdirSync(s.env.TMPDIR).some((f) => f.startsWith('miu-ci-err')), 'no file holds Sandbox\'s errors');
  assert.ok(report.cells[0].output.includes('\ud800'), 'the lone surrogate went through');
  assert.match(r.stdout, /\\ud800/, 'written ASCII-escaped');
  const t = sandboxci.testsIn(r.stdout);
  assert.deepEqual(noPiece(JSON.stringify(t)), []);
});

test('only JUnit is a JUnit report, with or without a byte order mark', needsYaml, async () => {
  const bom = '﻿<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite><testcase name="t" classname="A" file="__ROOT__/a.php"><failure>Failed asserting that false is true.\n\n__ROOT__/a.php:3\n</failure></testcase></testsuite></testsuites>';
  const t = await junitTests(bom);
  assert.deepEqual(t.failed.map((f) => [f.message, f.at]), [['Failed asserting that false is true.', 'a.php:3']]);
  const other = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]', job: writes({ '0.xml': '<project><testcase name="x"><failure>not a test</failure></testcase></project>' }) });
  const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), other.env);
  assert.equal(r.tests, undefined, 'any other XML is not counted');
});

test('a failure keeps its step when the step\'s start is cut off, and a job label may hold "]"', () => {
  const trimmed = ['[CI/x]   | ...the end of the unit tests', '[CI/x]   ❌  Failure - Main Unit [9s]', "[CI/x] exitcode '2': failure", '[CI/x] ⭐ Run Post Coverage', '[CI/x]   | ERROR: no coverage', '[CI/x]   ❌  Failure - Post Coverage [1s]', "[CI/x] exitcode '1': failure"].join('\n');
  assert.deepEqual(sandboxci.failureIn(trimmed), { step: 'Unit', exit: 2, lines: [] }, 'no output, since none is surely its own');
  const label = '[CI/php [8.3] x]';
  const log = [`${label} ⭐ Run Main Unit`, `${label}   | ERROR: boom`, `${label}   ❌  Failure - Main Unit [1s]`, `${label} exitcode '3': failure`].join('\n');
  assert.deepEqual(sandboxci.failureIn(log), { step: 'Unit', exit: 3, lines: ['ERROR: boom'] });
});

test('a step that runs PHPUnit twice is read from the run that failed', () => {
  const out = ['PHPUnit 9.6', '', 'There was 1 skipped test:', '', '1) A\\Early::test_skip', 'skipped', '', 'OK, but incomplete, skipped, or risky tests!', 'Tests: 5, Assertions: 9, Skipped: 1.', 'PHPUnit 9.6', 'There was 1 failure:', '', '1) A\\Late::test_x', 'Failed asserting that 1 is 2.', '', '/w/tests/Late.php:4', '', 'FAILURES!', 'Tests: 7, Assertions: 7, Failures: 1.'];
  const log = ['[CI/x] ⭐ Run Main PHPUnit', ...out.map((l) => `[CI/x]   | ${l}`), '[CI/x]   ❌  Failure - Main PHPUnit [1s]', "[CI/x] exitcode '1': failure"].join('\n');
  assert.deepEqual(sandboxci.failureIn(log).lines, ['Tests: 7, Assertions: 7, Failures: 1.', '1) Late::test_x: Failed asserting that 1 is 2.']);
});

test('different values in a message are different failures; a label is escaped once', async () => {
  const { ciBlock } = await cicomment();
  const f = (message) => ({ tests: { total: 2, passed: 1, failedCount: 1, failed: [{ file: 't.php', name: 'A::b', message }] } });
  const jobs = [phpJob('7.4', f('hash abcdef1234567890 is not 1234567890abcdef')), phpJob('8.3', f('hash 1234567890abcdef is not abcdef1234567890'))];
  const { text } = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs }) }]);
  assert.match(text, /\(php 7\.4\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    hash abcdef1234567890/);
  assert.match(text, /\(php 8\.3\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    hash 1234567890abcdef/);
  const nolabel = [{ label: 'run_a', workflow: 'w', job: 'j', matrix: {}, status: 'failed', failure: { step: 's', exit: 1, lines: ['x'] } }, { label: 'run_b', workflow: 'w', job: 'j', matrix: {}, status: 'failed', failure: { step: 's', exit: 1, lines: ['x'] } }];
  const t2 = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: nolabel }) }]).text;
  assert.match(t2, /\(run\\_a, run\\_b\):/);
  assert.doesNotMatch(t2, /\\\\_/);
});

test('a job name holding "] ⭐ Run" does not hide the failed step', () => {
  const P = '[CI/a] ⭐ Run Decoy]';
  const log = [`${P} ⭐ Run Main Unit`, `${P}   | ERROR: boom`, `${P}   ❌  Failure - Main Unit [1s]`, `${P} exitcode '3': failure`, `${P} 🏁  Job failed`].join('\n');
  assert.deepEqual(sandboxci.failureIn(log), { step: 'Unit', exit: 3, lines: ['ERROR: boom'] });
});

test('PHPUnit\'s failure list is not paired with another runner\'s summary', () => {
  const out = ['There was 1 failure:', '', '1) A\\Php::test_x', 'Failed asserting that 1 is 2.', '', ' FAIL  tests-js/a.test.ts > a', ' Test Files  1 failed | 3 passed (4)'];
  const log = ['[CI/x] ⭐ Run Main Tests', ...out.map((l) => `[CI/x]   | ${l}`), '[CI/x]   ❌  Failure - Main Tests [1s]', "[CI/x] exitcode '1': failure"].join('\n');
  assert.deepEqual(sandboxci.failureIn(log).lines, ['Test Files  1 failed | 3 passed (4)', 'FAIL  tests-js/a.test.ts > a']);
});

test('JUnit in UTF-16 with no byte order mark, and in a default namespace, is read', needsYaml, async () => {
  for (const f of ['utf16be-nobom.junit.xml', 'namespaced.junit.xml']) {
    const s = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]', job: `mkdir -p "$project/.miu-ci-reports"; cp "${path.join(FIX, f)}" "$project/.miu-ci-reports/0.xml"` });
    const r = await sandboxci.runSandboxCi(check(), prRepo({ '.github/workflows/test.yml': VITEST }), s.env);
    assert.deepEqual([r.tests?.total, r.tests?.passed, r.tests?.failed.map((x) => [x.name, x.message, x.at])], [2, 1, [['A.ClientTest::test_fetch', 'Failed asserting that 1 is 2.', 'tests/ClientTest.php:4']]], f);
  }
});

test('only a run\'s own temporary folders make two messages the same', async () => {
  const { ciBlock } = await cicomment();
  const f = (message) => ({ tests: { total: 2, passed: 1, failedCount: 1, failed: [{ file: 't.php', name: 'A::b', message }] } });
  const jobs = [phpJob('7.4', f('cannot read /tmp/input-a/x')), phpJob('8.3', f('cannot read /tmp/input-b/x')), phpJob('8.5', f('cannot read /tmp/miu-ci.Ab12Cd/x'))];
  const text = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs }) }]).text;
  assert.match(text, /\(php 7\.4\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    cannot read \/tmp\/input-a\/x\n/);
  assert.match(text, /\(php 8\.3\)\n    <details><summary>Message<\/summary>\n\n    ```text\n    cannot read \/tmp\/input-b\/x\n/);
});

// ---- third review of the CI report (Sol, 2026-11-30)

// One marker the job, Sandbox's errors, a cell's label, matrix and error,
// Sandbox's notes and preflight ids all hold; none of it may come out of a withheld run.
const MARK = 'mark-from-the-job-4711';
const SANDBOX_WORKFLOW = VITEST.replace('npm ci', 'npm ci\n        env: { DB: "${{ secrets.CI_DB_PASS }}" }');
async function throughMiu(r) {
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const c = ci.createCi({ dir, now: () => 1000, prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { js: ubuntu() } }) }] }),
    runJob: async () => r });
  c.ensure('o/r', 1, SHA); await settle(); await settle();
  const raw = c.get('o/r', 1, SHA);
  const view = c.view(raw);
  const { ciBlock } = await cicomment();
  const comment = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: raw }]).text;
  let file = '';
  try { file = fs.readFileSync(path.join(dir, raw.key, '0.log'), 'utf8'); } catch { /* none written */ }
  // bin/qa-run writes these two to its run log and context/fast-checks.md.
  const qa = r.notRun ? `not run (${sandboxci.notRunReason(r)})` : sandboxci.fastCheckOutput(r);
  return { raw, view, comment, places: [['the record', JSON.stringify(raw)], ['the API', JSON.stringify(view)], ['the log endpoint', String(c.readLog(raw.key, 0))], ['the log file', file], ['the comment', comment], ['the QA run log and fast-checks.md', qa]] };
}
const noMark = (places) => { for (const [where, text] of places) assert.ok(!text.includes(MARK), `${where}: ${text.slice(0, 400)}`); };

test('a withheld run gives fixed words only: nothing of the job, Sandbox\'s errors, labels, matrix, notes or preflight ids', needsYaml, async () => {
  const output = `[t/${MARK}] ⭐ Run Main Unit ${MARK}\\n[t/${MARK}]   | Error: ${MARK}\\n[t/${MARK}]   ❌  Failure - Main Unit [1s]\\n[t/${MARK}] 🏁  Job failed`;
  const cases = {
    failed: `[{"label":"${MARK}","matrix":{"${MARK}":"${MARK}"},"status":"failed","exit_code":1,"error":"${MARK}","url":"${MARK}","output":"${output}"}],"neutralized":["${MARK}"],"run_id":"${MARK}","preflight":{"blocking":[{"id":"${MARK}"}]}`,
    stuck: `[{"label":"${MARK}","matrix":{"php":"${MARK}"},"status":"${MARK}","exit_code":"${MARK}","error":"${MARK}","output":"${MARK}"}],"neutralized":["${MARK}"]`,
    refused: `[],"code":"ci_preflight_blocked","preflight":{"blocking":["${MARK}",{"id":"${MARK}"}]}`,
  };
  const seen = {};
  for (const [name, cells] of Object.entries(cases)) {
    const s = server({ cells, job: `echo "sb: ${MARK}" >&2` });
    fs.writeFileSync(s.env.MIU_CI_SECRET_NAMES, 'o/r CI_DB_PASS\n');
    const out = workerRun(s, 'miu-ci-secrets 0 repo=o/r allow=CI_DB_PASS\n', { '.github/workflows/test.yml': SANDBOX_WORKFLOW });
    assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 sandbox', name);
    assert.ok(!out.stdout.includes(MARK) && !out.stderr.includes(MARK), `${name}: the worker's output: ${out.stdout.slice(0, 400)} ${out.stderr.slice(0, 200)}`);
    const report = resultIn(out.stdout);
    for (const c of report.cells ?? []) assert.deepEqual(Object.keys(c).sort(), ['cell', 'exit_code', 'miu_cleanup', 'miu_closed', 'miu_no_node', 'miu_timed_out', 'status'], name);
    assert.deepEqual(Object.keys(report).filter((k) => !['code', 'cells'].includes(k)), [], name);
    const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
    const miu = await throughMiu(r);
    noMark(miu.places);
    seen[name] = [miu.raw.jobs[0].status, miu.raw.jobs[0].reason];
  }
  assert.deepEqual(seen, { failed: ['failed', null], stuck: ['not_run', sandboxci.NOT_RUN.unfinished], refused: ['not_run', sandboxci.NOT_RUN.refused] });
  // No report at all: only Sandbox's errors, which the worker does not pass on.
  const s = server({ job: `echo "sb: ${MARK}" >&2; exit 3` });
  fs.writeFileSync(s.env.MIU_CI_SECRET_NAMES, 'o/r CI_DB_PASS\n');
  const out = workerRun(s, 'miu-ci-secrets 0 repo=o/r allow=CI_DB_PASS\n', { '.github/workflows/test.yml': SANDBOX_WORKFLOW });
  assert.ok(!out.stderr.includes(MARK), out.stderr);
  const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  assert.equal(r.notRun, sandboxci.NOT_RUN.worker);
  noMark((await throughMiu(r)).places);
  // A run with no class (an older worker, a spool) whose last error line holds the marker.
  for (const stderr of [`fatal: ${MARK}`, `not run: all Sandbox CI slots on this server are in use; ${MARK}`]) {
    const u = sandboxci.resultOf({ stdout: '', stderr });
    assert.ok(!JSON.stringify(u).includes(MARK), JSON.stringify(u));
    noMark((await throughMiu(u)).places);
  }
  // Miu's own refusal, before the worker ran a job, keeps its words.
  const own = await sandboxci.runSandboxCi({ label: 'CI', sandbox_ci: { workflow: '.github/workflows/test.yml', job: 'a' } }, tmp, { MIU_SANDBOX_USER: '' });
  assert.deepEqual(own, { notRun: 'Sandbox CI is not set up on this server; run install.sh with --sandbox-user', secrets: 'none' });
});

test('an older record\'s not-run reason and wait reason show fixed words only', async () => {
  const { ciBlock } = await cicomment();
  const jobs = [
    { label: 'old', status: 'not_run', secrets: undefined, reason: `a: ${MARK}` },
    { label: 'old time', status: 'not_run', secrets: undefined, reason: sandboxci.NOT_RUN.tooLong },
    { label: 'new', status: 'not_run', secrets: 'none', classV: 3, reason: 'the workflow names a secret (X) that job a on the base branch does not' },
  ];
  const old = rec({ repo: 'o/r', pr: 1, sha: SHA, jobs });
  old.jobs[0].secrets = undefined; old.jobs[1].secrets = undefined;
  const text = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: old }]).text;
  assert.ok(!text.includes(MARK), text);
  assert.match(text, /old: not run: not run \(details withheld\)/);
  assert.match(text, /old time: not run: Sandbox CI passed its time limit/);
  assert.match(text, /new: not run: the workflow names a secret \(X\)/);
  const c = ci.createCi({ dir: fs.mkdtempSync(path.join(tmp, 'ci-')), now: () => 1000, prCiFor: () => undefined });
  const view = c.view({ ...old, key: 'k', jobs: [...old.jobs, { label: 'q', status: 'queued', waitReason: `${MARK} this server is busy` }, { label: 'r', status: 'queued', waitReason: 'Miu restarted during this job; it runs again' }] });
  assert.ok(!JSON.stringify(view).includes(MARK), JSON.stringify(view));
  assert.deepEqual(view.jobs.map((j) => j.reason ?? j.waitReason), [sandboxci.NOT_RUN.withheld, sandboxci.NOT_RUN.tooLong, jobs[2].reason, sandboxci.NOT_RUN.memory, 'Miu restarted during this job; it runs again']);
});

test('Sandbox\'s errors are capped at 64 KB after masking, counted as UTF-8', needsYaml, () => {
  // A 4-byte Basic value grows to "[secret removed]": 9000 such lines go well past 64 KB once masked; é is two bytes.
  const s = server({ job: 'for i in $(seq 1 9000); do echo "é authorization: basic abcd" >&2; done' });
  const r = workerRun(s, 'miu-ci-secrets 0\n');
  assert.equal(r.status, 0, r.stderr.slice(-300));
  assert.ok(Buffer.byteLength(r.stderr) <= 64 * 1024, String(Buffer.byteLength(r.stderr)));
  assert.ok(!r.stderr.includes('abcd') && r.stderr.endsWith('é authorization: basic [secret removed]\n'), r.stderr.slice(-100));
  // A token split by the filter's 64 KB reads is still masked, whatever it reads at a time.
  const split = server({ job: `head -c 65530 /dev/zero | tr '\\0' a >&2; printf '\\n%s end\\n' "${GHS}" >&2` });
  const t = workerRun(split, 'miu-ci-secrets 0\n');
  assert.ok(!t.stderr.includes(GHS.slice(4, 12)) && t.stderr.endsWith('[secret removed] end\n'), t.stderr.slice(-100));
});

test('a long or unclear job prefix, and a printed FAILURES!, still give the failure\'s summary', () => {
  const long = `[CI/${'x'.repeat(600)}]`;
  const a = [`${long} ⭐ Run Main Unit`, `${long}   | PHP Fatal error: boom in x.php:3`, `${long}   ❌  Failure - Main Unit [1s]`, `${long} exitcode '255': failure`, `${long} 🏁  Job failed`].join('\n');
  assert.deepEqual(sandboxci.failureIn(a), { step: 'Unit', exit: 255, lines: ['PHP Fatal error: boom in x.php:3'] });
  // Over a line's first 4 KB: the log's tail, with no step named.
  const huge = a.replaceAll(long, `[CI/${'x'.repeat(5000)}]`);
  assert.deepEqual(sandboxci.failureIn(huge), { step: null, exit: null, lines: ['PHP Fatal error: boom in x.php:3'] });
  assert.equal(sandboxci.failureIn('[CI/x] 🏁  Job succeeded'), null, 'act\'s own lines are no reason');
  // Only the last step's output: an error an earlier step got past is not the cause.
  const big = `[CI/${'x'.repeat(5000)}]`;
  const steps = [`${big} ⭐ Run Main Install`, `${big}   | Your requirements could not be resolved to an installable set of packages.`, `${big}   ✅  Success - Main Install [2s]`, `${big} ⭐ Run Main Unit`, `${big}   | PHP Fatal error: boom in x.php:3`, `${big}   ❌  Failure - Main Unit [1s]`, `${big} ⭐ Run Post Cleanup`, `${big}   | Error: cleanup noise`, `${big} 🏁  Job failed`].join('\n');
  assert.deepEqual(sandboxci.failureIn(steps), { step: null, exit: null, lines: ['PHP Fatal error: boom in x.php:3'] });
  // A "]" before a mark act does not print (✔) is no vote.
  const ticks = Array.from({ length: 100 }, (_, i) => `[INFO] ✔ ${i}`);
  assert.deepEqual(sandboxci.failureIn(['[wf/job] ⭐ Run Main Unit', '[wf/job]   | Error: it broke', '[wf/job]   ❌  Failure - Main Unit [1s]', ...ticks].join('\n')), { step: 'Unit', exit: null, lines: ['Error: it broke'] });
  // Bracketed lines from the job's own output outnumber act's: they get no vote.
  const noise = Array.from({ length: 100 }, (_, i) => `[INFO] line ${i}`);
  const b = ['[wf/job] ⭐ Run Main Unit', '[wf/job]   | Error: it broke', '[wf/job]   ❌  Failure - Main Unit [1s]', ...noise, '[wf/job] 🏁  Job failed'].join('\n');
  assert.deepEqual(sandboxci.failureIn(b), { step: 'Unit', exit: null, lines: ['Error: it broke'] });
  // No prefix to find: the log's tail says why, with no step named.
  assert.deepEqual(sandboxci.failureIn('PHP Fatal error: x in y.php:2\nsomething'), { step: null, exit: null, lines: ['PHP Fatal error: x in y.php:2'] });
  // A FAILURES! a test printed, before PHPUnit's own.
  const p = ['FAILURES!', 'printed by a test', 'There was 1 failure:', '', '1) A\\BTest::test_x', 'Failed asserting that false is true.', '', 'FAILURES!', 'Tests: 3, Assertions: 3, Failures: 1.'];
  const log = ['[t/a] ⭐ Run Main Unit', ...p.map((l) => `[t/a]   | ${l}`), '[t/a]   ❌  Failure - Main Unit [1s]'].join('\n');
  assert.deepEqual(sandboxci.failureIn(log).lines, ['Tests: 3, Assertions: 3, Failures: 1.', '1) BTest::test_x: Failed asserting that false is true.']);
});

test('the dashboard shows a withheld job\'s counts, whichever it has, and the note on its own', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../lib/dashboard.html', import.meta.url)), 'utf8');
  const fn = (name) => { const a = html.indexOf(`function ${name}(`); return html.slice(a, html.indexOf('\n}\n', a) + 2); };
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const withheld = html.slice(html.indexOf('const CI_WITHHELD'), html.indexOf('\n', html.indexOf('const CI_WITHHELD')));
  const { ciTests, ciFailure } = new Function('esc', `${withheld}\n${fn('ciTests')}\n${fn('ciFailure')}\nreturn { ciTests, ciFailure };`)(esc);
  const shown = (j) => ciTests(j) + ciFailure(j);
  const failed = shown({ status: 'failed', withheld: true, tests: { total: null, passed: null, failedCount: 3, failed: [], withheld: true }, failure: null });
  assert.match(failed, /3 failed/);
  assert.equal(failed.split('Details withheld').length, 2, failed);
  const passed = shown({ status: 'passed', withheld: true, tests: { total: 5, passed: 5, failedCount: 0, failed: [], withheld: true }, failure: null });
  assert.match(passed, /5 tests, 5 passed, 0 failed/);
  assert.equal(passed.split('Details withheld').length, 2, passed);
  assert.equal(shown({ status: 'failed', withheld: true, tests: null, failure: null }).split('Details withheld').length, 2);
  assert.match(ciFailure({ status: 'failed', tests: null, failure: { step: null, exit: null, lines: ['PHP Fatal error: x'] } }), /Possible cause \(from the end of the log\)/);
  // A missing count is not 0.
  const some = ciTests({ status: 'failed', withheld: true, tests: { total: 5, passed: null, failedCount: null, failed: [], withheld: true } });
  assert.match(some, /5 tests</);
  assert.doesNotMatch(some, /0 passed|0 failed/);
});

// ---- fourth review of the CI report (Sol, 2026-11-30)

test('a log is served only for a finished job that wrote one; an older dashboard\'s orphaned log goes before the job runs again', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const key = 'o-r-1-aaaaaaaaaaaa';
  const job = (n, over) => ({ n, label: `j${n}`, workflow: '.github/workflows/ci.yml', job: 'a', status: 'running', pid: null, hasLog: false, ...over });
  // An older dashboard wrote job 0's log, then stopped before it saved the job's end.
  const rec = { key, repo: 'o/r', pr: 1, sha: SHA, at: 900, state: 'ready', rules: -1, worker: 1, jobs: [job(0), job(1, { status: 'passed', hasLog: true }), job(2, { status: 'failed', hasLog: true, secrets: 'none', classV: 3 }), job(3, { status: 'failed', hasLog: false, secrets: 'none', classV: 3 })] };
  fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(rec));
  fs.mkdirSync(path.join(dir, key));
  for (const n of [0, 1, 2, 3]) fs.writeFileSync(path.join(dir, key, `${n}.log`), `raw output ${MARK}`);
  const c = ci.createCi({ dir, now: () => 1000, prCiFor: () => undefined });
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(dir, `${key}.json`), 'utf8')).jobs[0].status, 'passed');
  assert.equal(c.readLog(key, 0), null, 'not finished: no log');
  assert.ok(!fs.existsSync(path.join(dir, key, '0.log')), 'the orphaned log is gone');
  assert.equal(c.readLog(key, 1), sandboxci.WITHHELD_LOG, 'finished, no class: withheld');
  assert.equal(c.readLog(key, 2), `raw output ${MARK}`, 'finished, class none: its log');
  assert.equal(c.readLog(key, 3), null, 'finished with no log of its own');
  assert.ok(!fs.existsSync(path.join(dir, key, '3.log')));
});

test('the comment calls a reason found without a failed step a possible cause', async () => {
  const { ciBlock } = await cicomment();
  const j = { label: 'js', workflow: '.github/workflows/ci.yml', job: 'js', status: 'failed', tests: null, failure: { step: null, exit: null, lines: ['PHP Fatal error: boom'] } };
  const text = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [j] }) }]).text;
  assert.match(text, /js: failed\n  - Possible cause \(from the end of the log\):\n    ```text\n    PHP Fatal error: boom\n    ```/);
});

// ---- fifth review of the CI report (Sol, 2026-11-30)

test('each test count is kept on its own: a missing one is null, never 0, withheld or not', needsYaml, () => {
  const cell = '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]';
  const counts = (files, withheld) => {
    const s = server({ cells: cell, job: writes(files) });
    if (withheld) fs.writeFileSync(s.env.MIU_CI_SECRET_NAMES, 'o/r CI_DB_PASS\n');
    const out = withheld ? workerRun(s, 'miu-ci-secrets 0 repo=o/r allow=CI_DB_PASS\n', { '.github/workflows/test.yml': SANDBOX_WORKFLOW }) : workerRun(s, 'miu-ci-secrets 0\n');
    const t = sandboxci.testsIn(out.stdout);
    return t && [t.total, t.passed, t.failedCount];
  };
  for (const withheld of [false, true]) {
    assert.deepEqual(counts({ '0.json': '{"numTotalTests":5,"testResults":[]}' }, withheld), [5, null, null], 'a total, no passed count, and a list that is not all of it');
    assert.deepEqual(counts({ '0.json': '{"numFailedTests":3}' }, withheld), [null, null, 3], 'only a failure count');
    assert.deepEqual(counts({ '0.json': '{"numTotalTests":5,"numPassedTests":5,"numFailedTests":0,"testResults":[]}', '1.json': '{"numFailedTests":2}' }, withheld), [null, null, 2], 'a report with no total or passed count makes those sums unknown');
    assert.deepEqual(counts({ '0.json': '{"numTotalTests":5,"numPassedTests":5,"numFailedTests":0,"testResults":[]}', '1.json': '{"numTotalTests":2,"numFailedTests":0,"testResults":[]}' }, withheld), [7, null, 0], 'one report without a passed count makes the sum unknown');
  }
});

test('the comment gives every count it has, zero too, and never makes one up', async () => {
  const { ciBlock } = await cicomment();
  const head = (status, tests, secrets = 'none') => ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [{ label: 'js', status, secrets, tests: tests && { failed: [], ...tests } }] }) }]).text.split('\n').find((l) => l.includes(' js: '));
  for (const secrets of ['none', 'sandbox']) {
    assert.equal(head('passed', { total: 5, passed: null, failedCount: 0 }, secrets), '- ✅ js: passed (5 tests, 0 failed)', 'no passed count: not "5 of 5"');
    assert.equal(head('passed', { total: 5, passed: 5, failedCount: 0 }, secrets), '- ✅ js: passed (5 of 5 tests, 0 failed)');
    assert.equal(head('passed', { total: null, passed: 3, failedCount: null }, secrets), '- ✅ js: passed (3 tests passed)');
    assert.equal(head('failed', { total: null, passed: 5, failedCount: 0 }, secrets), '- ❌ js: failed, 0 tests failed, 5 passed');
    assert.equal(head('failed', { total: 5, passed: 5, failedCount: 0 }, secrets), '- ❌ js: failed, 0 of 5 tests failed, 5 passed');
    assert.equal(head('failed', { total: 10, passed: 9, failedCount: 1 }, secrets), '- ❌ js: failed, 1 of 10 tests failed, 9 passed', 'a passed count is shown even when the others give it');
    assert.equal(head('failed', { total: 10, passed: 7, failedCount: 1 }, secrets), '- ❌ js: failed, 1 of 10 tests failed, 7 passed', 'two skipped: passed is not implied');
    assert.equal(head('failed', { total: null, passed: null, failedCount: 3 }, secrets), '- ❌ js: failed, 3 tests failed');
    assert.equal(head('failed', { total: 4, passed: null, failedCount: null }, secrets), '- ❌ js: failed, 4 tests');
  }
});

test('the end of a log with no clear prefix names the first failure that was not let through, not a cleanup\'s', () => {
  const B = `[CI/${'x'.repeat(5000)}]`;
  const log = [`${B} ⭐ Run Main Lint`, `${B}   | Error: lint, let through`, `${B}   ❌  Failure - Main Lint [1s]`, `${B} Failed but continue next step`, `${B} ⭐ Run Main Unit`, `${B}   | PHP Fatal error: boom`, `${B}   ❌  Failure - Main Unit [1s]`, `${B} ⭐ Run Post Cleanup`, `${B}   | Error: cleanup failed`, `${B}   ❌  Failure - Post Cleanup [1s]`, `${B} 🏁  Job failed`].join('\n');
  assert.deepEqual(sandboxci.failureIn(log), { step: null, exit: null, lines: ['PHP Fatal error: boom'] });
  // Miu's own step is never the cause.
  const own = [`${B} ⭐ Run Post Miu-0123456789ab: keep the test reports`, `${B}   | Error: copy failed`, `${B}   ❌  Failure - Post Miu-0123456789ab: keep the test reports [1s]`, `${B} ⭐ Run Main Unit`, `${B}   | Error: the real one`, `${B}   ❌  Failure - Main Unit [1s]`].join('\n');
  assert.deepEqual(sandboxci.failureIn(own, 'Miu-0123456789ab').lines, ['Error: the real one']);
});

test('an oversized last line of Sandbox\'s errors does not push out the lines before it', needsYaml, () => {
  // 150 KiB with no line end, so it ends partway through a 64 KB read.
  const s = server({ job: `echo "sb: first diagnostic" >&2; echo "sb: second diagnostic" >&2; head -c 153600 /dev/zero | tr '\\0' z >&2` });
  const r = workerRun(s, 'miu-ci-secrets 0\n');
  assert.match(r.stderr, /sb: first diagnostic\nsb: second diagnostic\n/);
  assert.ok(!r.stderr.includes('zzzz'), 'the oversized line is dropped whole');
});

// ---- sixth review of the CI report (Sol, 2026-11-30)

test('a value split by terminal formatting is never put back together: its field is withheld, in the comment, API and record', needsYaml, async () => {
  // A none run: no credential reached it; a token shape split this way is still never joined in sight.
  const b64 = Buffer.from(`x-access-token:${GHS}`).toString('base64');
  // Colour, a hyperlink, a backspace, and a line a carriage return ends.
  const split = (v) => `${v.slice(0, 8)}\u001b[31m${v.slice(8, 16)}\u001b]8;;https://x.test\u0007${v.slice(16, 24)}\b${v.slice(24)}\u001b[0m`;
  const over = (v) => `progress 10%\r${v}`;
  const msg = `Error: auth ${split(b64)} and ${split(GHS)}`;
  const report = JSON.stringify({ numTotalTests: 2, numPassedTests: 1, numFailedTests: 1, testResults: [{ name: '__ROOT__/t.test.ts', status: 'failed', assertionResults: [{ fullName: 'auth works', status: 'failed', failureMessages: [`${msg}\n${over(GHS)}`] }] }] });
  const output = JSON.stringify(`[t/a] ⭐ Run Main Unit\n[t/a]   | ${msg}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`);
  const cells = `[{"label":"a","status":"failed","exit_code":1,"output":${output}}]`;
  const seen = [];
  for (const job of [writes({ '0.json': report }), '']) {
    const s = server({ cells, job: `${job}\nprintf 'sb: ${b64.slice(0, 8)}\\033[31m${b64.slice(8)}\\n' >&2` });
    const out = workerRun(s, 'miu-ci-secrets 0\n');
    assert.equal(out.status, 0, out.stderr);
    const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
    const miu = await throughMiu(r);
    for (const [where, text] of [['the worker', out.stdout + out.stderr], ...miu.places]) {
      const flat = sandboxci.canonText(text);
      assert.deepEqual(noPiece(text), [], `${where}: ${flat.slice(0, 400)}`);
      assert.ok(!flat.includes(b64.slice(0, 24)) && !flat.includes(b64.slice(-24)), `${where}: ${flat.slice(0, 400)}`);
    }
    seen.push([miu, r]);
  }
  assert.match(seen[0][0].comment, /auth works/, 'the failing test is still named');
  assert.match(seen[0][0].raw.jobs[0].tests.failed[0].message, /\[withheld: unsafe terminal controls\]/, 'its message is withheld');
  assert.match(seen[1][1].log, /\[withheld: unsafe terminal controls\]/, 'the output is withheld; its outcome comes from the flags');
  assert.equal(seen[1][0].raw.jobs[0].status, 'failed');
});

test('a reporter\'s own counts win; a test file that failed to load is its own line, not a failed test', needsYaml, async () => {
  const cell = '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]';
  const tests = (files) => sandboxci.testsIn(workerRun(server({ cells: cell, job: writes(files) }), 'miu-ci-secrets 0\n').stdout);
  const bad = (n) => ({ name: `/w/t${n}.test.ts`, status: 'failed', assertionResults: [{ fullName: `case ${n}`, status: 'failed', failureMessages: ['Error: x'] }] });
  // 12 failed by the reporter's count; its list holds only two of them.
  let t = tests({ '0.json': JSON.stringify({ numTotalTests: 40, numPassedTests: 28, numFailedTests: 12, testResults: [bad(1), bad(2)] }) });
  assert.deepEqual([t.total, t.passed, t.failedCount, t.loadErrors], [40, 28, 12, undefined]);
  assert.equal(t.failed.length, 2);
  // Counts and no results at all.
  t = tests({ '0.json': JSON.stringify({ numTotalTests: 9, numPassedTests: 7, numFailedTests: 2, testResults: [] }) });
  assert.deepEqual([t.total, t.passed, t.failedCount], [9, 7, 2]);
  // A file that failed to load: no failed test, one load error, with or without the reporter's count.
  const broken = { name: '/w/broken.test.ts', status: 'failed', message: 'SyntaxError: nope', assertionResults: [] };
  for (const [own, failedCount] of [[{ numFailedTests: 0 }, 0], [{}, null]]) {
    t = tests({ '0.json': JSON.stringify({ numTotalTests: 3, numPassedTests: 3, ...own, testResults: [broken] }) });
    assert.deepEqual([t.total, t.passed, t.failedCount, t.loadErrors], [3, 3, failedCount, 1], JSON.stringify(own));
  }
  const { ciBlock } = await cicomment();
  const text = (status, tt, secrets = 'none') => ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [{ label: 'js', status, secrets, tests: tt }] }) }]).text;
  for (const secrets of ['none', 'sandbox']) {
    assert.match(text('failed', { total: 3, passed: 3, failedCount: 0, loadErrors: 1, failed: [] }, secrets), /js: failed, 0 of 3 tests failed, 3 passed\n  - 1 test file failed to load/);
  }
  // An unknown failure count stays unknown, whatever the list of failures holds.
  const list = [{ file: 't.php', name: 'A::b', message: 'x' }];
  assert.match(text('failed', { total: null, passed: null, failedCount: null, failed: list }), /- ❌ js: failed\n  - `A::b`/, 'no count on the job\'s line');
  // Stored and served as null too.
  const view = (await throughMiu({ status: 1, out: 'x', secrets: 'none', tests: { total: 5, passed: null, failedCount: null, failed: list }, failure: null })).view;
  assert.equal(view.jobs[0].tests.failedCount, null);
  const html = fs.readFileSync(fileURLToPath(new URL('../lib/dashboard.html', import.meta.url)), 'utf8');
  const fn = (name) => { const a = html.indexOf(`function ${name}(`); return html.slice(a, html.indexOf('\n}\n', a) + 2); };
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const withheld = html.slice(html.indexOf('const CI_WITHHELD'), html.indexOf('\n', html.indexOf('const CI_WITHHELD')));
  const { ciTests } = new Function('esc', `${withheld}\n${fn('ciTests')}\nreturn { ciTests };`)(esc);
  assert.doesNotMatch(ciTests({ status: 'failed', tests: { total: 5, passed: null, failedCount: null, failed: list } }), /failed</);
  assert.match(ciTests({ status: 'failed', tests: { total: 3, passed: 3, failedCount: 0, loadErrors: 2, failed: [] } }), /3 tests, 3 passed, 0 failed, 2 test files failed to load/);
});

test('with no clear prefix, a marker quoted in a step\'s output is only output', () => {
  const B = `[CI/${'x'.repeat(5000)}]`;
  const log = [`${B} ⭐ Run Main Lint`, `${B}   | Error: lint`, `${B}   ❌  Failure - Main Lint [1s]`, `${B} Failed but continue next step`,
    `${B} ⭐ Run Main Unit`, `${B}   | Failed but continue next step`, `${B}   | [x] Failed but continue next step`, `${B}   | [x]   ❌  Failure - Main Decoy [1s]`, `${B}   | [x] ⭐ Run Main Decoy`, `${B}   | PHP Fatal error: boom`, `${B}   ❌  Failure - Main Unit [1s]`,
    `${B} ⭐ Run Post Cleanup`, `${B}   | Error: cleanup noise`, `${B}   ❌  Failure - Post Cleanup [1s]`, `${B} 🏁  Job failed`].join('\n');
  assert.deepEqual(sandboxci.failureIn(log), { step: null, exit: null, lines: ['PHP Fatal error: boom'] });
});

test('a line of Sandbox\'s errors over the cap is dropped by its raw size, even when masking would shrink it', needsYaml, () => {
  // 1800 copies of a 37-byte installation-token shape and a space: 66 600 bytes raw, 30 600 once each is "[secret removed]".
  const s = server({ job: `echo "sb: first diagnostic" >&2; echo "sb: second diagnostic" >&2; printf '${GHS} %.0s' $(seq 1 1800) >&2; echo >&2` });
  const r = workerRun(s, 'miu-ci-secrets 0\n');
  assert.match(r.stderr, /sb: first diagnostic\nsb: second diagnostic\n/);
  assert.ok(!r.stderr.includes('[secret removed]'), 'the long line is dropped whole');
});

// ---- seventh review of the CI report (Sol, 2026-11-30): one canonical form, made in the worker

// Each family of terminal control, 7-bit and 8-bit, as it may split a value.
const CONTROLS = {
  'CSI': '\u001b[31m', 'CSI (8-bit)': '\u009b1;31m', 'OSC, BEL': '\u001b]8;;https://x.test\u0007', 'OSC, ST': '\u001b]0;t\u001b\\', 'OSC (8-bit), ST (8-bit)': '\u009d0;t\u009c',
  'DCS': '\u001bPq#0\u001b\\', 'DCS (8-bit)': '\u0090q\u009c', 'APC': '\u001b_x\u001b\\', 'APC (8-bit)': '\u009fx\u009c', 'SOS': '\u001bXx\u001b\\', 'SOS (8-bit)': '\u0098x\u009c',
  'PM': '\u001b^x\u001b\\', 'PM (8-bit)': '\u009ex\u009c', 'DEC save': '\u001b7', 'DEC restore': '\u001b8', 'charset': '\u001b(B', 'BEL': '\u0007', 'backspace': '\b', 'DEL': '\u007f', 'C1': '\u0085',
  // A control inside a sequence is part of it.
  'CSI holding NUL': '\u001b[3\u00001m', 'CSI holding BEL': '\u001b[3\u00071m', 'CSI holding BS': '\u001b[3\b1m', 'CSI holding CR': '\u001b[3\r1m', 'CSI holding ESC': '\u001b[3\u001b[1m',
  'OSC holding NUL': '\u001b]0;a\u0000b\u0007', 'OSC holding BS': '\u001b]0;a\bb\u001b\\', 'OSC holding CR': '\u001b]0;a\rb\u0007', 'OSC holding ESC': '\u001b]0;a\u001b[1mb\u0007',
};
test('a value split by any terminal control, 7-bit or 8-bit, never shows in any place Miu shows a job', needsYaml, async () => {
  // A none run: no credential reached it; installation-token shapes split by every control.
  const b64 = Buffer.from(`x-access-token:${GHS}`).toString('base64');
  const split = (v, c, at) => `${v.slice(0, at)}${c}${v.slice(at)}`;
  const said = Object.entries(CONTROLS).map(([name, c]) => `${name}: ${split(b64, c, 30)} ${split(GHS, c, 10)}`);
  const report = JSON.stringify({ numTotalTests: said.length, numFailedTests: said.length, testResults: [{ name: 't.test.ts', status: 'failed', assertionResults: said.map((m, i) => ({ fullName: `case ${i}`, status: 'failed', failureMessages: [`Error: ${m}`] })) }] });
  // The kept output ends in sequences cut short.
  const output = JSON.stringify(['[t/a] ⭐ Run Main Unit', ...said.map((m) => `[t/a]   | Error: ${m}`), '[t/a]   ❌  Failure - Main Unit [1s]', '[t/a] 🏁  Job failed', `[t/a]   | end ${GHS}\u001b[3`, `[t/a]   | end ${b64}\u001b]8;;`].join('\n'));
  const cells = `[{"label":"a","status":"failed","exit_code":1,"output":${output}}]`;
  // Sandbox's errors: each control too, and a sequence cut short at their very end.
  const errFile = path.join(fs.mkdtempSync(path.join(tmp, 'errs-')), 'err');
  fs.writeFileSync(errFile, `${Object.values(CONTROLS).map((c) => `sb: ${split(GHS, c, 10)} ${split(b64, c, 30)}`).join('\n')}\nsb: ${GHS}\u001b]8;;`);
  const gone = (text) => {
    const flat = sandboxci.canonText(text);
    const pieces = [];
    for (let i = 4; i + 8 <= GHS.length; i++) pieces.push(GHS.slice(i, i + 8));
    for (let i = 20; i + 8 <= b64.length; i++) pieces.push(b64.slice(i, i + 8));
    return pieces.filter((p) => text.includes(p) || flat.includes(p));
  };
  for (const job of [writes({ '0.json': report }), '']) {
    const s = server({ cells, job: `${job}\ncat '${errFile}' >&2` });
    const out = workerRun(s, 'miu-ci-secrets 0\n');
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stderr.split('\n').filter((l) => l === sandboxci.UNSAFE_TEXT).length, Object.keys(CONTROLS).length + 1, out.stderr.slice(0, 600));
    const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
    assert.equal(r.status, 1, JSON.stringify(r).slice(0, 300));
    const miu = await throughMiu(r);
    for (const [where, text] of [['the worker\'s stdout', out.stdout], ['the worker\'s errors', out.stderr], ...miu.places]) assert.deepEqual(gone(text), [], `${where}: ${text.slice(0, 300)}`);
    // Each field a control split a value in is withheld whole; the job's outcome stands.
    if (job) assert.equal(miu.raw.jobs[0].tests.failed.filter((f) => f.message.includes(sandboxci.UNSAFE_TEXT)).length, said.length, 'every message is withheld');
    else assert.match(r.log, /\[withheld: unsafe terminal controls\]/);
  }
});

test('Miu masks only; a field whose controls split a token is withheld whole', () => {
  const token = `ghs_${'A1b2C3d4'.repeat(4)}`;
  const io = { stdout: `miu-ci-secrets-class v3 none\nmiu-ci-result v2 {"ok":false,"cells":[{"label":"a","status":"failed","exit_code":1,"output":${JSON.stringify(`[t/a]   | ${token.slice(0, 12)}\u001b[31m${token.slice(12)}\n[t/a]   | plain \u001b[1mtext\n[t/a] 🏁  Job failed`)}}]}\n`, stderr: '' };
  const r = sandboxci.resultOf(io);
  assert.ok(!JSON.stringify(r).includes(token.slice(12)), JSON.stringify(r));
  assert.match(r.log, /\[withheld: unsafe terminal controls\]/, 'the output is withheld');
  assert.equal(r.status, 1, 'the job still failed: its flags were read before');
  // Text without a hidden token is left as it came, controls and all: nothing is rewritten.
  const ok = sandboxci.resultOf({ stdout: io.stdout.replace(token.slice(12), 'x'), stderr: '' });
  assert.ok(ok.log.includes('plain \u001b[1mtext'), ok.log);
});

test('a carriage return, an unterminated sequence or a coloured footer never changes what failed or why', needsYaml, () => {
  const run = (output, sandbox, ok = false) => {
    const s = server({ cells: `[{"label":"a","status":"${ok ? 'passed' : 'failed'}","exit_code":${ok ? 0 : 1},"output":${JSON.stringify(output)}}]` });
    if (sandbox) fs.writeFileSync(s.env.MIU_CI_SECRET_NAMES, 'o/r CI_DB_PASS\n');
    const out = sandbox ? workerRun(s, 'miu-ci-secrets 0 repo=o/r allow=CI_DB_PASS\n', { '.github/workflows/test.yml': SANDBOX_WORKFLOW }) : workerRun(s, 'miu-ci-secrets 0\n');
    return sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  };
  const cr = run('[t/a] ⭐ Run Main Unit\n[t/a]   | Error: the real one\rFinalizing 100%\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed', false);
  assert.deepEqual(cr.failure, { step: 'Unit', exit: null, lines: ['Error: the real one'] });
  for (const sandbox of [false, true]) {
    assert.equal(run('[t/a] ⭐ Run Main Unit\n[t/a]   | \u001b]0;title\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed', sandbox).status, 1, `an unterminated OSC ends at its line (${sandbox})`);
    assert.equal(run('[t/a] ⭐ Run Main Unit\n[t/a]   ❌  Failure - Main Unit [1s]\n\u001b[1;31m[t/a] 🏁  Job failed\u001b[0m', sandbox).status, 1, `a coloured footer (${sandbox})`);
    assert.equal(run('\u001b[32m[t/a] 🏁  Job succeeded\u001b[0m', sandbox, true).status, 0, `a coloured success (${sandbox})`);
  }
});

test('a JSON report\'s list counts its failures only when it holds all its tests; the overflow counts load errors apart', needsYaml, async () => {
  const cell = '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]';
  const tests = (r) => sandboxci.testsIn(workerRun(server({ cells: cell, job: writes({ '0.json': JSON.stringify(r) }) }), 'miu-ci-secrets 0\n').stdout);
  const file = (cases) => ({ name: '/w/t.test.ts', status: 'failed', assertionResults: cases.map((st, i) => ({ fullName: `case ${i}`, status: st, failureMessages: st === 'failed' ? ['Error: x'] : [] })) });
  assert.equal(tests({ numTotalTests: 40, numPassedTests: 38, testResults: [file(['failed'])] }).failedCount, null, 'one test of 40 listed');
  assert.equal(tests({ numTotalTests: 3, testResults: [file(['failed', 'passed', 'failed'])] }).failedCount, 2, 'all 3 listed');
  assert.equal(tests({ testResults: [file(['failed'])] }).failedCount, null, 'no total to check the list against');
  const { ciBlock } = await cicomment();
  const rows = [{ file: 't.php', name: 'A::b', message: 'x' }, { file: 'u.test.ts', name: '(the test file failed to run)', message: 'SyntaxError', load: true }];
  const text = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [{ label: 'js', status: 'failed', secrets: 'none', tests: { total: 20, passed: 9, failedCount: 11, loadErrors: 1, failed: rows } }] }) }]).text;
  assert.match(text, /  - and 10 more\n/);
  const group = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: ['7.4', '8.3'].map((php) => phpJob(php, { secrets: 'none', tests: { total: 20, passed: 9, failedCount: 11, loadErrors: 1, failed: rows } })) }) }]).text;
  assert.match(group, /  - and 20 more\n/, 'the same test in both runs, 10 more in each, counted per run');
  const html = fs.readFileSync(fileURLToPath(new URL('../lib/dashboard.html', import.meta.url)), 'utf8');
  const fn = (name) => { const a = html.indexOf(`function ${name}(`); return html.slice(a, html.indexOf('\n}\n', a) + 2); };
  const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const withheld = html.slice(html.indexOf('const CI_WITHHELD'), html.indexOf('\n', html.indexOf('const CI_WITHHELD')));
  const { ciTests } = new Function('esc', `${withheld}\n${fn('ciTests')}\nreturn { ciTests };`)(esc);
  assert.match(ciTests({ status: 'failed', tests: { total: 20, passed: 9, failedCount: 11, loadErrors: 1, failed: rows } }), /<li>and 10 more<\/li>/);
  assert.doesNotMatch(ciTests({ status: 'failed', tests: { total: 5, passed: null, failedCount: null, failed: rows } }), /more/);
});

test('with no clear prefix, a line is parsed whole before it is cut to its last 4 KB', () => {
  const B = `[CI/${'x'.repeat(5000)}]`;
  const log = [`${B} ⭐ Run Main Unit`, `${B}   | ${'y'.repeat(5000)} [x]   ❌  Failure - Main Decoy [1s]`, `${B}   | PHP Fatal error: boom`, `${B}   ❌  Failure - Main Unit [1s]`, `${B} ⭐ Run Post Cleanup`, `${B}   | Error: cleanup noise`, `${B} 🏁  Job failed`].join('\n');
  assert.deepEqual(sandboxci.failureIn(log), { step: null, exit: null, lines: ['PHP Fatal error: boom'] });
  // A line that does not start like act's is plain text, whatever it holds.
  assert.deepEqual(sandboxci.failureIn([`x${B}   ❌  Failure - Main Decoy [1s]`, `${B} ⭐ Run Main Unit`, `${B}   | Error: real`, `${B}   ❌  Failure - Main Unit [1s]`].join('\n')).lines, ['Error: real']);
});

test('Sandbox\'s errors are capped by the bytes Sandbox wrote, before they are decoded', needsYaml, () => {
  // 30 000 bytes that are not UTF-8: three times that once each is decoded as U+FFFD.
  const s = server({ job: `head -c 30000 /dev/zero | tr '\\0' '\\377' >&2; echo >&2; echo "sb: after" >&2` });
  const r = spawnSync(WORKER, ['.github/workflows/test.yml', 'workflow_dispatch', '60', 'a'], { input: Buffer.concat([Buffer.from('miu-ci-secrets 0\n'), spawnSync('tar', ['-c', '-C', prRepo({ '.github/workflows/test.yml': VITEST }), '--exclude=.git', '.']).stdout]), env: s.env });
  const err = r.stderr;
  assert.ok(err.length <= 64 * 1024, String(err.length));
  assert.ok(err.toString('utf8').endsWith('sb: after\n'));
  assert.ok(err.includes(Buffer.from('?'.repeat(30000))), 'the line is kept: 30 000 bytes as written');
});

test('fast-checks.md shows a withheld check\'s checked counts, test files that failed to load included', () => {
  const r = { status: 1, secrets: 'sandbox', withheld: true, out: '## job 9 (passed, exit 0) is not read from here', outcomes: [{ job: 1, status: 'failed', exit: 2 }, { job: 2, status: 'passed', exit: 0 }, { job: 3, status: 'x', exit: 1 }, { job: 4, status: 'other', exit: 'x' }], tests: { total: 5, passed: 3, failedCount: 1, loadErrors: 1, failed: [], withheld: true } };
  const text = sandboxci.fastCheckOutput(r);
  assert.equal(text, `_${sandboxci.WITHHELD_LOG.trim()}_\n\n- job 1 (failed, exit 2)\n- job 2 (passed, exit 0)\n\nTests: 5 tests, 3 passed, 1 failed, 1 test file failed to load`);
  assert.equal(sandboxci.fastCheckOutput({ ...r, tests: { total: 'x', passed: -1, failedCount: null, failed: [] } }), `_${sandboxci.WITHHELD_LOG.trim()}_\n\n- job 1 (failed, exit 2)\n- job 2 (passed, exit 0)`);
});

// ---- eighth review of the CI report (Sol, 2026-11-30)

test('an installation token split by a control is withheld, from a pipe or a spool, before any masking hides the split', async () => {
  const tok = `ghs_${'A1b2C3d4'.repeat(4)}`;
  // 22 characters after ghs_: enough for ANY_TOKEN to take the first half alone.
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | key ${tok.slice(0, 26)}\u001b[3\u00001m${tok.slice(26)}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const stdout = `miu-ci-secrets-class v3 none\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output }] })}\n`;
  const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
  fs.writeFileSync(`${spool}.out`, stdout);
  fs.writeFileSync(`${spool}.err`, `sb: ${tok.slice(0, 26)}\u001b]0;x\u0007${tok.slice(26)}\n`);
  // Its record says Miu sent the run no value (lib/ci.mjs onStart).
  const fromSpool = await sandboxci.adoptSandboxCi(check(), { pid: 0, live: false, spool, sent: false, ...afterDrain() });
  for (const r of [sandboxci.resultOf({ stdout, stderr: '' }), fromSpool]) {
    const text = JSON.stringify(r);
    assert.ok(!text.includes(tok.slice(26)) && !text.includes(tok.slice(4, 26)), text.slice(0, 400));
    assert.equal(r.status, 1);
    assert.match(r.log, /\[withheld: unsafe terminal controls\]/);
  }
});

test('a workspace path between two halves of a token becomes a placeholder, and the reason is masked again', () => {
  const tok = `ghs_${'A1b2C3d4'.repeat(4)}`;
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${tok.slice(0, 26)}/tmp/miu-ci.Ab12Cd/${tok.slice(26)}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  assert.deepEqual(sandboxci.failureIn(output).lines, [`Error: ${tok.slice(0, 26)}…/${tok.slice(26)}`]);
  // Through resultOf: the cell output is masked first (ANY_TOKEN takes the first half), and the reason after.
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output }] })}\n`, stderr: '' });
  assert.ok(!JSON.stringify(r).includes(tok), JSON.stringify(r.failure));
  assert.deepEqual(r.failure.lines, [`Error: [secret removed]…/${tok.slice(26)}`]);
});

test('an output shorter than what Sandbox keeps was not cut: a lone startup error is shown with the failure', needsYaml, () => {
  const s = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"output":"Error: cannot connect to the Docker daemon"}]' });
  const out = workerRun(s, 'miu-ci-secrets 0\n');
  const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  // act started and exited 1 (round 14 M2): failed, with its whole output.
  assert.equal(r.status, 1, JSON.stringify(r));
  assert.match(r.out, /^Error: cannot connect to the Docker daemon$/m);
  // An output as long as Sandbox keeps (6000 characters here) may start mid-line: that line is withheld.
  const long = `the end of a line Sandbox cut\n${Array.from({ length: 300 }, (_, i) => `[t/a]   | line ${String(i).padStart(10, '0')}`).join('\n')}\n[t/a] 🏁  Job failed`;
  const cut = server({ cells: `[{"label":"a","status":"failed","exit_code":1,"output":${JSON.stringify(long)}}]` });
  const o = workerRun(cut, 'miu-ci-secrets 0\n');
  const cell = resultIn(o.stdout).cells[0];
  assert.ok(long.length >= 6000);
  assert.ok(cell.output.startsWith('[cut off: the start of the kept output is withheld]\n[t/a]   | line'), cell.output.slice(0, 120));
});

test('malformed JSON test rows are not counted; the report\'s own counts stand', needsYaml, () => {
  const cell = '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]';
  const tests = (r) => sandboxci.testsIn(workerRun(server({ cells: cell, job: writes({ '0.json': JSON.stringify(r) }) }), 'miu-ci-secrets 0\n').stdout);
  const counts = (t) => [t.total, t.passed, t.failedCount];
  for (const rows of [5, 'x', { a: 1 }]) assert.deepEqual(counts(tests({ numTotalTests: 4, numPassedTests: 3, numFailedTests: 1, testResults: [{ name: 't', status: 'failed', assertionResults: rows }] })), [4, 3, 1], JSON.stringify(rows));
  assert.deepEqual(counts(tests({ numTotalTests: 4, testResults: [{ name: 't', status: 'failed', assertionResults: 5 }] })), [4, null, null], 'no rows to count: unknown');
  // A file that failed to load with no rows at all, before one with a failed test: both read.
  const both = tests({ numTotalTests: 1, numFailedTests: 1, testResults: [{ name: 'broken.test.ts', status: 'failed', message: 'SyntaxError: nope' }, { name: 't', status: 'failed', assertionResults: [{ status: 'failed', fullName: 'a', failureMessages: ['Error: x'] }] }] });
  assert.deepEqual([both.loadErrors, both.failed.map((f) => f.name)], [1, ['(the test file failed to run)', 'a']]);
  for (const bad of [{ status: 'bogus', fullName: 'b' }, { status: 'failed' }, { status: 'failed', fullName: '  ' }, 'row']) {
    const t = tests({ numTotalTests: 2, testResults: [{ name: 't', status: 'failed', assertionResults: [{ status: 'failed', fullName: 'a', failureMessages: ['Error: x'] }, bad] }] });
    assert.equal(t.failedCount, null, JSON.stringify(bad));
    assert.deepEqual(t.failed.map((f) => f.name), ['a']);
  }
  const t = tests({ numTotalTests: 2, testResults: [{ name: 't', status: 'failed', assertionResults: [{ status: 'failed', title: 'a', ancestorTitles: ['S'], failureMessages: ['Error: x'] }, { status: 'passed', fullName: 'b' }] }] });
  assert.equal(t.failedCount, 1);
  assert.deepEqual(t.failed.map((f) => f.name), ['S > a']);
});

test('a withheld check keeps each job\'s outcome and exit code, passed or failed, for fast-checks.md', () => {
  const quiet = (cells) => sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 sandbox\nmiu-ci-result v2 ${JSON.stringify({ cells })}\n`, stderr: '' });
  const ok = quiet([{ cell: 0, status: 'passed', exit_code: 0, output: '[job] 🏁  Job succeeded' }, { cell: 1, status: 'passed', exit_code: 0, output: '[job] 🏁  Job succeeded' }]);
  assert.equal(ok.status, 0);
  assert.match(sandboxci.fastCheckOutput(ok), /\n- job 1 \(passed, exit 0\)\n- job 2 \(passed, exit 0\)$/);
  const bad = quiet([{ cell: 0, status: 'passed', exit_code: 0, output: '[job] 🏁  Job succeeded' }, { cell: 1, status: 'failed', exit_code: 2, output: '[job] 🏁  Job failed' }]);
  assert.equal(bad.status, 1);
  assert.match(sandboxci.fastCheckOutput(bad), /\n- job 1 \(passed, exit 0\)\n- job 2 \(failed, exit 2\)$/);
});

// ---- ninth review of the CI report (Sol, 2026-11-30): both views of a field checked

test('S1-S3: an unfinished CSI before a token, a CSI a line end ended, a token whole in an OSC and split in sight: withheld everywhere', needsYaml, async () => {
  const shapes = {
    'S1: an unfinished CSI right before the token': `Error: \u001b[${GHS} rejected`,
    'S2: a CSI ended by the line end Sandbox made of its CR': `Error: ${SECRET.slice(0, 10)}\u001b[3\n1m${SECRET.slice(10)}`,
    'S3: whole in an OSC, split by a CSI in sight': `Error: \u001b]8;;${GHS}\u0007 see ${GHS.slice(0, 20)}\u001b[31m${GHS.slice(20)}`,
  };
  for (const [name, said] of Object.entries(shapes)) {
    const report = JSON.stringify({ numTotalTests: 1, numFailedTests: 1, testResults: [{ name: 't.test.ts', status: 'failed', assertionResults: [{ fullName: 'case', status: 'failed', failureMessages: [said] }] }] });
    const output = JSON.stringify(`[t/a] ⭐ Run Main Unit\n[t/a]   | ${said}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`);
    for (const job of [writes({ '0.json': report }), '']) {
      const s = server({ cells: `[{"label":"a","status":"failed","exit_code":1,"output":${output}}]`, job });
      const out = workerRun(s, `miu-ci-secrets 1\nAPI_PASS=${SECRET}\n`);
      const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
      assert.equal(r.status, 1, `${name}: ${JSON.stringify(r).slice(0, 200)}`);
      const miu = await throughMiu(r);
      for (const [where, text] of [['the worker', out.stdout], ...miu.places]) assert.deepEqual(noPiece(text), [], `${name}, ${where}: ${text.slice(0, 300)}`);
      // A run Miu sent a value to is class "token": counts only.
      if (job) assert.deepEqual(miu.raw.jobs[0].tests, { total: 1, passed: null, failedCount: 1, failed: [], withheld: true }, name);
    }
    // Miu's own check, on a field the worker did not send.
    assert.equal(sandboxci.maskField(said), sandboxci.UNSAFE_TEXT, name);
  }
  // Colour around a whole token is no reason to withhold: the token is masked.
  assert.equal(sandboxci.maskField(`x \u001b[31m${GHS}\u001b[0m`), 'x \u001b[31m[secret removed]\u001b[0m');
});

test('M1: an output with both closing lines keeps both when withheld, so the outcome is the readable one', needsYaml, () => {
  const output = '[t/a] ⭐ Run Main Unit\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed\n[t/a] 🏁  Job succeeded';
  for (const sandbox of [false, true]) {
    const s = server({ cells: `[{"label":"a","status":"failed","exit_code":1,"output":${JSON.stringify(output)}}]` });
    if (sandbox) fs.writeFileSync(s.env.MIU_CI_SECRET_NAMES, 'o/r CI_DB_PASS\n');
    const out = sandbox ? workerRun(s, 'miu-ci-secrets 0 repo=o/r allow=CI_DB_PASS\n', { '.github/workflows/test.yml': SANDBOX_WORKFLOW }) : workerRun(s, 'miu-ci-secrets 0\n');
    assert.equal(sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr }).status, 1, `withheld: ${sandbox}`);
  }
  // Miu's own withholding of an output keeps both too.
  const split = `${output}\n[t/a]   | ${GHS.slice(0, 24)}\u001b[1m${GHS.slice(24)}`;
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output: split }] })}\n`, stderr: '' });
  assert.equal(r.status, 1, 'from the flags Miu read off the output before masking it');
  assert.match(r.log, /\[withheld: unsafe terminal controls\]/);
});

test('M2: a JSON test row whose status is not a string is skipped, and the rows after it are read', needsYaml, () => {
  const cell = '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]';
  const report = { numTotalTests: 3, testResults: [{ name: 't', status: 'failed', assertionResults: [{ status: [], fullName: 'x' }, { status: { a: 1 }, fullName: 'y' }, { status: 'failed', fullName: 'a', failureMessages: ['Error: x'] }] }] };
  const t = sandboxci.testsIn(workerRun(server({ cells: cell, job: writes({ '0.json': JSON.stringify(report) }) }), 'miu-ci-secrets 0\n').stdout);
  assert.deepEqual(t.failed.map((f) => f.name), ['a']);
  assert.deepEqual([t.total, t.failedCount], [3, null], 'two rows not counted: the list is not all of it');
});

test('M3: a withheld run that did not run keeps each job\'s outcome beside the reason in fast-checks.md', async () => {
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 sandbox\nmiu-ci-result v2 ${JSON.stringify({ cells: [{ cell: 0, status: 'passed', exit_code: 0, output: '[job] 🏁  Job succeeded' }, { cell: 1, status: 'other', exit_code: null, output: '' }] })}\n`, stderr: '' });
  assert.equal(r.notRun, sandboxci.NOT_RUN.unfinished);
  assert.deepEqual(r.outcomes, [{ job: 1, status: 'passed', exit: 0 }, { job: 2, status: 'other', exit: null }]);
  const files = {};
  const fc = createFastChecks({ checks: [{ label: 'CI', sandbox_ci: { workflow: '.github/workflows/ci.yml', job: 'a' } }], write: (f, t) => { files[f] = t; }, log: () => {} });
  await fc.runAll({ prDir: '/pr', run: async () => r });
  assert.match(files['fast-checks.md'], new RegExp(`- CI: not run \\(${sandboxci.NOT_RUN.unfinished.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\n  - job 1 \\(passed, exit 0\\)\n  - job 2 \\(other\\)`));
});

// ---- tenth review of the CI report (Sol, 2026-11-30): text only when no credential reached the job

test('a run Miu sent its GitHub token to is class "token": without a confirmed revocation, fixed fields only, whatever the job wrote', needsYaml, async () => {
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${GHS} and ${SECRET}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const s = server({ cells: `[{"label":"a ${SECRET}","status":"failed","exit_code":1,"output":${JSON.stringify(output)}}]`, job: `echo "sb: ${SECRET}" >&2` });
  const out = workerRun(s, `miu-ci-secrets 1\nGITHUB_TOKEN=${GHS}\n`);
  assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 token');
  const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  assert.deepEqual([r.status, r.secrets, r.withheld], [1, 'token', true]);
  assert.deepEqual(r.outcomes, [{ job: 1, status: 'failed', exit: 1 }]);
  const miu = await throughMiu(r);
  // The worker masks the token, and passes the rest on: Miu withholds it here.
  assert.ok(!(out.stdout + out.stderr).includes(GHS.slice(4, 20)), 'the worker masks the token');
  for (const [where, text] of miu.places) assert.deepEqual(noPiece(text), [], `${where}: ${text.slice(0, 300)}`);
  assert.equal(miu.raw.jobs[0].secrets, 'token');
});

test('S1-S3 on the withheld and legacy paths: fixed fields only, no masking, no token material', async () => {
  const shapes = [`Error: \u001b[${GHS} rejected`, `Error: ${SECRET.slice(0, 10)}\u001b[3\n1m${SECRET.slice(10)}`, `Error: \u001b]8;;${GHS}\u0007 see ${GHS.slice(0, 20)}\u001b[31m${GHS.slice(20)}`];
  for (const said of shapes) {
    const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | ${said}\n[t/a]   ❌  Failure - Main Unit [1s]\n\u001b[1;31m[t/a] 🏁  Job failed\u001b[0m`;
    const report = JSON.stringify({ ok: false, cells: [{ label: `a ${said}`, status: 'failed', exit_code: 1, error: said, output }] });
    const tests = `miu-ci-tests ${JSON.stringify({ total: 2, passed: 1, failedCount: 1, failed: [{ name: said, message: said }] })}`;
    for (const first of ['miu-ci-secrets-class v3 sandbox\n', 'miu-ci-secrets-class v3 token\n', '', 'miu-ci-secrets-class v3 bogus\n']) {
      const r = sandboxci.resultOf({ stdout: `${first}${tests}\nmiu-ci-result v2 ${report}\n`, stderr: `sb: ${said}` });
      assert.equal(r.status, 1, `${JSON.stringify(first)}: a coloured footer still closes the job`);
      assert.deepEqual(r.tests, { total: 2, passed: 1, failedCount: 1, failed: [], withheld: true });
      assert.deepEqual(noPiece(JSON.stringify(r)), [], JSON.stringify(r).slice(0, 300));
      assert.ok(!JSON.stringify(r).includes('withheld: unsafe'), 'no masking ran on this path');
    }
    // The none path does not crash on them, and shows no token either.
    const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\n${tests}\nmiu-ci-result v2 ${report}\n`, stderr: `sb: ${said}` });
    assert.equal(r.status, 1);
    assert.deepEqual(noPiece(JSON.stringify(r)).filter((p) => !SECRET.includes(p)), [], 'no installation token (SECRET is no value Miu knows here)');
  }
});

test('the outcome comes from fixed flags read before any masking, in the worker and in Miu alike', needsYaml, () => {
  // The worker sends each cell's flags; its output is withheld (an open sequence) but the job still failed.
  const s = server({ cells: `[{"label":"a","status":"passed","exit_code":0,"output":"[t/a] 🏁  Job succeeded"},{"label":"b","status":"failed","exit_code":1,"output":${JSON.stringify('[t/b]   | x \u001b]8;;\n[t/b] 🏁  Job failed')}}]` });
  const out = workerRun(s, 'miu-ci-secrets 0\n');
  const report = resultIn(out.stdout);
  assert.deepEqual(report.cells.map((c) => [c.miu_closed, c.miu_no_node]), [[['succeeded'], false], [['failed'], false]]);
  assert.equal(report.cells[1].output, sandboxci.UNSAFE_TEXT);
  const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  assert.equal(r.status, 1);
  assert.deepEqual(r.outcomes, [{ job: 1, status: 'passed', exit: 0 }, { job: 2, status: 'failed', exit: 1 }]);
  // M2: both cells in fast-checks.md, outside the 40-line excerpt.
  assert.match(sandboxci.fastCheckOutput(r), /```\n\n- job 1 \(passed, exit 0\)\n- job 2 \(failed, exit 1\)$/);
  // A forged flag in Sandbox's report is overwritten by the worker's own.
  const forged = server({ cells: '[{"label":"a","status":"failed","exit_code":1,"miu_closed":["failed"],"output":"no footer"}]' });
  const f = resultIn(workerRun(forged, 'miu-ci-secrets 0\n').stdout);
  assert.deepEqual(f.cells[0].miu_closed, []);
});

test('the none path redacts each match once, overlaps merged, with one Basic-header rule', needsYaml, () => {
  const b64 = Buffer.from(`x-access-token:${GHS}`).toString('base64');
  const said = [`Authorization: Basic ${b64}`, `authorization:basic ${b64}x`, `AUTHORIZATION: basic\t${b64}`, `proxy-authorization: BASIC dXNlcjpwYXNzd29yZA==`, `${GHS}${GHS.slice(4)}`];
  for (const t of said) {
    const m = sandboxci.maskField(t);
    assert.ok(!m.includes(GHS.slice(4, 12)) && !m.includes(b64.slice(20, 28)) && !m.includes('dXNlcjpw'), m);
    assert.equal(m.split('[secret removed]').length, 2, `one span, redacted once: ${m}`);
  }
  // The worker's own redaction, on a none run's output.
  const output = `[t/a]   | ${said.join('\n[t/a]   | ')}\n[t/a] 🏁  Job failed`;
  const out = workerRun(server({ cells: `[{"label":"a","status":"failed","exit_code":1,"output":${JSON.stringify(output)}}]` }), 'miu-ci-secrets 0\n');
  const cell = resultIn(out.stdout).cells[0];
  assert.equal(cell.output.split('[secret removed]').length - 1, said.length, cell.output);
  assert.ok(!cell.output.includes(GHS.slice(4, 12)) && !cell.output.includes(b64.slice(20, 28)) && !cell.output.includes('dXNlcjpw'), cell.output);
});

// ---- round 12 (Sol's review of c23c07a)

test('round 12 S1: sb ci run finds a gh that answers nothing, and an ~/.actrc the worker did not write makes the class sandbox', needsYaml, () => {
  const s = server({ job: 'command -v gh > "$HOME/gh-path"; gh auth token > "$HOME/gh-out" 2>/dev/null; echo $? > "$HOME/gh-rc"' });
  const bin = s.env.PATH.split(':')[0];
  // This account's own gh, logged in: act would ask it when its secret file has
  // no GITHUB_TOKEN. Since round 15 the login alone makes the class "sandbox".
  script(path.join(bin, 'gh'), 'echo gh-token-of-this-account');
  const out = workerRun(s, 'miu-ci-secrets 0\n');
  assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 sandbox', out.stderr);
  const read = (f) => fs.readFileSync(path.join(s.env.HOME, f), 'utf8');
  assert.notEqual(read('gh-path').trim(), path.join(bin, 'gh'));
  assert.deepEqual([read('gh-out'), read('gh-rc').trim()], ['', '1']);
  assert.ok(!out.stdout.includes('gh-token-of-this-account'));
  const t = server();
  fs.writeFileSync(path.join(t.env.HOME, '.actrc'), '--secret-file /somewhere\n');
  assert.equal(workerRun(t, 'miu-ci-secrets 0\n').stdout.split('\n')[0], 'miu-ci-secrets-class v3 sandbox');
});

test('round 12 S2: only a v2 marker says none; a run Miu sent a value to, an older record and a spool whose record does not say are withheld', async () => {
  const body = JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output: `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${MARK}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed` }] });
  const v1 = `miu-ci-secrets-class none\nmiu-ci-result v2 ${body}\n`;
  const v2 = `miu-ci-secrets-class v3 none\nmiu-ci-result v2 ${body}\n`;
  assert.equal(sandboxci.secretsClassIn(v1), 'unknown');
  for (const [r, cls] of [[sandboxci.resultOf({ stdout: v1, stderr: '' }), 'unknown'], [sandboxci.resultOf({ stdout: v2, stderr: '' }, null, { sent: true }), 'token']]) {
    assert.deepEqual([r.secrets, r.withheld, r.status], [cls, true, 1]);
    assert.ok(!JSON.stringify(r).includes(MARK), JSON.stringify(r));
  }
  assert.ok(JSON.stringify(sandboxci.resultOf({ stdout: v2, stderr: '' })).includes(MARK), 'v2 none, nothing sent: text shown');
  // A spool taken up after a restart: withheld unless its record says nothing was sent.
  for (const [sent, shown] of [[undefined, false], [true, false], [false, true]]) {
    const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
    fs.writeFileSync(`${spool}.out`, v2);
    fs.writeFileSync(`${spool}.err`, '');
    const r = await sandboxci.adoptSandboxCi(check(), { pid: 0, live: false, spool, ...afterDrain(), ...(sent === undefined ? {} : { sent }) });
    assert.equal(JSON.stringify(r).includes(MARK), shown, `sent ${sent}`);
  }
  // A record from CI_WORKER 2 says "none" with no classV: withheld everywhere until it runs again.
  const legacy = { n: 0, label: 'js', status: 'failed', secrets: 'none', classV: undefined, hasLog: true, reason: MARK, failure: { step: MARK, exit: 1, lines: [MARK] }, tests: { total: 2, passed: 1, failedCount: 1, failed: [{ name: MARK }] } };
  assert.equal(ci.withheldJob(legacy), true);
  const { ciBlock } = await cicomment();
  const text = ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [legacy] }) }]).text;
  assert.ok(!text.includes(MARK), text);
  // The dashboard keeps whether Miu sent a value, for the next one to take up the spool.
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const c = ci.createCi({ dir, now: () => 1000, prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { js: ubuntu() } }) }] }),
    runJob: (chk, g, sha, opts) => { opts.onStart?.(4242, { sent: true }); return new Promise(() => {}); } });
  c.ensure('o/r', 1, SHA); await settle(); await settle();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, `${c.get('o/r', 1, SHA).key}.json`), 'utf8'));
  assert.deepEqual([saved.jobs[0].pid, saved.jobs[0].sent], [4242, true]);
  assert.deepEqual([ci.staleRecord(saved), ci.staleRecord({ ...saved, worker: 2 })], [false, true], 'a record from worker 2 runs again');
});

test('round 12 M1: the worker reads no node from act\'s own lines only, and Sandbox\'s time limit as a fixed flag, in both classes', needsYaml, () => {
  const fx = (n) => fs.readFileSync(new URL(`./fixtures/ci-report/act-nonode-${n}.txt`, import.meta.url), 'utf8');
  const cells = JSON.stringify([
    ...['first', 'later', 'printed'].map((n) => ({ label: n, status: 'failed', exit_code: 1, output: fx(n) })),
    { label: 'slow', status: 'failed', error: 'timed out after 900s', output: '[t/a] ⭐ Run Main Unit\n[t/a]   | still going' },
  ]).replaceAll("'", '\\u0027');
  for (const header of ['miu-ci-secrets 0\n', `miu-ci-secrets 1\nGITHUB_TOKEN=${GHS}\n`]) {
    const out = workerRun(server({ cells }), header);
    const report = resultIn(out.stdout);
    assert.deepEqual(report.cells.map((c) => [c.miu_no_node, c.miu_timed_out]), [[true, false], [false, false], [false, false], [false, true]], header);
    const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr }, null, { sent: header !== 'miu-ci-secrets 0\n' });
    assert.deepEqual([r.notRun, r.status, r.timedOut], [undefined, 1, true], header);
    assert.deepEqual(r.outcomes.map((o) => o.status), ['failed', 'failed', 'failed', 'timed_out'], header);
  }
});

test('round 12 M1: a job that timed out is failed with a fixed reason: the record, the API, the comment and fast checks', async () => {
  for (const r of [{ status: 1, timedOut: true, out: `${sandboxci.TIMED_OUT}\n` }, { status: 1, timedOut: true, secrets: 'sandbox', withheld: true, out: 'x', outcomes: [{ job: 1, status: 'timed_out', exit: null }] }]) {
    const miu = await throughMiu(r);
    assert.deepEqual([miu.raw.jobs[0].status, miu.raw.jobs[0].reason], ['failed', sandboxci.TIMED_OUT]);
    assert.equal(miu.view.jobs[0].reason, sandboxci.TIMED_OUT);
    assert.match(miu.comment, /: failed \(timed out\)/);
    assert.doesNotMatch(miu.comment, /js: not run/);
    assert.match(miu.places.at(-1)[1], /timed out/);
  }
});

// ---- round 13 (Sol's review of 5984dc6)

test('round 15: no --isolated; a "none" run\'s text is shown and kept; only "none" or a confirmed revoked "token" from a v3 marker is shown', needsYaml, async () => {
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${MARK}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const cells = JSON.stringify([{ label: 'a', status: 'failed', exit_code: 1, output }]);
  const s = server({ cells, help: '--isolated --act-arg' });
  const out = workerRun(s, 'miu-ci-secrets 0\n');
  const argv = s.argv();
  assert.ok(!argv.some((a) => a === '--isolated' || a.startsWith('--act-arg')), argv.join(' '));
  assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 none');
  const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr });
  assert.deepEqual([r.secrets, r.status, r.withheld], ['none', 1, undefined]);
  assert.ok(JSON.stringify(r).includes(MARK), 'nothing sent: text shown');
  const miu = await throughMiu(r);
  assert.deepEqual([miu.raw.jobs[0].secrets, miu.raw.jobs[0].classV, ci.withheldJob(miu.raw.jobs[0])], ['none', 3, false]);
  // Records: the class, its marker's version, and for a token its confirmed revocation.
  for (const [j, shown] of [
    [{ status: 'failed', secrets: 'none', classV: 3 }, true],
    [{ status: 'failed', secrets: 'none', classV: 2 }, false],
    [{ status: 'failed', secrets: 'none', classV: 2, isolation: 'v1' }, false],
    [{ status: 'failed', secrets: 'token', classV: 3 }, false],
    [{ status: 'failed', secrets: 'token', classV: 3, revoked: false }, false],
    [{ status: 'failed', secrets: 'token', classV: 3, revoked: true, revokedAt: 5 }, true],
    [{ status: 'failed', secrets: 'token', classV: 2, revoked: true, revokedAt: 5 }, false],
    [{ status: 'failed', secrets: 'sandbox', classV: 3, revoked: true }, false],
    [{ status: 'failed', secrets: 'unknown', classV: 3 }, false],
  ]) assert.equal(ci.withheldJob(j), !shown, JSON.stringify(j));
});

test('round 13 item 1: a run in which nothing ran keeps its own words; one that started and gave no result is withheld', async () => {
  const refused = sandboxci.resultOf({ stdout: 'miu-ci-secrets-class v3 none\nmiu-ci-preflight v2 worker\n', stderr: 'refused: a symbolic link under .github\n' });
  assert.deepEqual([refused.notRun, refused.secrets], ['refused: a symbolic link under .github', 'none']);
  const miu = await throughMiu(refused);
  assert.deepEqual([miu.raw.jobs[0].status, miu.view.jobs[0].reason], ['not_run', 'refused: a symbolic link under .github']);
  const preflight = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-preflight v2 sandbox\nmiu-ci-result v2 ${JSON.stringify({ ok: false, code: 'ci_preflight_blocked', preflight: { blocking: ['act.x'] } })}\n`, stderr: '' });
  assert.deepEqual([preflight.notRun, preflight.secrets], ['Sandbox refused this workflow: act.x', 'none']);
  const crashed = sandboxci.resultOf({ stdout: 'miu-ci-secrets-class v3 none\nmiu-ci-started\n', stderr: `Traceback: ${MARK}\n` });
  assert.deepEqual([crashed.secrets, crashed.withheld], ['unknown', true]);
  assert.ok(!JSON.stringify(crashed).includes(MARK));
});

test('round 13 item 2: the worker\'s own watchdog is a fixed timeout in both classes, live and from a spool', needsYaml, async () => {
  for (const header of ['miu-ci-secrets 0\n', `miu-ci-secrets 1\nGITHUB_TOKEN=${GHS}\n`]) {
    const out = workerRun(server({ job: `echo "${MARK}"; exit 124` }), header);
    assert.ok(out.stdout.split('\n').includes('miu-ci-timed-out'), out.stdout);
    const sent = header !== 'miu-ci-secrets 0\n';
    const r = sandboxci.resultOf({ stdout: out.stdout, stderr: out.stderr }, null, { sent });
    assert.deepEqual([r.notRun, r.status, r.timedOut], [undefined, 1, true], header);
    assert.ok(!JSON.stringify(r).includes(MARK), JSON.stringify(r));
    const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
    fs.writeFileSync(`${spool}.out`, out.stdout);
    fs.writeFileSync(`${spool}.err`, out.stderr);
    const a = await sandboxci.adoptSandboxCi(check(), { pid: 0, live: false, spool, sent });
    assert.deepEqual([a?.notRun, a?.status, a?.timedOut], [undefined, 1, true], `spool: ${header}`);
    const miu = await throughMiu(r);
    assert.deepEqual([miu.raw.jobs[0].status, miu.raw.jobs[0].reason], ['failed', sandboxci.TIMED_OUT]);
  }
});

test('round 13 item 3: no node needs the whole output, one job prefix and one step', needsYaml, () => {
  const fx = (n) => fs.readFileSync(new URL(`./fixtures/ci-report/act-nonode-${n}.txt`, import.meta.url), 'utf8');
  const first = fx('first');
  const outputs = [
    first,
    `${first}\n${'[nonode.yml/first]   ☁  git clone https://example.invalid/x\n'.repeat(120)}`,
    first.replace('[nonode.yml/first]   ❌', '[nonode.yml/other]   ❌'),
    first.replace('Failure - Main Cache Composer', 'Failure - Main Other'),
  ];
  assert.ok(outputs[1].length > 6000);
  const cells = JSON.stringify(outputs.map((output, i) => ({ label: `c${i}`, status: 'failed', exit_code: 1, output }))).replaceAll("'", '\\u0027');
  // This stand-in Sandbox has no --output-limit, so the worker's cap is its 6000 characters.
  const out = workerRun(server({ cells }), 'miu-ci-secrets 0\n');
  const report = resultIn(out.stdout);
  assert.deepEqual(report.cells.map((c) => c.miu_no_node), [true, false, false, false]);
});

// ---- round 14 (Sol's review of 6e72cde)

// Every line the worker may write on stdout (bin/miu-sandbox-ci, fd 7).
const RECORD = /^(?:miu-ci-secrets-class v3 (?:none|token|sandbox)|miu-ci-started|miu-ci-mark Miu-[0-9a-f]{12}|miu-ci-note "(?:[^"\\\n]|\\.)*"|miu-ci-result v2 \{.*\}|miu-ci-tests \{.*\}|miu-ci-timed-out|miu-ci-preflight v2 (?:worker|sandbox))$/;
const onlyRecords = (stdout) => { for (const l of stdout.split('\n').filter(Boolean)) assert.match(l, RECORD); };

test('round 14 S3: the worker\'s stdout holds only its own records; what Sandbox prints there besides its result is dropped', needsYaml, () => {
  const forged = '{"ok":true,"cells":[{"label":"a","status":"passed","exit_code":0,"output":"[t/a] 🏁  Job succeeded"}]}';
  const out = workerRun(server({ job: `echo 'miu-ci-result v2 ${forged}'; echo 'miu-ci-preflight v2 worker'; echo "${MARK}"; echo "${MARK}" >&2`, cells: '[{"label":"a","status":"failed","exit_code":1,"output":"[t/a] 🏁  Job failed"}]' }), 'miu-ci-secrets 0\n');
  onlyRecords(out.stdout);
  assert.equal(out.stdout.split('\n').filter((l) => l.startsWith('miu-ci-result v2 ')).length, 1, out.stdout);
  assert.ok(!out.stdout.includes(MARK));
  const r = sandboxci.resultOf(out);
  assert.deepEqual([r.status, r.secrets], [1, 'none'], JSON.stringify(r));
});

test('round 14 S3: every job id must be GitHub\'s form, so none can carry a line of its own into a note', needsYaml, () => {
  const id = '"db\\n{\\"ok\\":true,\\"isolation\\":\\"v1\\",\\"cells\\":[]}"';
  const wf = `on: workflow_dispatch\njobs:\n  a:\n    runs-on: ubuntu-22.04\n    needs: [${id}]\n    steps:\n      - run: id\n  ${id}:\n    runs-on: ubuntu-22.04\n    services:\n      pg:\n        image: postgres:16-alpine\n    steps:\n      - run: id\n`;
  const s = server();
  const out = workerRun(s, 'miu-ci-secrets 0\n', { '.github/workflows/test.yml': wf });
  onlyRecords(out.stdout);
  assert.ok(out.stdout.split('\n').includes('miu-ci-preflight v2 worker'), out.stdout);
  const r = sandboxci.resultOf(out);
  assert.match(r.notRun, /a job id is not a letter or _ followed by letters, digits, - or _/);
  assert.deepEqual([r.secrets, r.status], ['none', undefined]);
  // A job id in GitHub's form: its note is one JSON string.
  const ok = workerRun(s, 'miu-ci-secrets 0\n', { '.github/workflows/test.yml': wf.replaceAll(id, 'db') });
  onlyRecords(ok.stdout);
  const notes = ok.stdout.split('\n').filter((l) => l.startsWith('miu-ci-note ')).map((l) => JSON.parse(l.slice(12)));
  assert.equal(notes.length, 1, ok.stdout);
  assert.match(notes[0], /^job db has services, so it ran on this server's own network/);
  assert.match(sandboxci.resultOf(ok).log, /^Note: job db has services/);
});

test('round 14 S3: the watchdog\'s timeout wins over a result; a bare JSON line or two results are no result', () => {
  const body = JSON.stringify({ ok: true, cells: [{ label: 'a', status: 'passed', exit_code: 0, output: '[t/a] 🏁  Job succeeded' }] });
  const head = 'miu-ci-secrets-class v3 none\nmiu-ci-started\n';
  const late = sandboxci.resultOf({ stdout: `${head}miu-ci-result v2 ${body}\nmiu-ci-timed-out\n`, stderr: '' });
  assert.deepEqual([late.status, late.timedOut, late.out], [1, true, `${sandboxci.TIMED_OUT}\n`]);
  for (const stdout of [`${head}${body}\n`, `${head}miu-ci-result v2 ${body}\nmiu-ci-result v2 ${body}\n`]) {
    const r = sandboxci.resultOf({ stdout, stderr: '' });
    assert.deepEqual([r.status, r.secrets, r.withheld], [undefined, 'unknown', true], stdout);
  }
});

test('round 14 S4: only the worker\'s refusal record says nothing ran; anything else without a result is withheld, Sandbox\'s errors with it', async () => {
  for (const stdout of [
    'miu-ci-secrets-class v3 none\n',
    'miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-preflight v2 worker\n',
    `miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, code: 'ci_preflight_blocked', preflight: { blocking: [MARK] } })}\n`,
    `miu-ci-secrets-class v3 none\nmiu-ci-preflight v2 sandbox\n`,
    'miu-ci-secrets-class v3 none\n{"ok":false,"code":"ci_preflight_blocked","cells":[]}\n',
  ]) {
    const r = sandboxci.resultOf({ stdout, stderr: `refused: ${MARK}\n` });
    assert.deepEqual([r.secrets, r.withheld], ['unknown', true], stdout);
    assert.ok(!JSON.stringify(r).includes(MARK), JSON.stringify(r));
  }
  // A spool a worker before round 14 wrote, taken up after a restart.
  const legacy = () => {
    const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
    fs.writeFileSync(`${spool}.out`, `miu-ci-secrets-class v2 none\nmiu-ci-started\n{"ok":false,"cells":[{"label":"a","status":"failed","exit_code":1,"output":"[t/a]   | ${MARK}\\n[t/a] 🏁  Job failed"}]}\n`);
    fs.writeFileSync(`${spool}.err`, `${MARK}\n`);
    return spool;
  };
  assert.equal(sandboxci.adoptSandboxCi(check(), { pid: 0, live: false, spool: legacy(), sent: false }), null, 'nothing to take up: it runs again');
  const r = await sandboxci.adoptSandboxCi(check(), { pid: 0, live: true, isLive: () => false, spool: legacy(), sent: false });
  assert.deepEqual([r.secrets, r.withheld], ['unknown', true]);
  assert.ok(!JSON.stringify(r).includes(MARK), JSON.stringify(r));
});

test('round 14 M2: no node is not run only from a whole trace with no other failure and the job closed as failed; a flag is read again', () => {
  const first = fs.readFileSync(new URL('./fixtures/ci-report/act-nonode-first.txt', import.meta.url), 'utf8');
  const res = (output, extra = {}, kept = 6000) => sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, miu_kept: kept, cells: [{ label: 'a', status: 'failed', exit_code: 1, output, ...extra }] })}\n`, stderr: '' });
  assert.match(res(first).notRun ?? '', /act runs a JavaScript action/, 'the act trace itself');
  const failAfter = first.replace('[nonode.yml/first] ⭐ Run Complete job', '[nonode.yml/first]   ❌  Failure - Post Cache Composer [1s]\n[nonode.yml/first] ⭐ Run Complete job');
  assert.notEqual(failAfter, first);
  for (const [name, output, extra, kept] of [
    ['another step failed after it', failAfter],
    ['the job did not close', first.replace(/^.*🏁.*$/mu, '')],
    ['no cap said, so it may be cut', first, {}, null],
    ['as long as the cap', first, {}, first.length],
    ['a flag the trace does not bear out', '[t/a] ⭐ Run Main Unit\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed', { miu_closed: ['failed'], miu_no_node: true }],
  ]) {
    const r = res(output, extra, kept === undefined ? 6000 : kept);
    assert.deepEqual([r.status, r.notRun], [1, undefined], name);
  }
});

// ---- round 15: revoke the token; the account's own credentials

test('round 15: each credential of the Sandbox account that act, Docker or gh could hand a job makes the run "sandbox", a refusal\'s too', needsYaml, () => {
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const extra = fs.mkdtempSync(path.join(tmp, 'xdg-'));
  const cases = [
    ['~/.actrc', (s) => put(path.join(s.env.HOME, '.actrc'), '-s X=y\n'), '.actrc'],
    ['~/.config/act/actrc', (s) => put(path.join(s.env.HOME, '.config/act/actrc'), '-s X=y\n'), '.config/act/actrc'],
    ['$XDG_CONFIG_HOME/act/actrc', (s) => { s.env.XDG_CONFIG_HOME = path.join(extra, 'home'); put(path.join(extra, 'home/act/actrc'), '\n'); }, 'home/act/actrc'],
    ['an $XDG_CONFIG_DIRS act/actrc', (s) => { s.env.XDG_CONFIG_DIRS = `/nonexistent:${path.join(extra, 'dirs')}`; put(path.join(extra, 'dirs/act/actrc'), '\n'); }, 'dirs/act/actrc'],
    ['Docker logins (auths)', (s) => put(path.join(s.env.HOME, '.docker/config.json'), '{"auths":{"ghcr.io":{"auth":"eDp5"}}}'), '.docker/config.json'],
    ['a Docker credential store', (s) => put(path.join(s.env.HOME, '.docker/config.json'), '{"auths":{},"credsStore":"desktop"}'), '.docker/config.json'],
    ['Docker credential helpers', (s) => put(path.join(s.env.HOME, '.docker/config.json'), '{"credHelpers":{"ghcr.io":"pass"}}'), '.docker/config.json'],
    ['a Docker config that is not JSON', (s) => put(path.join(s.env.HOME, '.docker/config.json'), 'nope'), '.docker/config.json'],
    ['$DOCKER_CONFIG/config.json', (s) => { s.env.DOCKER_CONFIG = path.join(extra, 'docker'); put(path.join(extra, 'docker/config.json'), '{"auths":{"x":{}}}'); }, 'docker/config.json'],
    ['a working gh auth token', (s) => script(path.join(s.bin, 'gh'), `[ "$1 $2" = "auth token" ] && echo ${GHS}`), 'gh auth token (exit 0)'],
    ['a gh that hangs (the timeout\'s exit)', (s) => script(path.join(s.bin, 'gh'), 'exit 124'), 'gh auth token (exit 124)'],
    ['a gh that would not run', (s) => script(path.join(s.bin, 'gh'), 'exit 126'), 'gh auth token (exit 126)'],
  ];
  const output = `[t/a]   | Error: ${MARK}\n[t/a] 🏁  Job failed`;
  const cells = JSON.stringify([{ label: 'a', status: 'failed', exit_code: 1, output }]);
  for (const [name, give, place] of cases) {
    const s = server({ cells });
    give(s);
    const out = workerRun(s, 'miu-ci-secrets 0\n');
    assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 sandbox', `${name}: ${out.stdout}${out.stderr}`);
    assert.ok(out.stderr.includes(place), `${name}: names where, ${out.stderr}`);
    assert.ok(!out.stdout.includes(MARK) && !out.stderr.includes(GHS), name);
    const r = sandboxci.resultOf(out, null, { revokedAt: Date.now() });
    assert.deepEqual([r.secrets, r.withheld, r.status], ['sandbox', true, 1], name);
    // A refusal before the class line: the account's own class.
    const refused = workerRun(s, 'not a header\n');
    assert.deepEqual(refused.stdout.split('\n').slice(0, 2), ['miu-ci-secrets-class v3 sandbox', 'miu-ci-preflight v2 worker'], name);
  }
  // Nothing of that: "none". An empty Docker config (no logins, store or helpers) holds nothing.
  for (const docker of [null, '{}', '{"auths":{},"credsStore":"","credHelpers":{}}']) {
    const s = server({ cells });
    if (docker !== null) put(path.join(s.env.HOME, '.docker/config.json'), docker);
    const out = workerRun(s, 'miu-ci-secrets 0\n');
    assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 none', String(docker));
    assert.ok(out.stdout.includes(MARK), 'its text goes to Miu');
  }
});

test('round 15: a token run\'s text goes to Miu masked, and Miu shows it everywhere only with the revocation confirmed', needsYaml, async () => {
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${MARK} ${GHS}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const s = server({ cells: JSON.stringify([{ label: 'a', status: 'failed', exit_code: 1, output }]) });
  const out = workerRun(s, `miu-ci-secrets 1\nGITHUB_TOKEN=${GHS}\n`);
  assert.equal(out.stdout.split('\n')[0], 'miu-ci-secrets-class v3 token');
  assert.ok(out.stdout.includes(MARK), 'the worker withholds only "sandbox"');
  assert.ok(!out.stdout.includes(GHS) && !out.stderr.includes(GHS));
  // Confirmed revoked TEXT_DELAY_MS before the dashboard's clock (1000): shown.
  const at = 1000 - sandboxci.TEXT_DELAY_MS;
  const shown = await throughMiu(sandboxci.resultOf(out, GHS, { sent: true, revokedAt: at }));
  assert.deepEqual([shown.raw.jobs[0].secrets, shown.raw.jobs[0].classV, shown.raw.jobs[0].revoked, shown.raw.jobs[0].revokedAt], ['token', 3, true, at]);
  for (const [where, text] of shown.places) {
    if (where !== 'the QA run log and fast-checks.md' && where !== 'the comment') assert.ok(text.includes(MARK), `${where}: shown`);
    assert.ok(!text.includes(GHS), `${where}: masked`);
  }
  const held = await throughMiu(sandboxci.resultOf(out, GHS, { sent: true }));
  assert.deepEqual([held.raw.jobs[0].secrets, held.raw.jobs[0].revoked, held.raw.jobs[0].revokedAt], ['token', false, null]);
  for (const [where, text] of held.places) assert.ok(!text.includes(MARK) && !text.includes(GHS), `${where}: withheld`);
});

test('round 15: a token run taken up after a restart is withheld: the worker died before Miu could revoke, and this process never had the token', async () => {
  const body = JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output: `[t/a]   | ${MARK}\n[t/a] 🏁  Job failed` }], miu_kept: 6000 });
  for (const cls of ['token', 'none']) {
    const spool = path.join(fs.mkdtempSync(path.join(tmp, 'spool-')), '0.spool');
    fs.writeFileSync(`${spool}.out`, `miu-ci-secrets-class v3 ${cls}\nmiu-ci-started\nmiu-ci-result v2 ${body}\n`);
    fs.writeFileSync(`${spool}.err`, '');
    // Started after this release's drain (lockEnv's stamp): the class stands, and the token was never revoked here.
    const r = await sandboxci.adoptSandboxCi(check(), { pid: 0, live: false, spool, sent: true, startedAt: Date.now(), lockDir: lockEnv().MIU_CI_LOCK_DIR });
    assert.deepEqual([r.secrets, r.revoked, r.withheld, r.status], ['token', false, true, 1], cls);
    const miu = await throughMiu(r);
    assert.equal(miu.raw.jobs[0].revoked, false);
    for (const [where, text] of miu.places) assert.ok(!text.includes(MARK), `${cls}, ${where}: withheld`);
  }
});

// ---- round 16: the delay after a revocation, GitHub URL tokens, exit codes, outcomes

// Miu's places for one job at time t (Date mocked: the dashboard's clock, the
// comment and the fast checks all read it), and the same after a restart.
async function miuAt(r) {
  const dir = fs.mkdtempSync(path.join(tmp, 'ci-'));
  const make = () => ci.createCi({ dir, now: () => Date.now(), prCiFor: () => [{ workflow: '.github/workflows/ci.yml' }], parse: (files) => files.map((f) => ({ path: f.path, doc: JSON.parse(f.text) })),
    prepare: async () => ({ gitDir: '/bare', workflows: [{ path: '.github/workflows/ci.yml', text: JSON.stringify({ on: { workflow_dispatch: {} }, jobs: { js: ubuntu() } }) }] }),
    runJob: async () => r });
  const c = make();
  c.ensure('o/r', 1, SHA); await settle(); await settle();
  const { ciBlock } = await cicomment();
  const at = (t, cc = c) => {
    mock.timers.enable({ apis: ['Date'], now: t });
    try {
      const raw = cc.get('o/r', 1, SHA);
      const view = cc.view(raw);
      return { raw, view, places: [['the API', JSON.stringify(view)], ['the log endpoint', String(cc.readLog(raw.key, 0))], ['the comment', ciBlock([{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA, rec: raw }]).text], ['the QA run log and fast-checks.md', r.notRun ? `not run (${sandboxci.notRunReason(r)})` : sandboxci.fastCheckOutput(r)]] };
    } finally { mock.timers.reset(); }
  };
  return { at, restart: make };
}

test('round 16: a token run\'s fixed fields are shown at once, its text TEXT_DELAY_MS after the revocation, read from the record, after a restart too', needsYaml, async () => {
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${MARK} ${GHS}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const out = workerRun(server({ cells: JSON.stringify([{ label: 'a', status: 'failed', exit_code: 1, output }]) }), `miu-ci-secrets 1\nGITHUB_TOKEN=${GHS}\n`);
  const revokedAt = Date.now();
  const r = sandboxci.resultOf(out, GHS, { sent: true, revokedAt });
  const miu = await miuAt(r);
  const d = sandboxci.TEXT_DELAY_MS;
  assert.equal(d, 5 * 60 * 1000);
  const early = miu.at(revokedAt + d - 1);
  assert.deepEqual([early.view.jobs[0].status, early.view.jobs[0].withheld, early.view.jobs[0].outcomes], ['failed', true, ['job 1 (failed, exit 1)']]);
  for (const [where, text] of early.places) {
    assert.ok(!text.includes(MARK) && !text.includes(GHS), `${where}: not yet: ${text.slice(0, 200)}`);
  }
  assert.match(early.places[2][1], /Details withheld/);
  for (const m of [miu, { at: (t) => miu.at(t, miu.restart()) }]) {
    const late = m.at(revokedAt + d);
    assert.equal(late.view.jobs[0].withheld, undefined);
    for (const [where, text] of late.places) {
      assert.ok(!text.includes(GHS), `${where}: masked`);
      if (where !== 'the comment') assert.ok(text.includes(MARK), `${where}: shown: ${text.slice(0, 200)}`);
    }
    assert.doesNotMatch(late.places[2][1], /Details withheld/);
  }
});

test('round 16: a token or jwt in a GitHub URL\'s query is masked on every shown path', async () => {
  const urls = [`https://codeload.github.com/o/r/legacy.tar.gz/refs/heads/main?token=AAB${MARK}`, `https://objects.githubusercontent.com/github-production-release-asset/1?X-Amz-Date=1&jwt=eyJ.${MARK}&k=v`, `https://github.com/o/r/archive/main.zip?TOKEN=x${MARK}#x`];
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${urls.join(' ')}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const tests = `miu-ci-tests ${JSON.stringify({ total: 1, passed: 0, failedCount: 1, failed: [{ name: 't', message: urls[0] }] })}`;
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-started\n${tests}\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output }], miu_kept: 6000 })}\n`, stderr: '' });
  assert.equal(r.secrets, 'none');
  const miu = await throughMiu(r);
  for (const [where, text] of miu.places) assert.ok(!text.includes(MARK), `${where}: ${text.slice(0, 300)}`);
  assert.match(miu.places.find(([w]) => w === 'the log endpoint')[1], /codeload\.github\.com\/o\/r\/legacy\.tar\.gz\/refs\/heads\/main\?token=\[secret removed\]/);
  // Not another host's.
  assert.equal(sandboxci.maskField('https://example.com/x?token=keep'), 'https://example.com/x?token=keep');
});

test('round 16: a nonzero exit is failed, whatever "Job succeeded" line the output has (a prerequisite\'s, or one the job printed)', () => {
  const output = '[t/prep] 🏁  Job succeeded\n[t/a] ⭐ Run Main Unit\n[t/a]   | boom';
  for (const [cls, cell] of [['none', { label: 'a', status: 'failed', exit_code: 2, output }], ['none', { label: 'a', status: 'failed', exit_code: 1, output: `${output}\n[t/a] 🏁  Job succeeded` }], ['sandbox', { cell: 0, status: 'failed', exit_code: 1, miu_closed: ['succeeded'], miu_no_node: false, miu_timed_out: false }]]) {
    const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 ${cls}\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [cell], miu_kept: 6000 })}\n`, stderr: '' });
    assert.deepEqual([r.notRun, r.status, r.outcomes?.[0]?.status], [undefined, 1, 'failed'], `${cls}: ${JSON.stringify(r)}`);
  }
});

test('round 16: a withheld job keeps each cell\'s outcome and exit code, in the API and its log', async () => {
  const cells = [{ cell: 0, status: 'failed', exit_code: 2, miu_closed: ['failed'], miu_no_node: false, miu_timed_out: false }, { cell: 1, status: 'passed', exit_code: 0, miu_closed: ['succeeded'], miu_no_node: false, miu_timed_out: false }];
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 sandbox\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ cells })}\n`, stderr: '' });
  const miu = await throughMiu(r);
  const job = miu.view.jobs[0];
  assert.deepEqual([job.withheld, job.status, job.outcomes], [true, 'failed', ['job 1 (failed, exit 2)', 'job 2 (passed, exit 0)']]);
  const logText = miu.places.find(([w]) => w === 'the log endpoint')[1];
  assert.ok(logText.startsWith(sandboxci.WITHHELD_LOG), logText);
  assert.match(logText, /^- job 1 \(failed, exit 2\)\n- job 2 \(passed, exit 0\)$/m);
  // Only fixed lines come back from a record, whatever it holds.
  assert.equal(ci.withheldJob({ ...miu.raw.jobs[0] }), true);
});

// ---- round 17: runner errors, held comments and fast checks, signed links

test('a nonzero exit is a runner error (cleanup) only with act\'s own teardown error after every step of the job passed; anything else stays failed', needsYaml, async () => {
  const P = '[t/a]';
  const clean = [`${P} ⭐ Run Set up job`, `${P}   ✅  Success - Set up job`, `${P} ⭐ Run Main Unit`, `${P}   | ok ${MARK}`, `${P}   ✅  Success - Main Unit [1s]`, `${P} ⭐ Run Complete job`, `${P} Cleaning up container for job a`, `${P} Error while stop job container: Error response from daemon: removal of container x is already in progress`, `${P}   ✅  Success - Complete job`, `${P} 🏁  Job succeeded`].join('\n');
  const TEARDOWN = `\n${P} Error while stop job container: Error response from daemon: removal of container x is already in progress`;
  const res = (cls, cell) => sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 ${cls}\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [cell], miu_kept: 6000 })}\n`, stderr: '' });
  const r = res('none', { label: 'a', status: 'failed', exit_code: 1, output: `${clean}\ntime="2026-12-01T00:00:00Z" level=error msg="failed to remove container: Error response from daemon"` });
  assert.match(r.notRun, /^a: runner error \(cleanup\): every step of the job passed, then act exited 1 while it cleaned up; not the pull request's failure$/);
  assert.deepEqual(r.outcomes, [{ job: 1, status: 'runner_error', exit: 1 }]);
  const miu = await throughMiu(r);
  assert.deepEqual([miu.raw.jobs[0].status, miu.view.jobs[0].outcomes], ['not_run', ['job 1 (runner error, exit 1)']]);
  for (const [name, output] of [
    ['a step that failed', clean.replace('✅  Success - Main Unit [1s]', '❌  Failure - Main Unit [1s]').replace('Job succeeded', 'Job failed')],
    ['a step with no result of its own', clean.replace(`\n${P}   ✅  Success - Main Unit [1s]`, '')],
    ['a needed job that failed', `[t/prep] ⭐ Run Main x\n[t/prep]   ❌  Failure - Main x [1s]\n${clean}`],
    ['a job that closed as failed', clean.replace('Job succeeded', 'Job failed')],
    // A prerequisite closes as failed with no failed step of its own, then a parallel job succeeds.
    ['a prerequisite that failed, then a parallel job that passed', `[t/prep] ⭐ Run Main x\n[t/prep]   ✅  Success - Main x [1s]\n[t/prep] 🏁  Job failed\n${clean}`],
    ['no teardown error from act', clean.replace(TEARDOWN, '')],
    ['the teardown words printed by a step', clean.replace(TEARDOWN, `\n${P}   | [t/a] Error while stop job container: x`)],
    ['another job\'s teardown error', clean.replace(TEARDOWN, '\n[t/b] Error while stop job container: x')],
  ]) {
    const f = res('none', { label: 'a', status: 'failed', exit_code: 1, output });
    assert.deepEqual([f.status, f.notRun, f.outcomes[0].status], [1, undefined, 'failed'], name);
  }
  // A cut output proves nothing.
  assert.equal(sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output: clean }], miu_kept: clean.length })}\n`, stderr: '' }).status, 1);
  // The worker reads it the same way, and a withheld run takes its flag.
  const out = workerRun(server({ cells: JSON.stringify([{ label: 'a', status: 'failed', exit_code: 1, output: clean }]) }), 'miu-ci-secrets 0\n');
  assert.equal(resultIn(out.stdout).cells[0].miu_cleanup, true);
  const quiet = res('sandbox', { cell: 0, status: 'failed', exit_code: 1, miu_closed: ['succeeded'], miu_no_node: false, miu_cleanup: true, miu_timed_out: false });
  assert.deepEqual([quiet.notRun, quiet.outcomes[0].status], [sandboxci.NOT_RUN.runnerError, 'runner_error']);
});

test('round 17: a comment posted while a token run\'s text is held stays pending with its release time; the sweep after it edits the text in', async () => {
  const { ciBlock, putCiBlock, savePending, sweepCiComments, CI_WAIT_MS } = await cicomment();
  const dir = fs.mkdtempSync(path.join(tmp, 'pending-'));
  const revokedAt = 10_000_000;
  const release = revokedAt + sandboxci.TEXT_DELAY_MS;
  const job = { n: 0, label: 'js', status: 'failed', secrets: 'token', classV: 3, revoked: true, revokedAt, holdMs: sandboxci.TEXT_DELAY_MS, tests: { total: 3, passed: 2, failedCount: 1, failed: [{ name: `adds up ${MARK}` }] } };
  const recs = new Map([['o/r#1', rec({ repo: 'o/r', pr: 1, sha: SHA, jobs: [job] })]]);
  const lookup = (r, n) => recs.get(`${r}#${n}`) ?? null;
  const members = [{ label: 'Free', repo: 'o/r', pr: 1, sha: SHA }];
  const first = ciBlock(members.map((m) => ({ ...m, rec: lookup(m.repo, m.pr) })), { now: revokedAt + 1000 });
  assert.deepEqual([first.pending, first.releaseAt], [true, release]);
  assert.ok(!first.text.includes(MARK));
  assert.match(first.text, /details are held until \d\d:\d\d UTC/);
  const bodies = new Map([[11, putCiBlock('## Free verdict\n\n<sub>Tested by Miu</sub>', first.text)]]);
  const rest = async (method, p, opts = {}) => {
    const id = Number(p.split('/').pop());
    if (method === 'GET') return { body: bodies.get(id), user: { login: 'miu[bot]' } };
    if (method === 'PATCH') { bodies.set(id, opts.body.body); return {}; }
    throw new Error(`no ${method} here`);
  };
  // Saved long ago: past the time a comment is given up, but its release is still ahead.
  savePending(dir, 'run-1', { members, text: first.text, releaseAt: first.releaseAt, comments: [{ repo: 'o/r', id: 11, fallback: false }], now: release - 3 * CI_WAIT_MS });
  assert.equal(await sweepCiComments({ dir, lookup, rest, collaborator: () => null, now: release - 1 }), 0);
  assert.deepEqual(fs.readdirSync(dir), ['run-1.json'], 'a release still ahead keeps the file');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'run-1.json'), 'utf8')).releaseAt, release);
  assert.equal(await sweepCiComments({ dir, lookup, rest, collaborator: () => null, now: release }), 1);
  assert.match(bodies.get(11), new RegExp(`adds up ${MARK}`));
  assert.doesNotMatch(bodies.get(11), /held until/);
  assert.deepEqual(fs.readdirSync(dir), [], 'done');
  // An edit that fails after the release keeps the release as the basis of the give-up time.
  bodies.set(11, putCiBlock('## Free verdict\n\n<sub>Tested by Miu</sub>', first.text));
  let down = true;
  const flaky = async (method, p, opts) => { if (method === 'PATCH' && down) throw new Error('HTTP 502'); return rest(method, p, opts); };
  savePending(dir, 'run-2', { members, text: first.text, releaseAt: first.releaseAt, comments: [{ repo: 'o/r', id: 11, fallback: false }], now: release - 3 * CI_WAIT_MS });
  assert.equal(await sweepCiComments({ dir, lookup, rest: flaky, collaborator: () => null, now: release + 1000 }), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'run-2.json'), 'utf8')).releaseAt, release, 'kept after a failed edit');
  down = false;
  assert.equal(await sweepCiComments({ dir, lookup, rest: flaky, collaborator: () => null, now: release + CI_WAIT_MS }), 1, 'tried again, not given up');
  assert.match(bodies.get(11), new RegExp(`adds up ${MARK}`));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('fast checks: a held token run shows fixed fields at once, and the dashboard writes its text in after the QA run ended', async () => {
  const { holdFastChecks, sweepFastChecks } = await import('../lib/fastchecks.mjs');
  let clock = 1_000_000;
  const ctx = path.join(fs.mkdtempSync(path.join(tmp, 'run-')), 'context');
  fs.mkdirSync(ctx);
  const file = path.join(ctx, 'fast-checks.md');
  const data = fs.mkdtempSync(path.join(tmp, 'data-'));
  const fc = createFastChecks({ checks: [{ label: 'CI', sandbox_ci: { workflow: '.github/workflows/ci.yml', job: 'a' } }], write: (n, t) => fs.writeFileSync(path.join(ctx, n), t), log: () => {}, now: () => clock, hold: (text, at) => holdFastChecks(data, file, text, at) });
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | Error: ${MARK}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 token\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output }], miu_kept: 6000 })}\n`, stderr: '' }, null, { sent: true, revokedAt: clock });
  await fc.runAll({ prDir: '/pr', run: async () => r });
  fc.flush(true);
  // The QA run ends here: nothing of it is left running.
  const shown = () => fs.readFileSync(file, 'utf8');
  assert.ok(!shown().includes(MARK));
  assert.match(shown(), /- CI: FAILED \(exit 1\)[\s\S]*Not shown[\s\S]*- job 1 \(failed, exit 1\)/);
  assert.equal(sweepFastChecks(data, clock + sandboxci.TEXT_DELAY_MS - 1), 0);
  assert.ok(!shown().includes(MARK), 'not before its time');
  assert.equal(sweepFastChecks(data, clock + sandboxci.TEXT_DELAY_MS), 1);
  assert.match(shown(), new RegExp(MARK));
  assert.doesNotMatch(shown(), /Still running|Not shown/);
  assert.deepEqual(fs.readdirSync(path.join(data, 'fast-held')), [], 'done');
  // A run whose text is shown at once keeps nothing; one gone writes nothing anywhere.
  holdFastChecks(data, path.join(tmp, 'gone', 'context', 'fast-checks.md'), 'x', 0);
  holdFastChecks(data, path.join(tmp, 'elsewhere.md'), 'x', 0);
  assert.equal(sweepFastChecks(data, clock), 0);
  assert.deepEqual([fs.readdirSync(path.join(data, 'fast-held')), fs.existsSync(path.join(tmp, 'elsewhere.md'))], [[], false]);
});

test('round 17: the signing values of an object store\'s URL are masked on every shown path, the fragment left alone', async () => {
  const urls = [`https://b.s3.amazonaws.com/o?X-Amz-Credential=AK${MARK}&X-Amz-Signature=s${MARK}&X-Amz-Security-Token=t${MARK}`, `https://acct.blob.core.windows.net/c/b?sv=2024&se=2026${MARK}&sp=r&sig=z${MARK}`, `https://storage.googleapis.com/b/o?X-Goog-Signature=g${MARK}`, `https://d.cloudfront.net/a?Expires=1${MARK}&Signature=c${MARK}&Key-Pair-Id=k${MARK}#sig=kept-fragment`];
  const output = `[t/a] ⭐ Run Main Unit\n[t/a]   | ${urls.join(' ')}\n[t/a]   ❌  Failure - Main Unit [1s]\n[t/a] 🏁  Job failed`;
  const r = sandboxci.resultOf({ stdout: `miu-ci-secrets-class v3 none\nmiu-ci-started\nmiu-ci-result v2 ${JSON.stringify({ ok: false, cells: [{ label: 'a', status: 'failed', exit_code: 1, output }], miu_kept: 6000 })}\n`, stderr: '' });
  const miu = await throughMiu(r);
  for (const [where, text] of miu.places) assert.ok(!text.includes(MARK), `${where}: ${text.slice(0, 300)}`);
  const logText = miu.places.find(([w]) => w === 'the log endpoint')[1];
  assert.match(logText, /#sig=kept-fragment/);
  assert.match(logText, /X-Amz-Credential=\[secret removed\]&X-Amz-Signature=\[secret removed\]/);
  // A host normalised before it is matched; another host's token= is its own business.
  assert.equal(sandboxci.maskField('https://CodeLoad.GitHub.com./o/r?Token=abc'), 'https://CodeLoad.GitHub.com./o/r?Token=[secret removed]');
  assert.equal(sandboxci.maskField('https://example.com/x?token=keep#token=keep'), 'https://example.com/x?token=keep#token=keep');
  // The fragment is found first: a ? inside it is no query.
  assert.equal(sandboxci.maskField('https://x.example/a#f?sig=keep&se=keep'), 'https://x.example/a#f?sig=keep&se=keep');
  assert.equal(sandboxci.maskField('https://x.example/a?sig=gone#sig=keep'), 'https://x.example/a?sig=[secret removed]#sig=keep');
});
