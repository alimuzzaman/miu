// CI for every pull request Miu tests, beside the QA run.
//
// A pull request has CI when its head has workflows in .github/workflows that
// run for pull requests (or pushes). Each job, and each matrix combination,
// that Sandbox CI can run (lib/sandboxci.mjs, bin/miu-sandbox-ci) is one CI
// job here. Jobs from all pull requests share one line and run a few at a
// time (`parallel`); the worker on the server has its own slots and refuses
// when the server is busy, and such a job waits in the line and is tried again.
//
// runs/.ci/<repo>-<pr>-<sha12>.json holds one commit's CI; its logs are in the
// folder of the same name. Nothing here reaches GitHub Actions: no workflow
// is dispatched or re-run there.
import fs from 'node:fs';
import { WITHHELD_LOG, NOT_RUN, TIMED_OUT, fixedReason, textShown, CLASS_V, outcomeLines } from './sandboxci.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sandboxCiProblem, CI_DEFINITION, REPO } from './sandboxci.mjs';

const RUNNERS = ['ubuntu-latest', 'ubuntu-22.04'];
const VALUE = /^[\w.-]+$/;
const KEY = /^\w[\w-]*$/;
const MAX_JOBS = 24;
const RETRY_MS = 60 * 1000;
const WAIT_LIMIT_MS = 2 * 3600 * 1000;
const KEEP_MS = 30 * 24 * 3600 * 1000;
// Raised when what qualifies changes: a record made under older rules is read again.
const CI_RULES = 7;
// Raised when the worker or what it reports changes (bin/miu-sandbox-ci,
// lib/sandboxci.mjs): an open pull request whose newest record is older gets
// its current head run again, a few at a time (refreshStale).
// 1: node for container jobs, test reports, whole logs, Sandbox's blocking ids, the sibling's token.
// 2: failure messages and places, the failed step's reason, Miu's secret values
//    masked at the worker, and the job's secrets class (none, or text withheld).
// A record from before 2 has no class, so it counts as withheld until it runs
// again: counts and NOT_RUN's words only (view, readLog, lib/cicomment.mjs).
// Fast-check files and posted comments from before 2 are not rewritten: on the
// server Miu was built for, /etc/miu/ci-secret-names has been empty since it
// was made (2026-11-17 19:14 UTC, before comments had a CI section), so no
// run since then could name one of Sandbox's own CI secrets. What ran before
// it, and what was checked of that, is in docs/install.md.
// 3: the class marker has a version (v2), and a job that uses github.token
//    gets Miu's token. A worker at 2 could say "none" for a job that got a
//    token, so a record from 2 has no classV and is withheld until it runs
//    again (textShown); this number makes open pull requests run again.
// 4: not released (text only from sb ci run --isolated).
// 5: the class marker is v3: the worker checks the Sandbox account's own act,
//    Docker and gh credentials ("sandbox" when it has any), and a "token"
//    run's text is shown once GitHub confirmed its token revoked (revoked,
//    revokedAt in the record). A record from 3 has a v2 class and is
//    withheld until it runs again. The worker's own watchdog is a timeout;
//    no node needs one step.
export const CI_WORKER = 5;
// A record made by an older worker or under older rules.
export const staleRecord = (rec) => !!rec && (rec.rules !== CI_RULES || rec.worker !== CI_WORKER);
// The worker's answers that mean "not now", not "cannot".
const BUSY = /slots on this server are in use|this server is busy|host apply is in progress|could not take a Sandbox CI slot|CI runs from before Miu last started are still going|held the CI lock/;
// What lib/sandboxci.mjs says when act ran nothing: the job's own `if` was false.
const NO_JOB_RAN = /act reported success, but no job ran/;
const RESTARTED = 'Miu restarted during this job; it runs again';
// Why a queued job waits, as shown: the worker's words when they may be
// shown (textShown of waitSecrets, waitClassV, waitRevoked), else fixed
// words, whatever an older record holds.
const waitFixed = (w) => (w == null ? null : w === RESTARTED ? w : /host apply is in progress/.test(w) ? NOT_RUN.applying : /this server is busy/.test(w) ? NOT_RUN.memory : NOT_RUN.busy);

// ---- reading workflows

// YAML in, plain JSON out, with PyYAML (install.sh adds python3-yaml for
// Sandbox CI). YAML 1.1 reads the key `on` as true, so it is put back. A
// float becomes its text (3.10 is 3.1, as on GitHub). A whole float such as
// an unquoted 8.0 is marked: Sandbox selects it as "8.0" and act as "8", so
// no run of it can be picked out (checked on the server, 2026-11-15).
const PARSE = `
import json, resource, sys, yaml
# A pull request writes this YAML: aliases that expand without end stop here.
try:
    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
except (ValueError, OSError):
    pass
def plain(x):
    if isinstance(x, float):
        return {"wholeFloat": str(x)} if x.is_integer() else str(x)
    if isinstance(x, dict):
        return {k: plain(v) for k, v in x.items()}
    if isinstance(x, list):
        return [plain(v) for v in x]
    return x
out = []
for f in json.load(sys.stdin):
    try:
        d = yaml.safe_load(f["text"])
        if isinstance(d, dict) and True in d and "on" not in d:
            d["on"] = d.pop(True)
        out.append({"path": f["path"], "doc": plain(d)})
    except Exception as e:
        out.append({"path": f["path"], "error": type(e).__name__})
print(json.dumps(out, default=str))
`;
export function parseWorkflows(files) {
  if (!files.length) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-I', '-c', PARSE], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`could not read the workflows: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(/No module named .?yaml/.test(err) ? 'python3-yaml is not installed on this server' : `could not read the workflows: ${err.trim().split('\n').pop() || `python3 exited ${code}`}`));
      try { resolve(JSON.parse(out)); } catch (e) { reject(new Error(`could not read the workflows: ${e.message}`)); }
    });
    child.stdin.end(JSON.stringify(files));
  });
}

// GitHub's filter patterns: * within a path segment, ** across them (and
// **/ also for none), ? and + on the character before (optional, one or
// more), [..] a set of letters, digits and -, ! in front to take a match
// back. The last pattern that matches wins.
function globRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; } }
    else if (c === '*') re += '[^/]*';
    else if ((c === '?' || c === '+') && re && !re.endsWith('(?:.*/)?')) re += c;
    else if (c === '[') { const end = g.indexOf(']', i); const set = end > i ? g.slice(i + 1, end) : null; if (!set || !/^[A-Za-z0-9-]+$/.test(set)) throw new Error(`not a filter pattern: ${g}`); re += `[${set}]`; i = end; }
    else re += c.replace(/[.^${}()|\\\]?+]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
export function filterMatch(patterns, value) {
  let hit = false;
  for (const p of [].concat(patterns ?? [])) {
    if (typeof p !== 'string') continue;
    const neg = p.startsWith('!');
    // A pattern Miu cannot read counts as matching: the workflow runs rather than silently not.
    let match; try { match = globRe(neg ? p.slice(1) : p).test(value); } catch { match = true; }
    if (match) hit = !neg;
  }
  return hit;
}
const PR_TYPES = ['opened', 'synchronize', 'reopened'];

// How a workflow runs for this pull request: { event }, { skip: why } when
// its trigger's filters leave this pull request out, or null when it is not
// a pull request or push workflow at all. base: the branch the pull request
// goes into. changed: its files, when known.
export function triggerOf(on, { base, changed } = {}) {
  const names = typeof on === 'string' ? [on] : Array.isArray(on) ? on : on && typeof on === 'object' ? Object.keys(on) : [];
  const cfg = (name) => (on && typeof on === 'object' && !Array.isArray(on) && on[name] && typeof on[name] === 'object' ? on[name] : {});
  const paths = (c) => {
    if (!Array.isArray(changed)) return null;
    if (c.paths && !changed.some((f) => filterMatch(c.paths, f))) return 'none of its changed files match the workflow\'s paths';
    if (c['paths-ignore'] && changed.length && changed.every((f) => filterMatch(c['paths-ignore'], f))) return 'all of its changed files are in the workflow\'s paths-ignore';
    return null;
  };
  const pull = () => {
    const c = cfg('pull_request');
    if (c.types && ![].concat(c.types).some((t) => PR_TYPES.includes(t))) return { skip: `it runs on pull requests only when ${[].concat(c.types).join(', ')}`, kind: 'trigger' };
    if (base && c.branches && !filterMatch(c.branches, base)) return { skip: `it runs on pull requests into ${[].concat(c.branches).join(', ')}, not ${base}`, kind: 'filter' };
    if (base && c['branches-ignore'] && filterMatch(c['branches-ignore'], base)) return { skip: `its branches-ignore leaves out pull requests into ${base}`, kind: 'filter' };
    const p = paths(c);
    return p ? { skip: p, kind: 'filter' } : { event: 'pull_request' };
  };
  const push = () => {
    const c = cfg('push');
    // A push to a named branch or a tag is a release or a deploy, not this pull request's CI.
    if (c.branches || c['branches-ignore'] || c.tags || c['tags-ignore']) return { skip: 'it runs on pushes to certain branches or tags only', kind: 'trigger' };
    const p = paths(c);
    return p ? { skip: p, kind: 'filter' } : { event: 'push' };
  };
  // A workflow on both runs if either would run for this pull request's branch.
  const a = names.includes('pull_request') ? pull() : null;
  if (a?.event) return a;
  const b = names.includes('push') ? push() : null;
  if (b?.event) return b;
  return a ?? b;
}

// Every combination of a job's matrix, the way GitHub makes them: the
// product of the lists, less `exclude`, plus `include`. Only plain values:
// a matrix built from an expression is not known before the run.
export function expandMatrix(matrix) {
  if (matrix === undefined || matrix === null) return { cells: [{}] };
  if (typeof matrix !== 'object' || Array.isArray(matrix)) return { error: 'its matrix comes from an expression' };
  const plain = (v) => (typeof v === 'string' || typeof v === 'number') && VALUE.test(String(v));
  const keys = Object.keys(matrix).filter((k) => k !== 'include' && k !== 'exclude');
  const whole = JSON.stringify(matrix).match(/"wholeFloat":"([^"]+)"/);
  if (whole) return { error: `its matrix has ${whole[1]} unquoted, which Sandbox CI cannot pick out (GitHub reads it as ${Number(whole[1])}); write "${whole[1]}" to run it here` };
  for (const k of keys) {
    if (!KEY.test(k)) return { error: `its matrix name ${k} is not plain` };
    if (!Array.isArray(matrix[k]) || !matrix[k].length) return { error: `its matrix ${k} is not a plain list` };
    if (!matrix[k].every(plain)) return { error: `its matrix ${k} has a value that is not plain text or a number` };
  }
  const rows = (k) => (matrix[k] === undefined ? [] : Array.isArray(matrix[k]) && matrix[k].every((r) => r && typeof r === 'object' && !Array.isArray(r)) ? matrix[k] : null);
  const include = rows('include'), exclude = rows('exclude');
  if (!include || !exclude) return { error: 'its matrix include or exclude is not a list of plain rows' };
  let product = keys.length ? [{}] : [];
  for (const k of keys) product = product.flatMap((c) => matrix[k].map((v) => ({ ...c, [k]: v })));
  const same = (a, b) => String(a) === String(b);
  product = product.filter((c) => !exclude.some((x) => Object.entries(x).every(([k, v]) => same(c[k], v))));
  // An include row joins every combination of the lists it agrees with (and
  // then adds nothing to the filter); one that joins none is its own
  // combination, filtered by all its values. Rows are matched against the
  // lists' combinations only, never against another include row.
  const extra = [];
  for (const row of include) {
    const own = Object.entries(row).filter(([k]) => keys.includes(k));
    if (keys.length && product.some((c) => own.every(([k, v]) => same(c[k], v)))) continue;
    if (!Object.entries(row).every(([k, v]) => KEY.test(k) && plain(v))) return { error: 'its matrix include has a value that is not plain' };
    extra.push({ ...row });
  }
  const cells = [...product, ...extra];
  return { cells: cells.length ? cells : [{}] };
}

// What bin/miu-sandbox-ci refuses for the whole file, so that none of its jobs
// waits in the line only to be refused.
function fileProblem(jobs) {
  const box = (what, c) => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return `${what} is not a mapping`;
    const extra = Object.keys(c).filter((k) => !['image', 'env', 'ports', 'credentials', 'options'].includes(k));
    if (extra.length) return `${what} sets ${extra.sort().join(', ')}`;
    if (c.options === undefined || c.options === null) return null;
    if (typeof c.options !== 'string' || c.options.includes('${{') || c.options.includes('\\')) return `${what} has options that are not plain text`;
    // Split like the worker's shlex: quoted words stay whole.
    const words = [...c.options.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    const bad = words.find((w) => w.startsWith('-') && !w.startsWith('--health-'));
    return bad ? `${what} has the option ${bad}` : null;
  };
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object') return `job ${id} is not a mapping`;
    if (job.uses) return `job ${id} calls another workflow`;
    if (job.container && typeof job.container !== 'string') { const p = box(`job ${id} container`, job.container); if (p) return p; }
    if (job.services !== undefined) {
      if (!job.services || typeof job.services !== 'object') return `job ${id} services is not a mapping`;
      for (const [sid, s] of Object.entries(job.services)) { const p = box(`service ${sid}`, s); if (p) return p; }
    }
  }
  return null;
}

// ---- what never runs here, listed or not: anything that deploys, publishes,
// notifies or writes back to GitHub. Tests only.
const RELEASE_NAME = /(^|[^a-z])(deploy|release|publish|announce|sync|notify|slack|comment|summary|close-issues|label|tag)/i;
// The owner's list (2026-11-18): a workflow file, a workflow name, a job id or
// a job name with one of these words is never run, whatever a profile or the
// pull request's workflow says. bin/miu-sandbox-ci refuses the same words.
// The words anywhere in a name (deployment, prerelease, autodeploy), with
// camelCase split first (DeployToProd); tag only as a word of its own.
const NEVER_WORDS = /deploy|release|publish|website[- _]?sync|announce|slack|close[- _]?issues|(^|[^a-z0-9])tags?([^a-z0-9]|$)/i;
export const NEVER_RUN = { test: (name) => NEVER_WORDS.test(String(name).replace(/([a-z0-9])([A-Z])/g, '$1-$2')) };
// Why a workflow file, or a job in it, is one Miu never runs: a reason, or null.
export function neverRun(file, job = null) {
  if (NEVER_RUN.test(path.basename(String(file)).replace(/\.ya?ml$/i, ''))) return `${path.basename(String(file))} is a deploy, release or notification workflow, which Miu never runs`;
  if (job !== null && NEVER_RUN.test(String(job))) return `job ${String(job).slice(0, 60)} is named for a deploy, release or notification, which Miu never runs`;
  return null;
}
// curl and wget flags are case-sensitive (curl -f is not -F, -D is not -d).
const SENDS = /\bcurl\b[^\n;&|]*(\s-X\s*(POST|PUT|PATCH|DELETE)|--request[\s=]*(POST|PUT|PATCH|DELETE)|--data|\s-d\s?\S|\s-F\s|--form\b|\s-T\s|--json\b|--upload-file)|\bwget\b[^\n;&|]*(--post-(data|file)|--method[\s=]*(POST|PUT|PATCH|DELETE)|--body-(data|file))/;
const SIDE_EFFECT_RUN = /\b(npm|pnpm|yarn)(\s+npm)?\s+publish\b|\b(npm|pnpm|yarn)\s+(run\s+)?(deploy|release|publish)\b|semantic-release|changeset\s+publish|\btwine\s+upload|\bdocker\s+push|\baws\s+s3\s+(sync|cp|mv)|\b(firebase|netlify|vercel|wrangler)\s+(deploy|publish)|\bkubectl\s+apply|\bterraform\s+apply|\bgh\s+(api|pr|issue|release|workflow|run|repo)\b|\bgit\s+push\b|\bsvn\s+(ci|commit|import|cp|copy|mkdir|delete|rm)\b|\bnpm\s+publish\b|\b(rsync|scp|sftp)\s|\bssh\s|hooks\.slack\.com|pr-comment|\bdeploy\.sh\b/i;
// A line that only tries a deploy or publish (--dry-run) is fine.
const sideEffectIn = (run) => run.split('\n').map((l) => l.trim()).find((l) => !/--dry-run\b/.test(l) && (SENDS.test(l) || SIDE_EFFECT_RUN.test(l)));
const SIDE_EFFECT_USES = /deploy|release|publish|slack|comment|github-script|ftp|ssh|svn|create-pull-request|push|notify|label|codecov|coveralls|configure-aws-credentials|login-action|gh-pages|auto-commit|add-and-commit/i;
// A job named for a deploy or a notice, and the owner's list (NEVER_RUN). Not
// comment: test steps use it (a step that comments out xdebug).
const RELEASE_PART = /\b(deploy|publish|announce|notify|slack)\b/i;
// Why a workflow as a whole is not one Miu runs, or null.
export function releaseProblem(file, doc) {
  const name = `${path.basename(file)} ${typeof doc?.name === 'string' ? doc.name : ''}`;
  if (RELEASE_NAME.test(name)) return 'it is a release, deploy or notification workflow, which Miu never runs';
  const on = doc?.on;
  const names = typeof on === 'string' ? [on] : Array.isArray(on) ? on : on && typeof on === 'object' ? Object.keys(on) : [];
  const auto = names.filter((n) => ['pull_request_target', 'workflow_run', 'release', 'deployment', 'issues', 'issue_comment', 'pull_request_review'].includes(n));
  if (auto.length) return `it runs on ${auto.join(', ')}, which is automation rather than tests`;
  if (on && typeof on === 'object' && !Array.isArray(on) && on.push && typeof on.push === 'object' && on.push.tags) return 'it runs on tag pushes, as a release does';
  return null;
}
// Why one job writes somewhere, or null. doc: its workflow, whose
// permissions apply to a job that names none of its own.
function sideEffect(job, id = '', doc = {}) {
  if (!job || typeof job !== 'object') return null;
  if (job.environment) return 'it deploys to an environment';
  if (RELEASE_PART.test(`${id} ${typeof job.name === 'string' ? job.name : ''}`) || NEVER_RUN.test(id) || (typeof job.name === 'string' && NEVER_RUN.test(job.name))) return 'its name says it releases, deploys or notifies';
  const perms = job.permissions ?? doc?.permissions;
  if (perms === 'write-all' || (perms && typeof perms === 'object' && Object.values(perms).some((v) => v === 'write'))) return 'it asks for write access to the repository or pull requests';
  for (const st of Array.isArray(job.steps) ? job.steps : []) {
    if (!st || typeof st !== 'object') continue;
    if (typeof st.uses === 'string' && SIDE_EFFECT_USES.test(st.uses.replace(/^actions\/(upload|download)-artifact@.*/, ''))) return `a step uses ${st.uses.slice(0, 60)}`;
    const run = typeof st.run === 'string' ? st.run.replace(/\\\s*\n\s*/g, ' ') : null;
    const hit = run && sideEffectIn(run);
    if (hit) return `a step posts, pushes or deploys (${(st.name ?? hit).toString().slice(0, 60)})`;
  }
  return null;
}

// A profile's pr_ci: the workflows (and jobs, and matrix values) to run on
// every pull request, whatever triggers them on GitHub. What is wrong with
// it, or null.
export function prCiProblem(list) {
  if (list === undefined) return null;
  if (!Array.isArray(list)) return '"pr_ci" must be a list';
  for (const e of list) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return 'each "pr_ci" entry is an object with a "workflow"';
    if (typeof e.workflow !== 'string' || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(e.workflow)) return `"pr_ci" workflow ${String(e.workflow).slice(0, 60)} must be a file directly in .github/workflows`;
    // Listing one is a mistake to say out loud, not a workflow to skip quietly.
    { const never = neverRun(e.workflow) ?? (RELEASE_NAME.test(path.basename(e.workflow)) ? `${path.basename(e.workflow)} is a deploy, release or notification workflow, which Miu never runs` : null); if (never) return `"pr_ci" lists ${e.workflow}: ${never}. List CI workflows only.`; }
    if (e.jobs !== undefined && !(Array.isArray(e.jobs) && e.jobs.every((j) => typeof j === 'string' && KEY.test(j)))) return `"pr_ci" jobs of ${e.workflow} must be a list of job ids`;
    { const bad = (e.jobs ?? []).find((j) => neverRun(e.workflow, j)); if (bad) return `"pr_ci" lists job ${bad} of ${e.workflow}: ${neverRun(e.workflow, bad)}. List CI jobs only.`; }
    if (e.matrix !== undefined && !(e.matrix && typeof e.matrix === 'object' && !Array.isArray(e.matrix) && Object.entries(e.matrix).every(([k, v]) => KEY.test(k) && Array.isArray(v) && v.every((x) => VALUE.test(String(x)))))) return `"pr_ci" matrix of ${e.workflow} must map matrix names to lists of plain values`;
    // Repositories the run reads besides those it checks out, such as a private Composer package.
    if (e.repos !== undefined && !(Array.isArray(e.repos) && e.repos.length <= 10 && e.repos.every((r) => typeof r === 'string' && REPO.test(r)))) return `"pr_ci" repos of ${e.workflow} must be a list of up to 10 repositories, like owner/name`;
  }
  return null;
}

// How a listed workflow runs: { event } with the first of its triggers that
// act can play for a pull request's code, or { skip }.
function listedEvent(on) {
  const names = typeof on === 'string' ? [on] : Array.isArray(on) ? on : on && typeof on === 'object' ? Object.keys(on) : [];
  const push = on && typeof on === 'object' && !Array.isArray(on) && on.push && typeof on.push === 'object' ? on.push : {};
  const pushFiltered = !!(push.branches || push['branches-ignore'] || push.tags || push['tags-ignore']);
  if (names.includes('pull_request')) return { event: 'pull_request' };
  // Run by itself on pushes to some branches: that is how a deploy runs.
  if (names.includes('push') && pushFiltered) return { skip: 'it runs by itself on pushes to certain branches or tags, as a release or deploy does', kind: 'trigger' };
  if (names.includes('push')) return { event: 'push' };
  if (names.includes('workflow_dispatch')) return { event: 'workflow_dispatch' };
  if (names.includes('workflow_call')) return { skip: 'it runs only when another workflow calls it, so there is no event to run it with', kind: 'trigger' };
  return { skip: `it runs only on ${names.join(', ') || 'no event'}, which is not one Miu can play for a pull request`, kind: 'trigger' };
}

// The jobs of one workflow: a check for each that Sandbox CI can run, and a
// skip with the reason for each it cannot. ctx: { base, changed } for the
// trigger's filters (triggerOf), or { listed } for a profile's pr_ci entry,
// which runs whatever its trigger (and only its jobs and matrix values).
export function jobsOf(file, doc, ctx = {}) {
  const workflow = file;
  const name = (doc && typeof doc.name === 'string' ? doc.name : path.basename(file)).slice(0, 80);
  if (!doc || typeof doc !== 'object' || !doc.jobs || typeof doc.jobs !== 'object' || Array.isArray(doc.jobs)) return [{ label: name, workflow, skip: 'not a workflow with jobs' }];
  const { listed } = ctx;
  const trigger = listed ? listedEvent(doc.on) : triggerOf(doc.on, ctx);
  if (!trigger) return [];
  // Listed jobs only; the others are not shown.
  const jobs = listed?.jobs ? Object.fromEntries(Object.entries(doc.jobs).filter(([id]) => listed.jobs.includes(id))) : doc.jobs;
  if (listed?.jobs) for (const id of listed.jobs.filter((x) => !(x in doc.jobs))) jobs[id] = null;
  const allJobs = doc.jobs;
  const labelOf = (id, job) => `${name}: ${(job && typeof job.name === 'string' && !job.name.includes('${{') ? job.name : id).slice(0, 80)}`;
  const release = releaseProblem(file, doc);
  const whole = release ?? (trigger.skip ? `not run for this pull request: ${trigger.skip}` : fileProblem(allJobs) && `the Sandbox CI worker refuses this workflow: ${fileProblem(allJobs)}`);
  // A workflow that is not for pull requests is not a fault of the repo's CI: kind "trigger".
  if (whole) return Object.entries(jobs).map(([id, job]) => ({ label: labelOf(id, job), workflow, job: id, skip: whole, kind: release ? 'trigger' : trigger.skip ? trigger.kind ?? 'trigger' : undefined }));
  const { event } = trigger;
  const needsOf = (j) => { const n = allJobs[j]?.needs ?? []; return typeof n === 'string' ? [n] : Array.isArray(n) ? n.filter((x) => typeof x === 'string') : []; };
  const out = [];
  for (const [id, job] of Object.entries(jobs)) {
    const label = labelOf(id, job);
    const skip = (why) => out.push({ label, workflow, job: id, skip: why });
    if (job === null) { skip('the profile lists this job, but the workflow has none by that id'); continue; }
    if (!KEY.test(id)) { skip('its id is not plain'); continue; }
    const effect = sideEffect(job, id, doc);
    if (effect) { skip(`Miu runs tests only, and ${effect}`); continue; }
    // The job and every job it needs must run on a runner Sandbox maps.
    const seen = new Set(), todo = [id];
    let badRunner = null;
    while (todo.length) {
      const j = todo.pop();
      if (seen.has(j) || !allJobs[j]) continue;
      seen.add(j);
      if (j !== id && sideEffect(allJobs[j], j, doc)) badRunner ??= `the job it needs, ${j}, posts, pushes or deploys`;
      if (!RUNNERS.includes(allJobs[j]['runs-on'])) badRunner ??= `${j === id ? 'it' : `the job it needs, ${j},`} runs on ${typeof allJobs[j]['runs-on'] === 'string' ? allJobs[j]['runs-on'] : 'a runner list'}; Sandbox CI runs ${RUNNERS.join(' and ')}`;
      todo.push(...needsOf(j));
    }
    if (badRunner) { skip(badRunner); continue; }
    if (seen.size > 1 && [...seen].some((j) => 'if' in allJobs[j])) { skip('a job with needs cannot have a condition here'); continue; }
    const m = expandMatrix(job.strategy?.matrix);
    if (m.error) { skip(m.error); continue; }
    // A profile can run a few of the matrix values, for a cap of two jobs at a time.
    const pickOnly = listed?.matrix ? m.cells.filter((c) => Object.entries(listed.matrix).every(([k, vs]) => !(k in c) || vs.map(String).includes(String(c[k])))) : m.cells;
    if (!pickOnly.length) { skip('none of its matrix values is in the profile\'s list'); continue; }
    m.cells = pickOnly;
    const minutes = Number.isInteger(job['timeout-minutes']) && job['timeout-minutes'] >= 1 && job['timeout-minutes'] <= 240 ? job['timeout-minutes'] : undefined;
    for (const matrix of m.cells) {
      const keys = Object.keys(matrix);
      const check = {
        label: keys.length ? `${label} (${keys.map((k) => matrix[k]).join(', ')})` : label,
        sandbox_ci: { workflow, job: id, event, ...(keys.length ? { matrix } : {}), ...(minutes ? { timeout_minutes: minutes } : {}), ...(listed?.repos?.length ? { repos: listed.repos } : {}) },
        hasIf: 'if' in job,
      };
      const problem = sandboxCiProblem(check);
      if (problem) out.push({ label: check.label, workflow, job: id, skip: problem });
      else out.push({ label: check.label, workflow, job: id, check });
    }
  }
  // act runs a job's needs with it, so a job another runnable job needs runs
  // there, not a second time on its own.
  const runnable = new Set(out.filter((o) => o.check).map((o) => o.job));
  const needed = new Set();
  for (const j of runnable) { const todo = [...needsOf(j)]; while (todo.length) { const n = todo.pop(); if (needed.has(n)) continue; needed.add(n); todo.push(...needsOf(n)); } }
  // Credit each to a job that still runs on its own.
  const neededBy = new Map();
  for (const j of [...runnable].filter((x) => !needed.has(x))) {
    const todo = [...needsOf(j)], seen = new Set();
    while (todo.length) { const n = todo.pop(); if (seen.has(n)) continue; seen.add(n); if (!neededBy.has(n)) neededBy.set(n, j); todo.push(...needsOf(n)); }
  }
  return out.map((o) => (o.check && neededBy.has(o.job) ? { label: o.label, workflow, job: o.job, skip: `runs as part of ${neededBy.get(o.job)}, which needs it` } : o));
}

// The other pull requests of a paired run (a run's context/pair.json: Free,
// Pro or Hub) that get CI of their own: those of the repos Miu tests.
// [{ repo, pr, label, sha }], sha the head the run saw (the line uses the
// current one).
export function linkedPrs(pair, repos = []) {
  const known = new Set(repos.map((r) => String(r).toLowerCase()));
  const seen = new Set();
  return (Array.isArray(pair) ? pair : []).filter((x) => x && typeof x.repo === 'string' && REPO.test(x.repo) && known.has(x.repo.toLowerCase()) && Number.isInteger(x.number) && x.number > 0)
    .filter((x) => { const k = `${x.repo.toLowerCase()}#${x.number}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((x) => ({ repo: x.repo, pr: x.number, label: typeof x.label === 'string' ? x.label : x.repo.split('/')[1], sha: /^[0-9a-f]{40}$/.test(x.headRefOid ?? '') ? x.headRefOid : null }));
}

// Why a pull request gets no CI here: true for a fork, 'dependabot', or null.
// p is its entry in the open pull request list. Like GitHub, neither gets the
// server's CI secrets: a fork's code is a stranger's, and a new dependency's
// install scripts run in Dependabot's.
export function forkOf(p, repo) {
  if (String(p?.headRepo ?? '').toLowerCase() !== String(repo).toLowerCase()) return true;
  if (p.author?.login === 'dependabot[bot]') return 'dependabot';
  return null;
}

// The workflow files at a commit, as the run reads them: [{ path, text }],
// at most 50, each cut at 512 KB. git(args) runs git in the clone.
export async function workflowsAt(git, sha) {
  const names = (await git(['ls-tree', '--name-only', sha, '.github/workflows/']).catch(() => '')).split('\n').filter((f) => /^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(f)).slice(0, 50);
  const out = [];
  for (const f of names) out.push({ path: f, text: (await git(['show', `${sha}:${f}`])).slice(0, 512 * 1024) });
  return out;
}

// The commit the worker runs: the pull request's top-level tree, its own
// .github included, with the pull request's head as its parent. git(args, env,
// input) runs git in the bare clone. Same inputs, same commit.
// extra: [{ path, tree }], trees put in at a top-level path in place of
// whatever the pull request has there (a sibling repo's source, below).
export async function ciRunCommit(git, sha, message, extra = []) {
  const entries = (t) => git(['ls-tree', '-z', t]).then((o) => o.split('\0').filter(Boolean));
  const nameOf = (e) => e.slice(e.indexOf('\t') + 1);
  const shipped = new Set(extra.map((x) => x.path));
  const rows = [...(await entries(sha)).filter((e) => !shipped.has(nameOf(e))), ...extra.map((x) => `040000 tree ${x.tree}\t${x.path}`)];
  const tree = await git(['mktree', '-z'], null, rows.map((e) => `${e}\0`).join(''));
  const who = { GIT_AUTHOR_NAME: 'Miu', GIT_AUTHOR_EMAIL: 'miu@localhost', GIT_COMMITTER_NAME: 'Miu', GIT_COMMITTER_EMAIL: 'miu@localhost', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' };
  return git(['commit-tree', tree, '-p', sha, '-m', message], who);
}

// Where the trusted workflows check out the profile's sibling repo, and at
// which ref: [{ path, ref }], path a plain top-level folder (actions/checkout
// `path:`), ref the literal `ref:`, null for none (the default branch) or
// { expr: true } when an expression picks it. Miu ships the sibling's source
// there, so a step that act skips (`if: ${{ !env.ACT }}`) needs no token.
// keep(i, jobId): only the jobs Miu runs (runningJobs), so a release
// workflow's own checkout of the sibling does not count. where names the
// workflow and job, for a reason.
export function siblingCheckouts(docs, siblingRepo, keep = () => true, names = []) {
  const out = [];
  for (const [i, doc] of docs.entries()) {
    for (const [jobId, job] of Object.entries(doc?.jobs && typeof doc.jobs === 'object' ? doc.jobs : {})) {
      if (!keep(i, jobId)) continue;
      for (const st of Array.isArray(job?.steps) ? job.steps : []) {
        if (!st || typeof st.uses !== 'string' || !/^actions\/checkout@/i.test(st.uses)) continue;
        const w = st.with && typeof st.with === 'object' ? st.with : {};
        if (typeof w.repository !== 'string' || w.repository.toLowerCase() !== String(siblingRepo).toLowerCase()) continue;
        const p = typeof w.path === 'string' ? w.path.replace(/\/+$/, '') : '';
        if (!/^[\w-][\w.-]*$/.test(p) || CI_DEFINITION.includes(p) || p === '.git') continue;
        const r = w.ref;
        out.push({ path: p, ref: r === undefined || r === null || r === '' ? null : typeof r === 'string' && r.includes('${{') ? { expr: true } : String(r), where: `${path.basename(names[i] ?? `workflow ${i + 1}`)} job ${jobId}` });
      }
    }
  }
  return out;
}
export const siblingPaths = (docs, siblingRepo) => [...new Set(siblingCheckouts(docs, siblingRepo).map((c) => c.path))];

// The jobs a run for this pull request will run, and the jobs they need (act
// runs those with them): what jobsOf finds runnable, with the profile's
// pr_ci list or the default rule. workflows: [{ path, doc }]. A Set of
// `index:jobId`, for siblingCheckouts' keep. It may hold a job the line
// later skips (one a fast check covers, one past MAX_JOBS): never fewer than
// run, so no running job misses the sibling.
export function runningJobs(workflows, opts = {}) {
  return new Set([...runningGroups(workflows, opts).values()].flatMap((g) => [...g]));
}
// The same, per job the run starts on its own: `workflow\0jobId` -> the Set of
// `index:jobId` that act runs for it (the job and the jobs it needs). Each
// gets its own run commit when their sibling checkouts disagree (shipSiblings).
export function runningGroups(workflows, { list, base, changed } = {}) {
  const out = new Map();
  for (const [i, w] of workflows.entries()) {
    if (!w.doc || (list && !list.some((e) => e.workflow === w.path))) continue;
    const jobs = w.doc.jobs && typeof w.doc.jobs === 'object' ? w.doc.jobs : {};
    for (const top of new Set(jobsOf(w.path, w.doc, list ? { listed: list.find((e) => e.workflow === w.path) } : { base, changed }).filter((j) => j.check).map((j) => j.job))) {
      const group = new Set(), todo = [top];
      while (todo.length) {
        const id = todo.pop();
        if (group.has(`${i}:${id}`) || !jobs[id]) continue;
        group.add(`${i}:${id}`);
        const n = jobs[id].needs;
        todo.push(...(typeof n === 'string' ? [n] : Array.isArray(n) ? n.filter((x) => typeof x === 'string') : []));
      }
      out.set(`${w.path}\0${top}`, group);
    }
  }
  return out;
}

// The sibling's source for the run commit, at each place the trusted
// workflows (docs) check it out and at the ref that checkout asks for: its
// literal ref (a branch, a tag or a full sha), the default branch when it
// names none, and, when an expression picks it (Pro's freeref step), the
// sibling's branch of the pull request's name if it has one, else main.
// git(args, env) runs git in the clone the run commit is made in. The job
// reads it with no token. null when no workflow checks the sibling out at a
// plain path; throws when it cannot be fetched or two checkouts at one path
// ask for different refs, so the run is not made without it.
export async function shipSibling({ git, siblingRepo, headRef, docs, auth, keep, names, cache = new Map() }) {
  const found = siblingCheckouts(docs, siblingRepo, keep, names);
  if (!found.length) return null;
  const url = `https://github.com/${siblingRepo}.git`;
  const plain = (b) => typeof b === 'string' && /^[\w./-]+$/.test(b) && !b.includes('..') && !b.startsWith('-') && !b.endsWith('.lock');
  // cache: shared by the groups of one run (shipSiblings), so each ref is asked for and fetched once.
  const remote = async (...refs) => {
    const k = `ls ${refs.join(' ')}`;
    if (!cache.has(k)) cache.set(k, git(['ls-remote', url, ...refs], auth).then((o) => o.split('\n').map((l) => l.split('\t')[1]).filter(Boolean)));
    return cache.get(k);
  };
  const byPath = new Map(), whereOf = new Map();
  const shown = (ref) => (ref === null ? 'its default branch' : typeof ref === 'object' ? 'an expression' : ref);
  for (const c of found) {
    const key = JSON.stringify(c.ref);
    if (byPath.has(c.path) && byPath.get(c.path) !== key) {
      const [w, r] = whereOf.get(c.path);
      // The same workflows give the same answer: not worth trying again.
      throw Object.assign(new Error(`two jobs this run runs check ${siblingRepo} out at ${c.path} at different refs: ${w} asks for ${shown(r)}, ${c.where} for ${shown(c.ref)}`), { lasting: true });
    }
    byPath.set(c.path, key);
    whereOf.set(c.path, [c.where, c.ref]);
  }
  const resolved = cache;
  const want = async (ref) => {
    if (ref === null) return 'HEAD';
    if (typeof ref === 'object') return plain(headRef) && headRef !== 'main' && (await remote(`refs/heads/${headRef}`)).length ? `refs/heads/${headRef}` : 'refs/heads/main';
    // The pull request's workflow names it, and Miu fetches it with its own
    // access: a branch only, never a tag or a commit (GitHub serves forks' too).
    if (!plain(ref)) throw new Error(`the checkout of ${siblingRepo} asks for a ref Miu does not fetch: ${ref.slice(0, 60)}`);
    const full = (await remote(`refs/heads/${ref}`))[0];
    if (!full) throw new Error(`${siblingRepo} has no branch ${ref}; Miu ships a sibling's branch, not a tag or a commit`);
    return full;
  };
  const extra = [], from = [];
  for (const [path, key] of byPath) {
    const ref = JSON.parse(key);
    const src = await want(ref);
    if (!resolved.has(`src ${src}`)) {
      resolved.set(`src ${src}`, (async () => {
        const local = `refs/miu-ci/sibling-${Buffer.from(src).toString('hex')}`;
        await git(['fetch', '--quiet', '--force', '--no-tags', url, `+${src}:${local}`], auth);
        const commit = await git(['rev-parse', '--verify', `${local}^{commit}`]);
        return { commit, tree: await git(['rev-parse', `${commit}^{tree}`]) };
      })());
    }
    const { commit, tree } = await resolved.get(`src ${src}`);
    extra.push({ path, tree });
    from.push(`${siblingRepo}@${src.replace(/^refs\/(heads|tags)\//, '')} ${commit.slice(0, 7)} at ${path}`);
  }
  return { from: from.join(', '), extra };
}

// The sibling for each job the run starts on its own (runningGroups): jobs
// whose checkouts agree share one run commit; jobs that check the sibling out
// at one path at different refs (on GitHub each job has its own runner) get
// one each, so neither is refused. Only checkouts within one job and the jobs
// it needs can still clash (shipSibling throws). null when no job checks the
// sibling out; else [{ tops: ['workflow\0job'], from, extra }], the first
// variant for every job not named in another.
export async function shipSiblings({ groups, ...opts }) {
  const cache = new Map();
  const variants = new Map();
  for (const [top, members] of groups) {
    const got = await shipSibling({ ...opts, keep: (i, id) => members.has(`${i}:${id}`), cache });
    const key = JSON.stringify(got?.extra ?? []);
    if (!variants.has(key)) variants.set(key, { tops: [], from: got?.from ?? null, extra: got?.extra ?? [] });
    variants.get(key).tops.push(top);
  }
  const list = [...variants.values()];
  if (!list.some((v) => v.extra.length)) return null;
  // The variant with the sibling first: it is the run's own (siblingFrom, runRef).
  return list.sort((a, b) => b.extra.length - a.extra.length);
}

const sameCheck = (a, b) => a.workflow === b.workflow && a.job === b.job && JSON.stringify(a.matrix ?? {}) === JSON.stringify(b.matrix ?? {});

// ---- the line

const keyOf = (repo, pr, sha) => `${repo.split('/')[1]}-${pr}-${sha.slice(0, 12)}`;
// One commit's CI record as the line saved it, for a process that does not run
// the line (bin/qa-run's comment): null when there is none. Without a sha,
// the pull request's newest record.
export function readCiRecord(dir, repo, pr, sha) {
  const read = (f) => { try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return r?.repo === repo && r?.pr === pr ? r : null; } catch { return null; } };
  if (sha) return /^[0-9a-f]{40}$/.test(sha) ? read(`${keyOf(repo, pr, sha)}.json`) : null;
  const prefix = `${repo.split('/')[1]}-${pr}-`;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && /^[\w.-]+-[0-9a-f]{12}\.json$/.test(f) && f.length === prefix.length + 17); } catch { return null; }
  return files.map(read).filter(Boolean).sort((a, b) => b.at - a.at)[0] ?? null;
}
// Every CI record of a repo's pull requests, for the comment's "also fails on
// <base>" (lib/cicomment.mjs): read again only when a file changed.
const recordCache = new Map();
export function readCiRecords(dir, repo) {
  const prefix = `${String(repo).split('/')[1]}-`;
  const forRepo = (f) => f.startsWith(prefix) && /^\d+-[0-9a-f]{12}\.json$/.test(f.slice(prefix.length));
  let files = [];
  try { files = fs.readdirSync(dir).filter(forRepo); } catch { return []; }
  const out = [];
  // Evict records removed from disk.
  const listed = new Set(files.map((f) => path.join(dir, f)));
  for (const k of recordCache.keys()) if (path.dirname(k) === dir && forRepo(path.basename(k)) && !listed.has(k)) recordCache.delete(k);
  for (const f of files) {
    const file = path.join(dir, f);
    let mtime; try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    let hit = recordCache.get(file);
    if (!hit?.r || hit.mtime !== mtime) {
      let r = null; try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* Try again on the next read. */ }
      hit = { mtime, r };
      recordCache.set(file, hit);
    }
    if (hit.r?.repo === repo) out.push(hit.r);
  }
  return out;
}
// A process this module started and that still runs the worker: after a
// restart or a reboot a saved pid can belong to anything else.
const ourWorker = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('miu-sandbox-ci'); } catch { return false; }
};

// The test counts and failing tests the worker read from the job's own
// reports (bin/miu-sandbox-ci, lib/sandboxci.mjs testsIn), kept with the job:
// the log keeps only its tail. Text from the pull request's run, so scrubbed.
function testsOf(t, scrub = (x) => x) {
  if (!t || typeof t !== 'object') return null;
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  const str = (v, max) => (typeof v === 'string' ? scrub(v).slice(0, max) : null);
  // at: where it failed (file:line), when the report said.
  const failed = (Array.isArray(t.failed) ? t.failed : []).slice(0, 50).map((f) => ({ file: str(f?.file, 200), name: str(f?.name, 300) ?? '(unnamed test)', message: str(f?.message, 500), ...(str(f?.at, 220) ? { at: str(f.at, 220) } : {}), ...(f?.load === true ? { load: true } : {}) }));
  // A missing count stays missing, never taken from the list of failures
  // (which stops at 50, and names a file that failed to load too).
  return { total: n(t.total), passed: n(t.passed), failedCount: n(t.failedCount), ...(n(t.loadErrors) ? { loadErrors: n(t.loadErrors) } : {}), failed, ...(t.withheld === true ? { withheld: true } : {}) };
}
// Why a job failed, from its log (lib/sandboxci.mjs failureIn): the step, its
// exit code and up to three lines. Text from the pull request's run, so scrubbed.
// step is null when the log's tail said why but no failed step was found.
function failureOf(f, scrub = (x) => x) {
  if (!f || typeof f !== 'object' || !(typeof f.step === 'string' || f.step === null)) return null;
  const lines = (Array.isArray(f.lines) ? f.lines : []).filter((l) => typeof l === 'string' && l.trim()).slice(0, 3).map((l) => scrub(l).slice(0, 300));
  if (f.step === null && !lines.length) return null;
  return { step: f.step === null ? null : scrub(f.step).slice(0, 200), exit: Number.isInteger(f.exit) ? f.exit : null, lines: f.withheld === true ? [] : lines, ...(f.withheld === true ? { withheld: true } : {}) };
}

// A finished job whose text is withheld: not textShown (a class other than
// "none", or "token" without a confirmed revocation; an older record).
export const withheldJob = (j, at = Date.now()) => !!j && ['passed', 'failed', 'not_run'].includes(j.status) && !textShown(j, at);
// A stored job's outcomes: only lines outcomeLines makes (an older record has none).
const OUTCOME = /^job [1-9]\d{0,3} \((?:passed|failed|timed out|runner error|other)(?:, exit -?\d{1,10})?\)$/;
const outcomesOf = (j) => (Array.isArray(j?.outcomes) ? j.outcomes.filter((l) => typeof l === 'string' && OUTCOME.test(l)).slice(0, 64) : []);
// What a withheld job's log says: the note, each job's outcome and exit code, and its fixed reason.
const withheldLogOf = (j) => {
  const why = fixedReason(j.reason);
  return `${WITHHELD_LOG}${outcomesOf(j).map((l) => `- ${l}\n`).join('')}${why ? `${j.status === 'not_run' ? 'Not run' : 'Failed'}: ${why}\n` : ''}`;
};
// A queued job's wait fields as textShown reads a job.
const waitShape = (j) => ({ secrets: j.waitSecrets, classV: j.waitClassV, revoked: j.waitRevoked, revokedAt: j.waitRevokedAt, holdMs: j.waitHoldMs, liveTokenUntil: j.waitLiveTokenUntil });
// A job that ended and wrote its log (follow): the only kind whose log is served.
const finishedWithLog = (j) => !!j && ['passed', 'failed', 'not_run'].includes(j.status) && j.hasLog === true;
// Status and counts only for a withheld job: no names, files, steps or messages.
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const countsOnly = (t) => (t && typeof t === 'object' ? { total: count(t.total), passed: count(t.passed), failedCount: count(t.failedCount), ...(count(t.loadErrors) ? { loadErrors: count(t.loadErrors) } : {}), failed: [], withheld: true } : null);

// One commit's CI in a word, for the pull request list.
export function summaryOf(rec) {
  if (!rec) return null;
  if (rec.state !== 'ready') return { state: rec.state, reason: rec.reason ?? null };
  const jobs = rec.jobs.filter((j) => j.status !== 'skipped');
  const n = (s) => jobs.filter((j) => j.status === s).length;
  const counts = { total: jobs.length, passed: n('passed'), failed: n('failed'), running: n('running'), queued: n('queued'), not_run: n('not_run'), skipped: rec.jobs.length - jobs.length };
  const state = !jobs.length ? 'no_jobs' : counts.running ? 'running' : counts.queued ? 'queued' : counts.failed ? 'failed' : counts.not_run ? 'not_run' : 'passed';
  return { state, ...counts };
}

// prepare(repo, pr, sha) -> { gitDir, sha, workflows: [{ path, text }] }, or { fork }
// runJob(check, gitDir, sha, { onStart, repo, trustedRef }) -> what runSandboxCi gives;
//   onStart(pid, { sent }): sent says Miu gave the run secret lines (its token)
// coveredBy(repo) -> the repo's own fast checks, which run inside the QA run
// prCiFor(repo) -> the profile's pr_ci list, or undefined for the default rule
// prepare also gives runSha (the commit sent to the worker: the pull
// request's tree, its own .github included, with the sibling shipped),
// trustedSha (the profile's base branch tip, which decides the run's token
// and which CI secrets it may name), workflowsFrom (where the workflows were
// read: the pull request's branch and head), baseWorkflows (those at
// trustedSha: only a job the base would run itself lends a job its reach),
// base and changed
// parse: parseWorkflows, or a stand-in in tests.
// runJob also gets spool, a path prefix for the worker's output files, and
// adoptJob(check, { pid, live, isLive, spool, startedAt, sent }) takes up a job a
// stopped dashboard left running: a promise of what runJob would give, or
// null when there is nothing to take up (the job then runs again).
export function createCi({ dir, prepare, runJob, adoptJob = () => null, parallel = () => 2, manualOnly = false, isPaused = () => false, coveredBy = () => [], prCiFor = () => undefined, scrub = (t) => t, now = Date.now, log = () => {}, parse = parseWorkflows }) {
  const recs = new Map();
  const running = new Set();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (key) => path.join(dir, `${key}.json`);
  const save = (rec) => { try { fs.writeFileSync(file(rec.key), JSON.stringify(rec, null, 2)); } catch (e) { log(`ci: could not save ${rec.key}: ${e.message}`); } };
  const logFile = (key, n) => path.join(dir, key, `${n}.log`);
  const spoolOf = (key, n) => path.join(dir, key, `${n}.spool`);
  const adopted = [];
  const canStart = (rec) => !manualOnly || rec.by === 'manual-ci';

  // A job left running by a dashboard that stopped: its worker goes on (a
  // restart or a deploy does not stop it), and this process waits for it.
  // One that cannot be taken up (a reboot, an older dashboard's job): stop
  // what is left of it and put it back in the line.
  for (const f of fs.readdirSync(dir).filter((x) => /^[\w.-]+\.json$/.test(x))) {
    const name = f.slice(0, -5);
    let rec; try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (rec?.key !== name) continue;
    // A commit's CI record and its logs are kept for 30 days.
    if (now() - rec.at > KEEP_MS && !(rec.jobs ?? []).some((j) => j.status === 'running')) {
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      // Its run commit's ref goes too, so the clone does not keep it forever.
      for (const ref of new Set([rec.runRef, ...(rec.runRefs ?? [])])) {
        if (rec.gitDir && /^refs\/miu-ci\/run-[\w-]+$/.test(ref ?? '')) { try { spawn('git', ['-C', rec.gitDir, 'update-ref', '-d', ref], { stdio: 'ignore' }).on('error', () => {}); } catch { /* gone */ } }
      }
      continue;
    }
    let changed = false;
    // Tried again on the next scan, like a fetch that failed.
    if (rec.state === 'detecting') { Object.assign(rec, { state: 'not_run', transient: true, retryAt: 0, reason: 'Miu restarted while reading the workflows; it reads them again' }); changed = true; }
    for (const j of rec.jobs ?? []) {
      if (j.status !== 'running') continue;
      const live = ourWorker(j.pid);
      let waitFor = null;
      try { waitFor = j.check ? adoptJob(j.check, { pid: j.pid, live, isLive: () => ourWorker(j.pid), spool: spoolOf(name, j.n), startedAt: j.startedAt, sent: j.sent !== false }) : null; } catch (e) { log(`ci: could not take up ${name}/${j.n}: ${e.message}`); }
      if (waitFor) { adopted.push([rec, j, waitFor]); continue; }
      if (live) { try { process.kill(-j.pid, 'SIGTERM'); } catch { /* gone */ } }
      Object.assign(j, { status: 'queued', pid: null, startedAt: null, waitReason: RESTARTED, waitSecrets: 'none' });
      changed = true;
    }
    if (!canStart(rec)) {
      for (const j of rec.jobs ?? []) {
        if (j.status !== 'queued') continue;
        Object.assign(j, { status: 'not_run', reason: 'CI now runs only by request', finishedAt: now() });
        changed = true;
      }
    }
    // A log with no finished job behind it (an older dashboard wrote the log
    // before it saved the job's end) belongs to no result: it goes.
    for (const j of rec.jobs ?? []) if (!finishedWithLog(j) && Number.isInteger(j.n)) fs.rmSync(logFile(name, j.n), { force: true });
    // Lined up under older rules (what runs, and on which commit): nothing of
    // it starts; it is read again the next time it is asked for.
    if (rec.rules !== CI_RULES && rec.state === 'ready' && (rec.jobs ?? []).some((j) => j.status === 'queued')) {
      for (const j of rec.jobs ?? []) if (j.status === 'queued') Object.assign(j, { status: 'skipped', reason: 'lined up under older rules; read again' });
      Object.assign(rec, { state: 'not_run', transient: true, retryAt: 0, reason: 'Miu changed how it picks CI; it reads the workflows again' });
      changed = true;
    }
    recs.set(rec.key, rec);
    if (changed) save(rec);
  }

  for (const [rec, j, waitFor] of adopted) { log(`ci ${rec.repo}#${rec.pr} ${j.label}: taken up after a restart (pid ${j.pid})`); follow(rec, j, waitFor); }

  function get(repo, pr, sha) { return sha ? recs.get(keyOf(repo, pr, sha)) ?? null : null; }
  function latest(repo, pr) {
    return [...recs.values()].filter((r) => r.repo === repo && r.pr === pr).sort((a, b) => b.at - a.at)[0] ?? null;
  }

  // Read the commit's workflows and line up its jobs, once per commit.
  // again: a person asked to run this commit's CI once more.
  function ensure(repo, pr, sha, { again = false, by = 'auto' } = {}) {
    if (!canStart({ by }) || !/^[0-9a-f]{40}$/.test(sha ?? '')) return null;
    const key = keyOf(repo, pr, sha);
    const have = recs.get(key);
    // A commit that could not be read (GitHub or git failed) is tried again two minutes later.
    const listKey = JSON.stringify(prCiFor(repo) ?? null);
    const stale = have && (staleRecord(have) || (have.listKey !== undefined && have.listKey !== listKey));
    if (have && canStart(have) && !again && !stale && !(have.transient && now() >= (have.retryAt ?? have.at + 2 * 60 * 1000))) return have;
    if (have && (have.state === 'detecting' || have.jobs?.some((j) => j.status === 'running'))) return have;
    const rec = { key, repo, pr, sha, at: now(), by, rules: CI_RULES, worker: CI_WORKER, listKey, state: 'detecting', reason: null, jobs: [] };
    recs.set(key, rec);
    fs.rmSync(path.join(dir, key), { recursive: true, force: true });
    save(rec);
    (async () => {
      const got = await prepare(repo, pr, sha);
      rec.gitDir = got.gitDir;
      rec.runSha = got.runSha ?? null;
      rec.workflowsFrom = got.workflowsFrom ?? null;
      rec.siblingFrom = got.siblingFrom ?? null;
      // A run commit an earlier read made and this one did not: its ref goes.
      const keep = new Set([got.runRef, ...(got.runRefs ?? [])]);
      for (const ref of [...new Set([...(have?.runRefs ?? []), have?.runRef])].filter((r) => r && !keep.has(r) && /^refs\/miu-ci\/run-[\w-]+$/.test(r))) {
        try { spawn('git', ['-C', got.gitDir ?? have.gitDir, 'update-ref', '-d', ref], { stdio: 'ignore' }).on('error', () => {}); } catch { /* gone */ }
      }
      rec.runRef = got.runRef ?? null;
      rec.runRefs = got.runRefs ?? null;
      rec.trustedSha = got.trustedSha ?? null;
      // The PR's target and its tip when the workflows were read.
      rec.base = typeof got.base === 'string' ? got.base : null;
      rec.baseSha = /^[0-9a-f]{40}$/.test(got.baseSha ?? '') ? got.baseSha : null;
      // Like GitHub with a fork's pull request: its code gets none of the server's CI secrets, so here it does not run at all.
      if (got.fork) return Object.assign(rec, { state: 'not_run', reason: `This pull request ${got.fork === 'dependabot' ? 'is from Dependabot' : 'comes from a fork'}. Its code would run with the server's CI secrets, so its CI runs on GitHub only.` });
      const list = prCiFor(repo);
      const bad = prCiProblem(list);
      if (bad) return Object.assign(rec, { state: 'not_run', reason: `The profile's pr_ci is not valid: ${bad}` });
      if (list && !list.length) return Object.assign(rec, { state: 'none', reason: 'The profile lists no workflows to run for pull requests (pr_ci is empty)' });
      const workflows = list ? got.workflows.filter((w) => list.some((e) => e.workflow === w.path)) : got.workflows;
      const missing = list ? list.filter((e) => !got.workflows.some((w) => w.path === e.workflow)).map((e) => ({ label: path.basename(e.workflow), workflow: e.workflow, skip: `the profile lists it, but ${got.workflowsFrom ?? 'this pull request'} has no such workflow` })) : [];
      if (!workflows.length && !missing.length) return Object.assign(rec, { state: 'none', reason: 'No workflows in .github/workflows' });
      const plan = (w) => jobsOf(w.path, w.doc, list ? { listed: list.find((e) => e.workflow === w.path) } : { base: got.base, changed: got.changed });
      const found = [...(await parse(workflows)).flatMap((w) => (w.error ? [{ label: path.basename(w.path), workflow: w.path, skip: `not readable as YAML (${w.error})` }] : plan(w))), ...missing];
      // The base branch decides what a job may reach (its token's repositories and
      // CI secrets) only through a job of the same id it would run here itself:
      // a pull request cannot borrow a release job's reach by naming its job alike.
      const baseRuns = new Set((await parse(got.baseWorkflows ?? [])).flatMap((w) => (w.error ? [] : plan(w))).filter((j) => j.check).map((j) => `${j.workflow}\0${j.job}`));
      if (!found.length) return Object.assign(rec, { state: 'none', reason: 'No workflow here runs for pull requests' });
      const own = coveredBy(repo).filter((c) => c.sandbox_ci);
      let runnable = 0;
      rec.jobs = found.map((j, n) => {
        const base = { n, label: j.label, workflow: j.workflow, job: j.job ?? null, matrix: j.check?.sandbox_ci.matrix ?? null };
        if (j.skip) return { ...base, status: 'skipped', reason: j.skip };
        const same = own.find((c) => sameCheck(c.sandbox_ci, j.check.sandbox_ci));
        if (same) return { ...base, status: 'skipped', reason: `runs inside the QA run as the repo test suite "${same.label}"` };
        if (++runnable > MAX_JOBS) return { ...base, status: 'skipped', reason: `more than ${MAX_JOBS} jobs; only the first ${MAX_JOBS} run` };
        // A job whose sibling checkout differs from the run's own gets its own run commit (shipSiblings).
        const variant = got.runShaFor?.[`${j.workflow}\0${j.job}`];
        return { ...base, status: 'queued', check: j.check, trusted: baseRuns.has(`${j.workflow}\0${j.job}`), ...(variant && variant !== got.runSha ? { runSha: variant } : {}), queuedAt: now(), attempts: 0 };
      });
      // Nothing to run because no workflow is for pull requests (only
      // release, deploy or manual ones): that is a repo without PR CI, not a fault.
      rec.state = rec.jobs.every((j) => j.status === 'skipped' && found[j.n]?.kind === 'trigger')
        ? 'none' : 'ready';
      if (rec.state === 'none') rec.reason = 'No workflow here runs for pull requests';
    })().catch((e) => Object.assign(rec, { state: 'not_run', transient: !e.lasting, reason: scrub(String(e.message)).slice(0, 300) }))
      .finally(() => { save(rec); log(`ci ${repo}#${pr} ${sha.slice(0, 7)}: ${rec.state}${rec.reason ? `, ${rec.reason}` : ''}${rec.jobs.length ? `, ${rec.jobs.filter((j) => j.status === 'queued').length} queued` : ''}`); tick(); });
    return rec;
  }

  function start(rec, j) {
    Object.assign(j, { status: 'running', startedAt: now(), finishedAt: null, attempts: (j.attempts ?? 0) + 1, waitReason: null });
    save(rec);
    try { fs.mkdirSync(path.join(dir, rec.key), { recursive: true, mode: 0o700 }); } catch { /* the job says so */ }
    // An earlier attempt's output must not pass for this one's after a restart.
    for (const ext of ['out', 'err']) fs.rmSync(`${spoolOf(rec.key, j.n)}.${ext}`, { force: true });
    fs.rmSync(logFile(rec.key, j.n), { force: true });
    follow(rec, j, Promise.resolve()
      .then(() => runJob(j.check, rec.gitDir, j.runSha ?? rec.runSha ?? rec.sha, { repo: rec.repo, trustedRef: j.trusted ? rec.trustedSha ?? null : null, spool: spoolOf(rec.key, j.n), onStart: (pid, info) => { j.pid = pid; j.sent = info?.sent !== false; save(rec); } })));
  }

  // A running job (started here, or taken up after a restart) to its end.
  function follow(rec, j, result) {
    running.add(j);
    result
      .catch((e) => ({ notRun: `could not start: ${e.message}` }))
      .then((r) => {
        running.delete(j);
        j.pid = null;
        // Not now: back in the line, tried again in a minute, for up to two
        // hours from the first time the server said so.
        if (canStart(rec) && r.notRun && BUSY.test(r.notRun) && now() - (j.busySince ?? now()) < WAIT_LIMIT_MS) {
          const secrets = ['none', 'sandbox', 'token'].includes(r.secrets) ? r.secrets : 'unknown';
          const wait = { waitSecrets: secrets, waitClassV: CLASS_V, waitRevoked: r.revoked === true, waitRevokedAt: Number.isFinite(r.revokedAt) ? r.revokedAt : null, waitHoldMs: Number.isFinite(r.holdMs) ? r.holdMs : null, waitLiveTokenUntil: Number.isFinite(r.liveTokenUntil) ? r.liveTokenUntil : null };
          const kept = textShown(waitShape(wait), Infinity);
          Object.assign(j, { status: 'queued', startedAt: null, busySince: j.busySince ?? now(), retryAt: now() + RETRY_MS, waitReason: kept ? scrub(r.notRun).slice(0, 200) : waitFixed(r.notRun), ...wait });
        } else if (r.notRun && NO_JOB_RAN.test(r.notRun) && j.check?.hasIf) {
          // The job's own condition (if:) left it out, as it would on GitHub.
          Object.assign(j, { status: 'skipped', reason: 'act ran nothing: the job\'s condition (if:) left it out for this event', finishedAt: now() });
        } else {
          // A job that may hold a working credential keeps no text of its own
          // (lib/sandboxci.mjs resultOf): "sandbox", unknown, or a token not
          // confirmed revoked (textShown).
          const secrets = ['none', 'sandbox', 'token'].includes(r.secrets) ? r.secrets : 'unknown';
          const revoked = secrets === 'token' ? { revoked: r.revoked === true, revokedAt: r.revoked === true && Number.isFinite(r.revokedAt) ? r.revokedAt : null, holdMs: Number.isFinite(r.holdMs) ? r.holdMs : null } : {};
          const live = Number.isFinite(r.liveTokenUntil) ? { liveTokenUntil: r.liveTokenUntil } : {};
          // Kept: text that may ever be shown. A token run's is shown from its
          // hold after its revocation, a run that met another's live token
          // from that token's end (textFrom, at the time it is read: view,
          // readLog, lib/cicomment.mjs), driven by this record.
          const kept = textShown({ secrets, classV: CLASS_V, ...revoked, ...live }, Infinity);
          // A withheld job's reason is one of NOT_RUN's, whatever the worker said.
          // A job that timed out failed (TIMED_OUT), whatever ran of it.
          const why = r.notRun ? (kept ? scrub(r.notRun).slice(0, 300) : fixedReason(r.notRun)) : r.timedOut === true ? TIMED_OUT : null;
          // Each job's place, outcome and exit code: fixed words and checked numbers, kept in every class.
          const outcomes = outcomeLines(r.outcomes).slice(0, 64);
          const text = !kept ? withheldLogOf({ reason: why, status: r.notRun ? 'not_run' : 'failed', outcomes }) : scrub([r.log ?? r.out ?? '', r.notRun ? `\nNot run: ${r.notRun}` : ''].join('')).slice(-2 * 1024 * 1024);
          try { fs.mkdirSync(path.join(dir, rec.key), { recursive: true, mode: 0o700 }); fs.writeFileSync(logFile(rec.key, j.n), text); } catch (e) { log(`ci: could not write a log: ${e.message}`); }
          Object.assign(j, { status: r.notRun ? 'not_run' : r.status === 0 ? 'passed' : 'failed', reason: why, finishedAt: now(), hasLog: !!text.trim(), secrets, classV: CLASS_V, ...revoked, ...live, outcomes, tests: testsOf(kept ? r.tests : countsOnly(r.tests), scrub), failure: kept ? failureOf(r.failure, scrub) : null });
          log(`ci ${rec.repo}#${rec.pr} ${j.label}: ${j.status}${j.reason ? `, ${j.reason}` : ''}`);
        }
        save(rec);
        tick();
      });
  }

  // Start what the line and the caps allow: oldest commit first. Paused: nothing new.
  function tick() {
    if (isPaused()) return;
    const room = Math.max(0, parallel() - running.size);
    if (!room) return;
    const t = now();
    const next = [...recs.values()].filter((r) => r.state === 'ready' && canStart(r)).sort((a, b) => a.at - b.at)
      .flatMap((r) => r.jobs.filter((j) => j.status === 'queued' && !(j.retryAt > t)).map((j) => [r, j]))
      .slice(0, room);
    for (const [r, j] of next) start(r, j);
  }

  // A job's position in the line, for "queued, 3rd".
  function waiting() {
    return [...recs.values()].filter((r) => r.state === 'ready' && canStart(r)).sort((a, b) => a.at - b.at).flatMap((r) => r.jobs.filter((j) => j.status === 'queued').map((j) => `${r.key}/${j.n}`));
  }

  // The record as the dashboard shows it: no check internals, no folders.
  function view(rec) {
    if (!rec) return null;
    const line = waiting();
    return {
      key: rec.key, repo: rec.repo, pr: rec.pr, sha: rec.sha, at: rec.at, state: rec.state, reason: rec.reason, summary: summaryOf(rec), workflowsFrom: rec.workflowsFrom ?? null, siblingFrom: rec.siblingFrom ?? null, listed: !!prCiFor(rec.repo),
      jobs: rec.jobs.map((j) => ({ n: j.n, label: j.label, workflow: j.workflow, job: j.job, matrix: j.matrix, status: j.status, reason: withheldJob(j, now()) ? fixedReason(j.reason) : j.reason ?? null, waitReason: textShown(waitShape(j), now()) ? j.waitReason ?? null : waitFixed(j.waitReason), startedAt: j.startedAt ?? null, finishedAt: j.finishedAt ?? null, attempts: j.attempts ?? 0, hasLog: !!j.hasLog, outcomes: outcomesOf(j), ...(withheldJob(j, now()) ? { withheld: true, tests: countsOnly(j.tests), failure: null } : { tests: j.tests ?? null, failure: j.failure ?? null }), place: j.status === 'queued' ? line.indexOf(`${rec.key}/${j.n}`) + 1 : null })),
    };
  }

  // A finished job's log, and only when it has one. Not the job's own output,
  // whatever the file holds, unless textShown (an older record is withheld).
  const readLog = (key, n) => {
    const rec = recs.get(key);
    const j = rec && Number.isInteger(n) ? rec.jobs[n] : null;
    if (!finishedWithLog(j)) return null;
    if (!textShown(j, now())) return withheldLogOf(j);
    try { return fs.readFileSync(logFile(key, n), 'utf8'); } catch { return null; }
  };

  // Open pull requests whose newest CI came from an older worker or rules
  // (an 11-15 "Sandbox refused this workflow: , ", a sibling checkout with no
  // token): their current head runs again, at most `max` at a time, and only
  // while the line has room, so a backlog goes through the same slots as
  // everything else. open: [{ repo, number, headRefOid }]. Oldest first.
  function refreshStale(open, { max = 1, room = parallel() } = {}) {
    if (manualOnly || isPaused() || waiting().length >= room || [...recs.values()].some((r) => r.state === 'detecting')) return [];
    const due = (open ?? []).map((p) => ({ p, rec: latest(p.repo, p.number) }))
      .filter(({ p, rec }) => rec && staleRecord(rec) && /^[0-9a-f]{40}$/.test(p.headRefOid ?? '') && !rec.jobs?.some((j) => j.status === 'running'))
      .sort((a, b) => a.rec.at - b.rec.at).slice(0, max);
    for (const { p } of due) { log(`ci ${p.repo}#${p.number}: its CI is from an older worker; run again at ${p.headRefOid.slice(0, 7)}`); ensure(p.repo, p.number, p.headRefOid, { by: 'refresh' }); }
    return due.map(({ p }) => `${p.repo}#${p.number}`);
  }

  return { ensure, get, latest, tick, view, readLog, refreshStale, running: () => running.size, queued: () => waiting().length, summary: summaryOf };
}
