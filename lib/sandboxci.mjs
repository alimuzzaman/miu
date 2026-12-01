// A repository's GitHub Actions workflow as a fast check, run by the Sandbox
// CLI on the server Miu runs on (`sb ci run --local`). Miu's account has no
// Docker access, so it sends the commit to bin/miu-sandbox-ci, which runs as the
// account that owns Sandbox.
//
// The caller gets one of two answers. { status, out } means the workflow ran:
// status 0 passed, 1 failed. { notRun } means the server could not run it, and
// says why, so that a broken server is never reported as a broken pull request.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseWorkflows } from './ci.mjs';

const WORKFLOW = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
const JOB = /^\w[\w-]*$/;
const MATRIX_KEY = /^\w[\w-]*$/;
const MATRIX_VALUE = /^[\w.-]+$/;
const EVENT = /^[a-z_]{1,64}$/;
// GitHub's owner/name: an owner has letters, digits and hyphens; a name is never . or ..
export const REPO = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const MAX_REPOS = 10;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DEFAULT_MINUTES = 30;
const MAX_MINUTES = 240;
// bin/miu-sandbox-ci stops Sandbox a minute after the limit; this is for when it cannot.
const GRACE_MS = 2 * 60 * 1000;
// A worker in another account may not stop when asked. Miu moves on regardless.
const STOP_WAIT_MS = 30 * 1000;

// What is wrong with a fast check's sandbox_ci block; null when nothing is.
export function sandboxCiProblem(check) {
  if (check.sandbox_ci === undefined) return null;
  const ci = check.sandbox_ci;
  const name = check.label ?? 'a fast check';
  if (!ci || typeof ci !== 'object' || Array.isArray(ci)) return `The "sandbox_ci" of ${name} must be an object.`;
  if (check.cmd !== undefined) return `${name} has both "cmd" and "sandbox_ci". Keep one.`;
  if (typeof ci.workflow !== 'string' || !WORKFLOW.test(ci.workflow)) return `The "sandbox_ci.workflow" of ${name} must be a file directly in .github/workflows, like .github/workflows/test.yml.`;
  if (typeof ci.job !== 'string' || !JOB.test(ci.job)) return `The "sandbox_ci.job" of ${name} must be one job id. Add one fast check per job.`;
  if (ci.matrix !== undefined && (!ci.matrix || typeof ci.matrix !== 'object' || Array.isArray(ci.matrix) || !Object.entries(ci.matrix).every(([k, v]) => MATRIX_KEY.test(k) && ['string', 'number'].includes(typeof v) && MATRIX_VALUE.test(String(v))))) return `The "sandbox_ci.matrix" of ${name} must map matrix names to plain values.`;
  if (ci.event !== undefined && (typeof ci.event !== 'string' || !EVENT.test(ci.event))) return `The "sandbox_ci.event" of ${name} must be a GitHub event name.`;
  if (ci.timeout_minutes !== undefined && !(Number.isInteger(ci.timeout_minutes) && ci.timeout_minutes >= 1 && ci.timeout_minutes <= MAX_MINUTES)) return `The "sandbox_ci.timeout_minutes" of ${name} must be a whole number from 1 to ${MAX_MINUTES}.`;
  if (ci.repos !== undefined && !(Array.isArray(ci.repos) && ci.repos.length <= MAX_REPOS && ci.repos.every((r) => typeof r === 'string' && REPO.test(r)))) return `The "sandbox_ci.repos" of ${name} must be a list of up to ${MAX_REPOS} repositories, like owner/name.`;
  return null;
}

// What decides what act runs: the workflows, act's options (.actrc), the
// values act reads from the folder (.env, .vars, .input, .secrets) and what
// git archive leaves out (.gitattributes). A pull request from the repository
// itself runs with its own copies, as on GitHub: it chooses its jobs, never
// what holds them in. The worker drops .actrc and links there and applies its
// workflow policy to whatever workflow it gets; the token's repositories and
// the server's CI secrets a workflow may name come from the base branch
// (repoNeeds, allowedSecrets). A sibling is never shipped over these.
export const CI_DEFINITION = ['.github', '.actrc', '.env', '.vars', '.input', '.secrets', '.gitattributes'];

const secondsOf = (ci) => (ci.timeout_minutes ?? DEFAULT_MINUTES) * 60;
const workerArgs = (ci) => [ci.workflow, ci.event ?? 'pull_request', String(secondsOf(ci)), ci.job, ...Object.entries(ci.matrix ?? {}).map(([k, v]) => `${k}=${v}`)];
// $2 is the commit to send: HEAD of a checkout, or a sha in a bare clone.
// Miu writes the secrets header (below) on this shell's stdin; it goes to
// the worker first, then the tar. No secret is in an argument or the environment.
// git archive may read a throwaway object store (withMirrors); the worker never.
const SEND_COMMIT = '{ cat; git -C "$1" archive --format=tar "$2"; } | env -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES sudo -n -H -u "$3" "$4" "${@:5}"';
const REF = /^(HEAD|[0-9a-f]{40})$/;

const lastLine = (text) => text.trim().split('\n').pop()?.trim().slice(0, 300) ?? '';

// The worker's records (bin/miu-sandbox-ci): its stdout holds only lines it
// writes itself, each one line; everything its commands and Sandbox write
// goes to its stderr. Sandbox's result is the one `miu-ci-result v2` record;
// none, or more than one, is no result.
const RESULT = 'miu-ci-result v2 ';
function reportIn(stdout) {
  const results = String(stdout ?? '').split('\n').filter((l) => l.startsWith(RESULT));
  if (results.length !== 1) return null;
  try {
    const o = JSON.parse(results[0].slice(RESULT.length));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch { return null; }
}

// act's own closing line for a job. A step's output and a workflow's labels
// appear in the log too, so it has to be the whole line, in act's form.
const CLOSE_LINE = /^\[[^\n]*\]\s+🏁\s+Job (failed|succeeded)\s*$/gm;
// A cell's fixed outcome flags: the closing lines act wrote (failed,
// succeeded or both) and the no-node error. The worker reads them from the
// cell's canonical output before any masking or withholding and sends them
// (miu_closed, miu_no_node) in both classes; for an older worker's report
// they are read here the same way, from the cell's canonical output as it
// came. A cell is classified from these, its status and exit code only.
// No node is read again from the output whenever it is here (a shown run),
// whatever flag came with it; kept: the cap Sandbox kept each output to, as
// the worker says it (miu_kept), without which an output may have been cut.
// A "sandbox" run's report has no output, and its flag is the worker's own.
function flagsOf(cell, kept = null) {
  const timedOut = cell?.miu_timed_out === true || sandboxTimedOut(cell);
  const out = typeof cell?.output === 'string' ? cell.output : null;
  const c = canonText(out ?? '');
  const whole = out !== null && Number.isInteger(kept) && out.length < kept && !out.startsWith('[cut off: ');
  const noNode = out !== null ? whole && noNodeIn(c) : cell?.miu_no_node === true;
  const cleanup = out !== null ? whole && cleanupIn(c) : cell?.miu_cleanup === true;
  if (Array.isArray(cell?.miu_closed)) return { failed: cell.miu_closed.includes('failed'), succeeded: cell.miu_closed.includes('succeeded'), noNode, cleanup, timedOut };
  const ends = new Set([...c.matchAll(CLOSE_LINE)].map((m) => m[1]));
  return { failed: ends.has('failed'), succeeded: ends.has('succeeded'), noNode, cleanup, timedOut };
}
const NO_FLAGS = Object.freeze({ failed: false, succeeded: false, noNode: false, cleanup: false, timedOut: false });
// Sandbox's own answer for a cell it stopped at --timeout (ci.py, TimeoutExpired):
// failed, no exit code, these words. The job may have run any of its steps.
const sandboxTimedOut = (cell) => cell?.status === 'failed' && !Number.isInteger(cell.exit_code) && typeof cell.error === 'string' && /^timed out after \d+s$/.test(cell.error);
// act exits non-zero for a job that failed and also when Docker, the runner
// image or an action was not there; either way act started, so the job is
// failed. The exit code is the answer: a "Job succeeded" line in the output
// (a prerequisite job's, or one the job printed) never makes it passed. The
// one exception is no node (outcomeOf), which still counts as failed here.
const ranAndFailed = (cell) => Number.isInteger(cell?.exit_code) && cell.exit_code !== 0;
// act runs a JavaScript action (actions/cache, setup-node...) with the node of
// the job's own `container:` image, where GitHub mounts its own: an image with
// no node (php:8.3-cli) fails the step. These four lines of act, in this order
// (act 0.2.97, 2026-11-30; older runc words the error "container_linux.go:380:
// starting container process caused"). A step that prints the same error
// gives "docker exec cmd=[sh" and exit 1. Not run only when no step ran
// before it (no step started or ended and no output came before that step),
// all five lines (the step start too) carry one job prefix and name one step,
// no other step failed before or after it, the job closed as failed (same
// prefix), and the output was not cut. The worker reads it the same way
// (bin/miu-sandbox-ci no_node).
const P = String.raw`^(\[[^\n]*\])\s+`;
const NO_NODE_LINES = [String.raw`🐳\s+docker exec cmd=\[node `, String.raw`\|\s*OCI runtime exec failed: exec failed: .*exec: "node": executable file not found in \$PATH`, String.raw`❌\s+Failure - (Main|Pre) (.*) \[[^\]\n]*\]\s*$`, String.raw`exitcode '127': `].map((r) => new RegExp(P + r, 'u'));
const STEP_RUN = new RegExp(P + String.raw`⭐\s+Run (?:Main|Pre) `, 'u');
const STEP_OF = new RegExp(P + String.raw`⭐\s+Run (Main|Pre) (.*?)\s*$`, 'u');
const STEP_END = new RegExp(P + String.raw`(?:✅\s+Success|❌\s+Failure) - (?:Main|Pre|Post) `, 'u');
const ACT_SETUP = new RegExp(P + String.raw`(?:🐳|☁)\s`, 'u');
const STEP_OUTPUT = new RegExp(P + String.raw`\|`, 'u');
const ANY_FAILURE = new RegExp(P + String.raw`❌\s+Failure - `, 'u');
const JOB_FAILED = new RegExp(P + String.raw`🏁\s+Job failed\s*$`, 'u');
function noNodeIn(c) {
  const ls = c.split('\n');
  for (let i = 0; i + 3 < ls.length; i++) {
    const m = NO_NODE_LINES.map((re, k) => re.exec(ls[i + k]));
    if (!m.every(Boolean)) continue;
    let j = i - 1;
    while (j >= 0 && ACT_SETUP.test(ls[j])) j--;
    const start = j >= 0 ? STEP_OF.exec(ls[j]) : null;
    if (!start || m.some((x) => x[1] !== start[1]) || m[2][2] !== start[2] || m[2][3] !== start[3]) return false;
    if (ls.slice(0, j).some((l) => STEP_RUN.test(l) || STEP_END.test(l) || STEP_OUTPUT.test(l))) return false;
    // No other step failed after it, and the job closed as failed.
    const after = ls.slice(i + 4);
    return !after.some((l) => ANY_FAILURE.test(l)) && after.some((l) => JOB_FAILED.exec(l)?.[1] === start[1]);
  }
  return false;
}
// A nonzero exit from the runner's teardown, by positive evidence only:
// act's own line for a container it could not stop or remove, `[job] Error
// while stop job container: ...` (act 0.2.97 job_executor.go, written in
// "Complete job" before the job's 🏁 line; what a step prints comes after
// `[job]   |`, so a step cannot write it), from the job act ran last, which
// closed as succeeded after it with every one of its steps passed
// (`⭐ Run <step>` then `✅  Success - <step>`). No job may close as failed
// and no step of any job may fail. Without the teardown line, a nonzero exit
// stays failed. The worker reads it the same way (bin/miu-sandbox-ci cleanup).
const STEP_START = new RegExp(P + String.raw`⭐\s+Run (.*?)\s*$`, 'u');
const STEP_OK = new RegExp(P + String.raw`✅\s+Success - (.*?)(?:\s+\[[^\]\n]*\])?\s*$`, 'u');
const JOB_END = new RegExp(P + String.raw`🏁\s+Job (succeeded|failed)\s*$`, 'u');
const TEARDOWN = new RegExp(P + String.raw`Error while stop job container: `, 'u');
function cleanupIn(c) {
  const ls = c.split('\n');
  if (ls.some((l) => ANY_FAILURE.test(l) || JOB_END.exec(l)?.[2] === 'failed')) return false;
  let endAt = -1;
  ls.forEach((l, i) => { if (JOB_END.test(l)) endAt = i; });
  if (endAt < 0) return false;
  const job = JOB_END.exec(ls[endAt])[1];
  if (!ls.slice(0, endAt).some((l) => TEARDOWN.exec(l)?.[1] === job)) return false;
  const started = [], ok = [];
  for (const l of ls) {
    let m = STEP_START.exec(l);
    if (m && m[1] === job) { started.push(m[2]); continue; }
    m = STEP_OK.exec(l);
    if (m && m[1] === job) ok.push(m[2]);
  }
  return started.length > 0 && started.length === ok.length && started.every((n, i) => ok[i] === n);
}
// act exits 0 when a matrix value selects nothing, so a pass needs a job that ran.
const passed = (cell, f) => cell?.status === 'passed' && f.succeeded;
// Each job's outcome, kept with every answer, a not-run one too: by its
// place, passed or failed by the predicates above, and its exit code.
const outcomesOf = (cells, flags) => cells.map((c, i) => ({ job: i + 1, status: ranAndFailed(c, flags[i]) ? (runnerError(c, flags[i]) ? 'runner_error' : 'failed') : flags[i].timedOut ? 'timed_out' : passed(c, flags[i]) ? 'passed' : 'other', exit: Number.isInteger(c?.exit_code) ? c.exit_code : null }));
// A nonzero exit after every step of the job passed (cleanupIn): the runner's
// teardown failed, not the pull request. Not a pass either; its exit is kept.
const runnerError = (c, f) => ranAndFailed(c) && f.cleanup && !f.noNode && !f.timedOut;
// A cell that failed: a nonzero exit that is not a runner error, or Sandbox stopped it at its time limit.
const failedCell = (c, f) => (ranAndFailed(c, f) && !runnerError(c, f)) || f.timedOut;

// Every job's own output, for the CI tab's log (the result keeps only failures).
const logOf = (cells) => cells.map((c) => [`## ${c.label}${c.matrix ? ` ${JSON.stringify(c.matrix)}` : ''} (${c.status}${Number.isInteger(c.exit_code) ? `, exit ${c.exit_code}` : ''})`, c.output ?? ''].join('\n')).join('\n\n');

// The worker's line about the job's own test reports (a Vitest or Jest JSON
// report, JUnit XML), which it copies out of the job when the job names one:
// `miu-ci-tests {"total":n,"passed":n,"failedCount":n,"failed":[{file,name,message}]}`.
// Sandbox keeps only the tail of a job's output, so the failing tests' names
// would be lost with it. null when there is none.
export function testsIn(stdout) {
  for (const line of String(stdout ?? '').split('\n').reverse()) {
    if (!line.startsWith('miu-ci-tests ')) continue;
    try { const t = JSON.parse(line.slice(13)); return t && typeof t === 'object' && !Array.isArray(t) ? t : null; } catch { return null; }
  }
  return null;
}

// Why a job failed, read from its log, for a job whose test report names no
// failing test (or that wrote none): the step that failed, its exit code, and
// up to three lines that say what went wrong. Deterministic, and no model sees
// the log. Each step's output is its own: the step that failed the job is the
// first one that failed and did not continue (a cleanup step that fails after
// it does not replace it), never one of the worker's own steps, which carry
// this run's mark (bin/miu-sandbox-ci, `miu-ci-mark`). Within that step: a
// test runner's summary when it says tests failed, then known shapes (memory,
// time, a missing extension, a PHP fatal error, Composer, tsc, a FAIL line),
// else the step's last line that reads as an error. null when no step failed.
// The job wrote this text and the dashboard reads it in its own thread, so
// markers are read with string operations, at most the last 256 KB of a step
// is looked at, and each line is cut to 4 KB before any pattern sees it.
// act's lines: "[<job>]   | <output>", "[<job>] ⭐ Run Main <step>",
// "[<job>]   ❌  Failure - Main <step> [<time>]", "[<job>] exitcode 'N': failure".
const STEP_TAIL = 256 * 1024;
const LINE_MAX = 4096;
// The job's workspace (bin/miu-sandbox-ci), which says nothing to a reader.
const WORKSPACE = /\/tmp\/miu-ci\.[A-Za-z0-9]+\//g;
const stage = (s) => { for (const p of ['Main ', 'Pre ', 'Post ']) if (s.startsWith(p)) return s.slice(p.length); return s; };
const untimed = (s) => { const t = s.trimEnd(); const i = t.lastIndexOf(' ['); return t.endsWith(']') && i > 0 ? t.slice(0, i).trimEnd() : t; };
// act's prefix is "[<workflow>/<job>]", padded so that every job of one act
// run has the same length; a job name may hold "]" and even "] ⭐ Run".
// Sandbox's cell label is its own id (ci-d505-bbf50), not this prefix, so the
// prefix is found from the cell's output as a whole before any line is read:
// the "]" at the place most of act's own lines (output "|", one of act's
// markers, "exitcode", "Failed but continue") have one before that word, the
// last such place on a tie (a "]" in the name is at the same place
// on every line too). A "]" in a step's output is followed by other words, so
// it gets no vote. -1 when no place has most of those lines: failureIn then
// reads the log's tail as a whole. Steps are told apart by their display
// names: act prints no step id in this log (its JSON logger has one, which
// Sandbox does not give).
// The markers act puts after a job's prefix (its log strings, act 0.2.89).
const ACT_MARKS = ['⭐', '✅', '❌', '🏁', '🐳', '☁', '🧪', '💬', '⚙', '🚀', '🚧', '❓', '❗', '💾', '⚠'];
const actWord = (line, k) => line[k] === '|' || ACT_MARKS.some((m) => line.startsWith(m, k)) || line.startsWith("exitcode '", k) || line.startsWith('Failed but continue', k);
function prefixEnd(lines) {
  const seen = new Map();
  let act = 0;
  for (const line of lines) {
    if (line[0] !== '[') continue;
    let voted = false;
    for (let i = line.indexOf(']'); i > 0; i = line.indexOf(']', i + 1)) {
      let k = i + 1;
      while (k < line.length && k - i <= 64 && (line[k] === ' ' || line[k] === '\t')) k++;
      if (k === i + 1 || !actWord(line, k)) continue;
      seen.set(i, (seen.get(i) ?? 0) + 1);
      voted = true;
    }
    if (voted) act++;
  }
  let end = -1, most = 0;
  for (const [i, n] of seen) if (n > most || (n === most && i > end)) { end = i; most = n; }
  return most * 2 > act ? end : -1;
}
function stepsOf(output) {
  const steps = [];
  let cur = null, last = null;
  const lines = String(output ?? '').split('\n').map((l) => (l.length > LINE_MAX ? l.slice(0, LINE_MAX) : l));
  const end = prefixEnd(lines);
  if (end < 0) return null;
  for (const line of lines) {
    if (line[0] !== '[' || line[end] !== ']') continue;
    const t = line.slice(end + 1).trimStart();
    if (t.startsWith('|')) { if (cur) cur.out.push(t[1] === ' ' ? t.slice(2) : t.slice(1)); continue; }
    if (t.startsWith('⭐')) {
      const u = t.slice(1).trimStart();
      if (u.startsWith('Run ')) { cur = { name: stage(u.slice(4)).trim(), out: [], failed: false, continued: false, exit: null }; steps.push(cur); }
      continue;
    }
    if (t.startsWith('❌')) {
      const u = t.slice(1).trimStart();
      if (!u.startsWith('Failure - ')) continue;
      const name = untimed(stage(u.slice(10)));
      // Its own start line may be gone (Sandbox keeps the end of a long log):
      // the step is still known, with no output, since none is surely its own.
      let st = cur && cur.name === name ? cur : null;
      if (!st) { st = { name, out: [], failed: false, continued: false, exit: null }; steps.push(st); cur = null; }
      st.failed = true; last = st;
      continue;
    }
    if (t.startsWith("exitcode '")) { const n = Number.parseInt(t.slice(10), 10); if (last && last.exit === null && Number.isInteger(n)) last.exit = n; continue; }
    if (t.startsWith('Failed but continue next step') && last) last.continued = true;
  }
  return steps;
}
// Only lines that say something failed: a summary of a run that passed is not a reason.
const firstOf = (lines, re) => lines.find((l) => re.test(l))?.trim();
// PHPUnit: the first run that failed, its own "FAILURES!"/"ERRORS!" with the
// summary right under it and the list above it (a step may run it twice, or
// run another runner too). A marker without its own summary (a test that
// prints the word) is passed over for the next one.
function phpunitSaid(l) {
  let bad = -1, sum;
  for (let i = 0; i < l.length && !sum; i++) {
    if (l[i] !== 'FAILURES!' && l[i] !== 'ERRORS!') continue;
    sum = l.slice(i + 1, i + 3).find((x) => /^Tests: \d+, Assertions: \d+/.test(x))?.trim();
    bad = i;
  }
  if (!sum) return null;
  let from = 0;
  for (let i = bad - 1; i >= 0; i--) if (/^Tests: \d+, Assertions: \d+|^OK \(/.test(l[i])) { from = i + 1; break; }
  const run = l.slice(from, bad);
  const h = run.findIndex((x) => /^There (?:was|were) (?:\d+|one) (?:failures?|errors?):/.test(x));
  const k = h >= 0 ? run.findIndex((x, i) => i > h && /^1\) \S/.test(x)) : -1;
  if (k < 0) return [sum];
  // "1) Name\nmessage\n\nframes": the name without its namespace, and the message.
  const said = run.slice(k + 1, k + 12).find((x) => x.trim() && !/^\s*(?:phpvfscomposer:\/\/)?\/?\S+:\d+\s*$/.test(x));
  const name = run[k].slice(3).trim();
  const cut = name.lastIndexOf('\\', name.indexOf('::'));
  return [sum, `1) ${cut >= 0 ? name.slice(cut + 1) : name}${said ? `: ${said.trim()}` : ''}`];
}
// Jest, Vitest, node --test: their own summary of failures, and their own FAIL line.
function runnerSaid(l) {
  const sum = firstOf(l, /^\s*(?:Test Files|Tests:?)\s+\d+ failed\b|^# fail [1-9]/);
  if (!sum) return null;
  return [sum, firstOf(l, /^\s*(?:FAIL|✗|×|not ok)\s+\S/)].filter(Boolean);
}
// Composer's own words, found by plain substrings.
const COMPOSER = ['your requirements could not be resolved', 'your lock file does not contain a compatible set', 'lock file is not up to date', 'composer could not find a composer.json', ' event returned with error code', 'failed to download ', 'could not find package', 'could not find a matching version of package', 'could not authenticate against'];
const REASONS = [
  phpunitSaid,
  runnerSaid,
  // Memory before PHP's fatal errors: a fatal error is how PHP says it.
  (l) => { const m = firstOf(l, /Allowed memory size of \d+ bytes exhausted|JavaScript heap out of memory|\bOut of memory\b|\bOOMKilled\b/i); return m && [`Out of memory: ${m}`]; },
  (l) => { const m = firstOf(l, /Maximum execution time of \d+ seconds? exceeded|\btimed out\b|deadline exceeded|\btimeout of \d+ ?m?s exceeded/i); return m && [`Timed out: ${m}`]; },
  (l) => { const m = firstOf(l, /requires (?:PHP extension )?ext-[\w-]+|requested PHP extension [\w-]+ is missing|PHP extension [\w-]+ (?:is )?(?:missing|not (?:loaded|installed|enabled))|\bthe [\w-]+ extension is (?:required|missing|not (?:loaded|installed|enabled))/i); return m && [`Missing PHP extension: ${m.replace(/^- /, '')}`]; },
  (l) => { const m = firstOf(l, /^(?:PHP )?(?:Fatal error|Parse error):\s/); return m && [m.startsWith('PHP ') ? m : `PHP ${m}`]; },
  (l) => {
    const i = l.findIndex((x) => { const y = x.toLowerCase(); return y.trimStart().startsWith('[composer\\') || COMPOSER.some((c) => y.includes(c)); });
    if (i < 0) return null;
    const problem = l.slice(i + 1, i + 8).find((x) => x.trimStart().startsWith('- '));
    return [`Composer: ${l[i].trim()}`, ...(problem ? [problem.trim()] : [])];
  },
  (l) => { const m = firstOf(l, /\berror TS\d+:/); return m && [m]; },
  (l) => { const m = firstOf(l, /^\s*(?:FAIL|✗|×|not ok)\s+\S/); return m && [m]; },
];
// The output of a log whose prefix was not found, from one step only: the
// one that failed the job, by the same rule as stepsOf and failureIn (the
// first "❌ Failure" not followed by "Failed but continue", and not one of
// Miu's own steps), or else the last one. Its lines run from the "⭐ Run"
// before it, so an error an earlier step tolerated, or a later cleanup's, is
// not taken for the cause. Each whole line is read from the first "]" after
// its "[" that looks like act's prefix (spaces, then one of act's words):
// after "|" the rest is the step's output, even if it quotes a marker, and a
// marker counts only right there. A line with no such prefix is plain text.
// Only then is a line cut, to its last 4 KB.
function actAt(line) {
  if (line[0] !== '[') return -1;
  for (let i = line.indexOf(']'); i > 0; i = line.indexOf(']', i + 1)) {
    let k = i + 1;
    while (k < line.length && k - i <= 64 && (line[k] === ' ' || line[k] === '\t')) k++;
    if (k > i + 1 && actWord(line, k)) return k;
  }
  return -1;
}
function tailOf(output, own) {
  const lines = String(output ?? '').split('\n').slice(-20000);
  const word = lines.map(actAt);
  const at = (i) => lines[i].slice(word[i], word[i] + LINE_MAX);
  const end = (l) => (l.length > LINE_MAX ? l.slice(-LINE_MAX) : l);
  const fails = [];
  for (let i = 0; i < lines.length; i++) {
    if (word[i] < 0 || lines[i][word[i]] === '|') continue;
    const m = /^❌\s+Failure - (.*)$/.exec(at(i));
    if (m) fails.push({ i, name: untimed(stage(m[1])), continued: false });
    else if (fails.length && at(i).startsWith('Failed but continue next step')) fails.at(-1).continued = true;
  }
  const cause = fails.find((f) => !f.continued && !own(f.name));
  const to = cause ? cause.i : lines.length;
  let from = 0;
  for (let i = to - 1; i >= 0; i--) if (word[i] >= 0 && /^⭐\s+Run /.test(at(i))) { from = i + 1; break; }
  const said = [], rest = [];
  for (let i = from; i < to; i++) {
    const k = word[i];
    if (k >= 0 && lines[i][k] === '|') said.push(end(lines[i].slice(k + (lines[i][k + 1] === ' ' ? 2 : 1))));
    else if (k < 0) rest.push(end(lines[i]));
  }
  return { name: null, out: said.length ? said : rest, exit: null };
}
export function failureIn(output, mark = null) {
  const ownName = (name) => typeof mark === 'string' && /^Miu-[0-9a-f]{12}$/.test(mark) && name.startsWith(`${mark}: `);
  const own = (st) => ownName(st.name);
  // The worker sent its canonical form (no terminal controls); nothing is taken out here.
  const text = String(output ?? '');
  // No prefix found (too long, or unclear): the log's tail still says why,
  // with no step named, when a line there reads as an error.
  const steps = stepsOf(text);
  const st = steps === null ? tailOf(text, ownName) : steps.find((x) => x.failed && !x.continued && !own(x));
  if (!st) return null;
  let size = 0, from = st.out.length;
  while (from > 0 && size + st.out[from - 1].length + 1 <= STEP_TAIL) size += st.out[--from].length + 1;
  // A placeholder, never nothing, so text either side is not joined.
  const out = st.out.slice(from).map((l) => l.replace(WORKSPACE, '…/').trimEnd());
  let lines = null;
  for (const rule of REASONS) { lines = rule(out); if (lines?.length) break; }
  if (!lines?.length && st.exit === 137) lines = ['Killed (exit 137): most often out of memory'];
  if (!lines?.length && st.exit === 124) lines = ['Timed out (exit 124)'];
  if (!lines?.length) {
    const said = out.filter((l) => l.trim());
    const err = [...said].reverse().find((l) => /\b(?:error|fatal|failed|failure|exception|not found|denied|cannot|could not)\b/i.test(l));
    const last = err ?? (st.name === null ? undefined : said.at(-1));
    lines = last ? [last.trim()] : [];
  }
  if (st.name === null && !lines.length) return null;
  return { step: st.name === null ? null : st.name.slice(0, 200), exit: st.exit, lines: lines.slice(0, 3).map((l) => l.slice(0, 300)) };
}

// The worker's mark on the steps it adds to the job (bin/miu-sandbox-ci).
export function markIn(stdout) {
  for (const line of String(stdout ?? '').split('\n')) if (line.startsWith('miu-ci-mark ') && /^Miu-[0-9a-f]{12}$/.test(line.slice(12).trim())) return line.slice(12).trim();
  return null;
}

// Whether a credential reached the job: "sandbox" (Sandbox's own CI
// secrets, whose values the worker never sees, or a credential the Sandbox
// account holds for act, Docker or gh), "token" (the GitHub token Miu made
// for the run) or "none". The first line of the worker's output says, before
// anything from the job (bin/miu-sandbox-ci), with the marker's version. No
// such first line (an older worker, a spool taken up after a crash, a worker
// that stopped early) is "unknown", and so is one of another version: a
// worker before v3 did not check the account's own credentials.
export const CLASS_V = 3;
const CLASS_MARK = `miu-ci-secrets-class v${CLASS_V} `;
export function secretsClassIn(stdout) {
  const first = String(stdout ?? '').split('\n', 1)[0];
  const c = first.startsWith(CLASS_MARK) ? first.slice(CLASS_MARK.length) : '';
  return ['none', 'sandbox', 'token'].includes(c) ? c : 'unknown';
}
// GitHub's repository archive links (GET /repos/{owner}/{repo}/tarball and
// /zipball, a codeload.github.com URL with a token in its query) "expire after
// five minutes" (GitHub REST docs, "Download a repository archive"). A token
// can ask for one, and it may still work after the token is revoked, so a
// "token" run's text is shown no earlier than this long after GitHub
// confirmed the revocation.
export const TEXT_DELAY_MS = 5 * 60 * 1000;
// Git LFS hands out signed download links (an object store's URL) that work
// for up to an hour without the token that asked for them. A run whose token
// read a repository that uses LFS (filter=lfs in its .gitattributes) keeps
// its text, and the live mark that holds back later runs, this long after
// the revocation: the hour and two minutes for clocks.
export const LFS_HOLD_MS = 62 * 60 * 1000;
// When a stored job's text may be shown (lib/ci.mjs), from a v3 marker: 0 at
// once, a time, or null for never. Class "none" (no credential reached the
// job): at once. "token" with the revocation confirmed by GitHub (revoked,
// revokedAt; runOnWorker) before any of its text went anywhere: holdMs
// (TEXT_DELAY_MS, or LFS_HOLD_MS) after it. A run that started while another
// run's token, or a link it could have asked for, may still have worked
// (liveTokenUntil, runOnWorker): not before that time. "sandbox", an unknown
// class, an older record, or a token not confirmed revoked: never. Driven by
// the record alone, so a restart changes nothing.
export function textFrom(j) {
  if (!j || j.classV !== CLASS_V) return null;
  let at = 0;
  if (j.secrets === 'token') {
    if (j.revoked !== true || !Number.isFinite(j.revokedAt)) return null;
    at = j.revokedAt + Math.max(TEXT_DELAY_MS, Number.isFinite(j.holdMs) ? j.holdMs : 0);
  } else if (j.secrets !== 'none') return null;
  if (j.liveTokenUntil !== undefined && j.liveTokenUntil !== null) {
    if (!Number.isFinite(j.liveTokenUntil)) return null;
    at = Math.max(at, j.liveTokenUntil);
  }
  return at;
}
// now = Infinity: whether it is ever shown (what lib/ci.mjs keeps).
export const textShown = (j, now = Date.now()) => { const at = textFrom(j); return at !== null && now >= at; };
// A run's result (resultOf) as text may be shown at now: the same rule.
const resultShown = (r, now) => !r?.withheld && textShown({ ...r, classV: CLASS_V }, now);
// When a result's text may be shown, or null (bin/qa-run's fast checks refresh then).
export const resultTextFrom = (r) => (r?.withheld ? null : textFrom({ ...r, classV: CLASS_V }));
// What stands for a job's log, and its text, when the job may have had them.
export const WITHHELD_LOG = 'Not shown: this job may have received a credential that still works (CI secrets from Sandbox, or a GitHub token Miu made for this or another run and has not confirmed revoked, or confirmed less than five minutes ago), which Miu cannot take out of what the job wrote, so Miu keeps only its status, exit code and test counts.\n';
// Why a job did not run, when its text is withheld: these words only, never
// any from the job, Sandbox's errors or a cell. lib/ci.mjs reads busy and
// noJobRan by their words (BUSY, NO_JOB_RAN).
export const NOT_RUN = Object.freeze({
  busy: 'all Sandbox CI slots on this server are in use; try again later',
  applying: 'a Sandbox host apply is in progress on this server; try again later',
  memory: 'this server is busy (not enough free memory for a job); try again later',
  mismatch: 'the CI worker and Miu are from different releases; update them together',
  worker: 'the CI worker stopped before Sandbox gave a result (details withheld)',
  refused: 'Sandbox refused this workflow (details withheld)',
  noJobs: 'the workflow has no jobs to run',
  noNode: "act runs a JavaScript action with the node of the job's container image, which has none (GitHub mounts its own), so this job runs on GitHub only",
  noJobRan: 'act reported success, but no job ran',
  draining: 'CI runs from before Miu last started are still going; CI starts once they end; try again later',
  runnerError: 'runner error (cleanup): every step of the job passed, then act exited non-zero while it cleaned up; not the pull request\'s failure',
  unfinished: 'a job did not finish (details withheld)',
  tooLong: 'Sandbox CI passed its time limit and was stopped',
  withheld: 'not run (details withheld)',
});
// A job stopped at its time limit, by Sandbox (one cell) or by Miu (the
// whole worker): failed, never "not run", as it may have run any part of
// the pull request's code. NOT_RUN.tooLong stays for older records.
export const TIMED_OUT = 'timed out: the job passed its time limit and was stopped';
const FIXED = new Set([...Object.values(NOT_RUN), TIMED_OUT]);
// A reason as a job whose text is withheld may show it: one of NOT_RUN's, as
// it is, and anything else (an older record's, a worker's) as "details withheld".
export const fixedReason = (text) => (text == null || text === '' ? null : FIXED.has(text) ? text : NOT_RUN.withheld);
// Why a check did not run, as Miu may show it now: the run's own words only
// when its text may be shown (textShown; lib/ci.mjs, bin/qa-run).
export const notRunReason = (r, now = Date.now()) => (resultShown(r, now) ? r.notRun : fixedReason(r?.notRun));
// The worker's own words for a run it refused before any job (its last
// stderr line), as fixed words; nothing of the line itself.
function quietNotRun(stderr) {
  const l = lastLine(String(stderr ?? ''));
  if (/slots on this server are in use|could not take a Sandbox CI slot|held the CI lock/.test(l)) return NOT_RUN.busy;
  if (/no CI lock at/.test(l)) return NOT_RUN.mismatch;
  if (/host apply is in progress/.test(l)) return NOT_RUN.applying;
  if (/this server is busy/.test(l)) return NOT_RUN.memory;
  if (/no secrets header from Miu/.test(l)) return NOT_RUN.mismatch;
  return NOT_RUN.worker;
}

// A Sandbox CI run's jobs, each by its place, outcome and exit code
// (outcomesOf): only these fixed words and checked numbers.
export function outcomeLines(outcomes) {
  return (Array.isArray(outcomes) ? outcomes : []).filter((o) => Number.isInteger(o?.job) && o.job > 0 && ['passed', 'failed', 'timed_out', 'runner_error', 'other'].includes(o.status) && (o.exit === null || Number.isInteger(o.exit)))
    .map((o) => `job ${o.job} (${o.status === 'timed_out' ? 'timed out' : o.status === 'runner_error' ? 'runner error' : o.status}${o.exit === null ? '' : `, exit ${o.exit}`})`);
}
// A check's output as the QA run's fast checks show it (bin/qa-run,
// context/fast-checks.md): its last 40 lines, without PHPUnit's progress
// rows, then its jobs' outcomes; for a run whose text is withheld, the
// outcomes and test counts only. A result Miu made itself, with no class
// (its own timeout), has only fixed words.
export function fastCheckOutput(r, now = Date.now()) {
  if (r?.withheld || (r?.secrets !== undefined && !resultShown(r, now))) {
    // Only numbers Miu checked: each job's outcome and exit code, and the counts.
    const exits = outcomeLines(r.outcomes);
    const n = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
    const t = r.tests ?? {};
    const counts = [n(t.total) !== null && `${t.total} tests`, n(t.passed) !== null && `${t.passed} passed`, n(t.failedCount) !== null && `${t.failedCount} failed`, n(t.loadErrors) && `${t.loadErrors} test file${t.loadErrors === 1 ? '' : 's'} failed to load`].filter(Boolean);
    return [`_${WITHHELD_LOG.trim()}_`, ...(r.timedOut ? ['', TIMED_OUT] : []), ...(exits.length ? ['', ...exits.map((e) => `- ${e}`)] : []), ...(counts.length ? ['', `Tests: ${counts.join(', ')}`] : [])].join('\n');
  }
  // Each job's outcome, outside the excerpt, so a job that passed shows beside one that failed.
  const jobs = outcomeLines(r?.outcomes);
  return ['```', String(r?.out ?? '').split('\n').filter((l) => !/^\.+\s+\d+ \/ \d+/.test(l)).slice(-40).join('\n'), '```', ...(jobs.length ? ['', ...jobs.map((l) => `- ${l}`)] : [])].join('\n');
}

// The worker's canonical form (bin/miu-sandbox-ci CANON, the same ECMA-48
// parser): its text, its runs [canonical start, original start, length]
// back to the original, and whether a sequence was left open (ended by a
// line end or the end of the text, not its own terminator).
const CTL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const STR = '\x90\x98\x9d\x9e\x9f';
const isCtl = (o) => o < 0x20 || (o >= 0x7f && o <= 0x9f);
function scan(s) {
  const out = [], runs = [];
  let size = 0;
  const keep = (from, to, t = s.slice(from, to)) => {
    if (!t) return;
    const r = runs.at(-1);
    if (r && r[0] + r[2] === size && r[1] + r[2] === from) r[2] += t.length;
    else runs.push([size, from, t.length]);
    out.push(t);
    size += t.length;
  };
  // st: 0 ground, 1 escape, 2 escape intermediate, 3 CSI, 4 string, 5 ESC in a string
  let st = 0, from = 0, open = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i], o = s.charCodeAt(i);
    if (st === 0) {
      if (!isCtl(o) || c === '\n' || c === '\t') continue;
      keep(from, i);
      if (c === '\x1b') st = 1;
      else if (c === '\x9b') st = 3;
      else if (STR.includes(c)) st = 4;
      else if (c === '\r' && s[i + 1] !== '\n') keep(i, i + 1, '\n');
      from = i + 1;
      continue;
    }
    if (c === '\n') { st = 0; open = true; from = i; continue; }
    if (st >= 4) st = c === '\x07' || c === '\x9c' || (st === 5 && c === '\\') ? 0 : c === '\x1b' ? 5 : 4;
    else if (c === '\x1b') st = 1;
    else if (c === '\x9b') st = 3;
    else if (STR.includes(c)) st = 4;
    else if (isCtl(o)) { /* a control inside a sequence: part of it */ }
    else if (st === 3) { if (o >= 0x40 && o <= 0x7e) st = 0; }
    else if (st === 1 && c === '[') st = 3;
    else if (st === 1 && ']PX^_'.includes(c)) st = 4;
    else if (o >= 0x20 && o <= 0x2f) st = 2;
    else if (o >= 0x30 && o <= 0x7e) st = 0;
    else { st = 0; from = i; continue; }
    if (st === 0) from = i + 1;
  }
  if (st === 0) keep(from, s.length);
  return { text: out.join(''), runs, open: open || st !== 0 };
}
export const canonText = (text) => scan(String(text ?? '')).text;
// Said in place of a field that is not safe to show (maskField).
export const UNSAFE_TEXT = '[withheld: unsafe terminal controls]';
// The forms of the run's token git and actions/checkout use.
const tokenForms = (token) => (token ? [token, Buffer.from(`x-access-token:${token}`).toString('base64'), Buffer.from(token).toString('base64')] : []);
// Signed links work without the run's token, maybe after it is revoked: a
// token or jwt in the query of a GitHub URL (an archive link from
// codeload.github.com, a raw or release file from *.githubusercontent.com),
// and the signing values of an object store's URL on any host (AWS S3 and
// CloudFront, Google Cloud Storage, Azure SAS; Git LFS hands these out). Each
// URL is parsed (new URL) for its host, lower-cased without a trailing dot;
// each query value (before any #fragment) whose name, decoded, is one of
// these is masked where it stands in the text. The fragment is left alone.
const URL_LIKE = /\bhttps?:\/\/[^\s"'<>`]+/gi;
const GITHUB_PARAMS = new Set(['token', 'jwt']);
const SIGNED_PARAMS = new Set(['x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'signature', 'sig', 'se', 'sp', 'sv', 'expires', 'key-pair-id', 'x-goog-signature']);
const githubHost = (h) => h === 'github.com' || h.endsWith('.github.com') || h === 'githubusercontent.com' || h.endsWith('.githubusercontent.com');
function* urlSecrets(text) {
  for (const u of text.matchAll(URL_LIKE)) {
    let host;
    try { host = new URL(u[0]).hostname.toLowerCase().replace(/\.$/, ''); } catch { continue; }
    // The fragment first: a ? after the # is the fragment's, not a query.
    const hash = u[0].indexOf('#');
    const end = hash < 0 ? u[0].length : hash;
    const q = u[0].indexOf('?');
    if (q < 0 || q > end) continue;
    const query = u[0].slice(q + 1, end);
    let at = u.index + q + 1;
    // A second ? inside the query splits too: masking more is the safe side.
    for (const pair of query.split(/[&?]/)) {
      const eq = pair.indexOf('=');
      if (eq > 0 && eq < pair.length - 1) {
        let name;
        try { name = decodeURIComponent(pair.slice(0, eq).replace(/\+/g, ' ')).toLowerCase(); } catch { name = pair.slice(0, eq).toLowerCase(); }
        if (SIGNED_PARAMS.has(name) || (GITHUB_PARAMS.has(name) && githubHost(host))) yield [at + eq + 1, at + pair.length];
      }
      at += pair.length + 1;
    }
  }
}
function* spans(text, forms) {
  for (const f of forms) for (let k = text.indexOf(f); k >= 0; k = text.indexOf(f, k + 1)) yield [k, k + f.length];
  for (const m of text.matchAll(ANY_TOKEN)) yield [m.index, m.index + m[0].length];
  yield* urlSecrets(text);
}
// One Basic-header rule, as the worker has (bin/miu-sandbox-ci CANON).
const BASIC = /authorization\s*:\s*basic\s+([A-Za-z0-9+/=_-]{4,})/gi;
// The run's token forms, any installation token, a GitHub URL's token or
// jwt and a Basic header value:
// each match from every rule found on the same unchanged text, overlaps
// merged, then each merged span replaced once.
function redactText(text, forms) {
  const hits = [...spans(text, forms)];
  for (const m of text.matchAll(BASIC)) { const a = m.index + m[0].length - m[1].length; hits.push([a, a + m[1].length]); }
  if (!hits.length) return text;
  hits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let out = '', at = 0;
  for (const [a, b] of hits) {
    if (a < at) { at = Math.max(at, b); continue; }
    out += `${text.slice(at, a)}[secret removed]`;
    at = b;
  }
  return out + text.slice(at);
}
// One field of a run whose class is "none" (no credential reached the job),
// as defence in depth: its original redacted; nothing stripped or rewritten.
// A field with terminal controls is checked first, as the worker does
// (bin/miu-sandbox-ci CANON), and withheld whole when a sequence is left
// open, when a token found in the original is not one unbroken run of the
// canonical text, or when one found in the canonical text does not come
// from one unbroken run of the original.
export function maskField(x, token = null) {
  const original = String(x ?? '');
  const forms = tokenForms(token);
  if (CTL.test(original)) {
    const { text, runs, open } = scan(original);
    const whole = (at, [a, b]) => runs.some((r) => r[at] <= a && b <= r[at] + r[2]);
    if (open || ![...spans(original, forms)].every((h) => whole(1, h)) || ![...spans(text, forms)].every((h) => whole(0, h))) return UNSAFE_TEXT;
  }
  return redactText(original, forms);
}
// A "none" run's output with each string in it (each JSON value and key,
// every other line, its errors) as maskField keeps it.
function cleanIo(io, token) {
  const s = (x) => maskField(x, token);
  const deep = (v) => (typeof v === 'string' ? s(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [s(k), deep(x)])) : v);
  const line = (l) => {
    const head = ['miu-ci-tests ', RESULT, 'miu-ci-note '].find((h) => l.startsWith(h));
    if (!head) return s(l);
    try { return `${head}${JSON.stringify(deep(JSON.parse(l.slice(head.length))))}`; } catch { return s(l); }
  };
  return { stdout: String(io?.stdout ?? '').split('\n').map(line).join('\n'), stderr: s(io?.stderr ?? '') };
}

// What Miu keeps of a worker's run, from its stdout and stderr (exported for
// tests). token: the run's own GitHub token, when this process minted it.
// A confirmed "token" run comes back with its text, which callers show only
// from revokedAt + TEXT_DELAY_MS (textShown: fastCheckOutput, notRunReason,
// lib/ci.mjs).
// The class comes first, from the first line as the worker wrote it. A
// "none" run (no credential reached the job) gives its text, and so does a
// "token" run whose token GitHub confirmed revoked at revokedAt (a time;
// runOnWorker revokes before it reads the result). Any other run, an unknown
// class included (an older worker, a spool taken up after a crash, whose
// token this process never had), gives fixed fields only, read from the
// output as it came, with no masking: outcomes from the fixed flags, exit
// codes, test counts and fixed reasons (NOT_RUN). sent: Miu gave the run
// secret lines (its token), so the run is "token" whatever the worker says.
// Each caller here says: the worker's sender knows, and a spool taken up
// after a restart counts as sent unless its record says otherwise
// (adoptSandboxCi).
//
// liveTokenUntil: another run's token, or a link it could have asked for,
// may have worked until then while this run ran (runOnWorker): its text is
// shown from that time only (textFrom). holdMs: a token run's hold after its
// revocation. enabled false: the run overlapped runs from before Miu started
// (drainCi), so its class is "unknown".
//
// A run counts only when complete: a result with cells, or the worker's own
// refusal record, "miu-ci-preflight v2 worker" before it started sb ci run,
// or "miu-ci-preflight v2 sandbox" with Sandbox's refusal and no job. Any
// other "none" or "token" run (a spool cut short, a timeout) is "unknown".
// Sandbox's errors (stderr) are read only for a worker's refusal, whose
// lines are the worker's own.
export function resultOf(raw, token = null, { sent = false, revokedAt = null, liveTokenUntil = null, holdMs = TEXT_DELAY_MS, enabled = true } = {}) {
  const stdout = String(raw?.stdout ?? ''), stderr = String(raw?.stderr ?? '');
  const said = secretsClassIn(stdout);
  const given = reportIn(stdout);
  const ownLine = (l) => stdout.split('\n').includes(l);
  const cellsGiven = Array.isArray(given?.cells);
  const timedOut = ownLine('miu-ci-timed-out');
  const refusedBy = timedOut ? null
    : ownLine('miu-ci-preflight v2 worker') && !ownLine('miu-ci-started') && !given ? 'worker'
    : ownLine('miu-ci-preflight v2 sandbox') && given?.code === 'ci_preflight_blocked' && !given.cells?.length ? 'sandbox'
    : null;
  const complete = !!refusedBy || (!timedOut && cellsGiven);
  const claimed = said === 'none' && sent ? 'token' : said;
  const secrets = ['none', 'token'].includes(claimed) && (!complete || !enabled) ? 'unknown' : claimed;
  // Confirmed for this run's token: a "token" run's text may be shown, holdMs after it.
  const revoked = { ...(secrets === 'token' ? (Number.isFinite(revokedAt) ? { revoked: true, revokedAt, holdMs: Math.max(TEXT_DELAY_MS, holdMs) } : { revoked: false }) : {}), ...(Number.isFinite(liveTokenUntil) ? { liveTokenUntil } : {}) };
  // The worker's watchdog stopped sb ci run: failed and timed out, in every
  // class, whatever record came before it.
  if (timedOut) return { status: 1, timedOut: true, out: `${TIMED_OUT}\n`, secrets, ...revoked, withheld: true };
  if (secrets !== 'none' && !revoked.revoked) {
    const r = quietOutcomeOf(given, stderr);
    const tests = r.notRun ? null : testsIn(stdout);
    const n = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
    const counts = tests ? { total: n(tests.total), passed: n(tests.passed), failedCount: n(tests.failedCount), ...(n(tests.loadErrors) ? { loadErrors: n(tests.loadErrors) } : {}), failed: [], withheld: true } : null;
    return { ...r, secrets, ...revoked, withheld: true, ...(Array.isArray(given?.cells) && given.cells.length ? { log: WITHHELD_LOG } : {}), ...(counts ? { tests: counts } : {}) };
  }
  // The flags from the report as the worker sent it, before any masking.
  const flags = (Array.isArray(given?.cells) ? given.cells : []).map((c) => flagsOf(c, given.miu_kept));
  const io = cleanIo({ stdout, stderr: refusedBy === 'worker' ? stderr : '' }, token);
  const report = reportIn(io.stdout);
  const r = outcomeOf(report, flags, io.stderr);
  const cells = report?.cells;
  const tests = r.notRun ? null : testsIn(io.stdout);
  const failed = r.status === 1 && Array.isArray(cells) ? cells.filter((c, i) => failedCell(c, flags[i] ?? NO_FLAGS)) : [];
  // failureIn rewrites lines (a workspace path to "…/"): masked again after.
  const found = failed.length ? failureIn(failed[0].output, markIn(io.stdout)) : null;
  const failure = found && { ...found, step: found.step === null ? null : maskField(found.step, token), lines: found.lines.map((l) => maskField(l, token)) };
  // What the worker changed for the run (node for a container job), first in the log.
  const notes = String(io.stdout ?? '').split('\n').filter((l) => l.startsWith('miu-ci-note ')).map(noteOf).filter(Boolean).map((n) => `Note: ${n.slice(0, 300)}\n`).join('');
  const log = Array.isArray(cells) && cells.length ? notes + logOf(cells) : null;
  return { ...r, secrets, ...revoked, ...(log !== null ? { log } : {}), ...(tests ? { tests } : {}), ...(failure ? { failure } : {}) };
}

// A worker note: one JSON string, on one line.
const noteOf = (l) => { try { const n = JSON.parse(l.slice(12)); return typeof n === 'string' ? n.replace(/[\r\n]+/g, ' ') : null; } catch { return null; } };

// A "none" run's outcome, from its masked report and each cell's flags.
function outcomeOf(report, flags, stderr) {
  if (!report) return { notRun: lastLine(stderr) || 'the Sandbox CLI gave no result' };
  if (report.code === 'ci_preflight_blocked') {
    // Sandbox lists the blocking differences by id (older ones as { id }).
    const ids = (report.preflight?.blocking ?? []).map((b) => (typeof b === 'string' ? b : b?.id)).filter(Boolean).join(', ');
    return { notRun: `Sandbox refused this workflow${ids ? `: ${ids}` : ''}` };
  }
  const cells = Array.isArray(report.cells) ? report.cells : [];
  if (!cells.length) return { notRun: 'the workflow has no jobs to run' };
  const f = (i) => flags[i] ?? NO_FLAGS;
  const outcomes = outcomesOf(cells, cells.map((c, i) => f(i)));
  const failed = cells.filter((c, i) => failedCell(c, f(i)));
  const timedOut = cells.some((c, i) => f(i).timedOut);
  const noNode = cells.find((c, i) => ranAndFailed(c, f(i)) && f(i).noNode);
  // Only when no other cell failed: one cell must not hide another's failure.
  if (noNode && cells.every((c, i) => !failedCell(c, f(i)) || (f(i).noNode && !f(i).timedOut))) return { notRun: `${noNode.label}: act runs a JavaScript action with the node of the job's container image, which has none (GitHub mounts its own), so this job runs on GitHub only`, outcomes };
  if (failed.length) {
    const out = failed.map((c) => [`## ${c.label}${c.matrix ? ` ${JSON.stringify(c.matrix)}` : ''} (${Number.isInteger(c.exit_code) ? `exit ${c.exit_code}` : 'timed out'})`, c.output ?? ''].join('\n')).join('\n\n');
    return { status: 1, out, outcomes, ...(timedOut ? { timedOut: true } : {}) };
  }
  const runner = cells.find((c, i) => runnerError(c, f(i)));
  if (runner) return { notRun: `${runner.label}: runner error (cleanup): every step of the job passed, then act exited ${runner.exit_code} while it cleaned up; not the pull request's failure`, outcomes };
  const k = cells.findIndex((c, i) => !passed(c, f(i)));
  const stuck = cells[k];
  if (stuck?.status === 'passed') return { notRun: `${stuck.label}: act reported success, but no job ran`, outcomes };
  if (stuck) return { notRun: `${stuck.label}: ${lastLine(String(stuck.error ?? (stuck.output || stuck.status)))}`, outcomes };
  return { status: 0, out: `${cells.length} of ${cells.length} passed`, outcomes };
}
// A withheld run's outcome from the fixed parts of its report only: each
// cell by its place, its status, exit code and flags. Only NOT_RUN's words
// come out; nothing else from the report or Sandbox's errors.
function quietOutcomeOf(report, stderr) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return { notRun: quietNotRun(stderr) };
  if (report.code === 'ci_preflight_blocked') return { notRun: NOT_RUN.refused };
  const cells = Array.isArray(report.cells) ? report.cells.filter((c) => c && typeof c === 'object') : [];
  if (!cells.length) return { notRun: NOT_RUN.noJobs };
  // A token run's report has the outputs (the worker withholds only "sandbox"): no-node from them, as for a shown one.
  const flags = cells.map((c) => flagsOf(c, report.miu_kept));
  const outcomes = outcomesOf(cells, flags);
  const each = outcomeLines(outcomes).map((l) => `## ${l}`).join('\n');
  const failed = cells.filter((c, i) => failedCell(c, flags[i]));
  const timedOut = flags.some((f) => f.timedOut);
  if (failed.length && cells.every((c, i) => !failedCell(c, flags[i]) || (flags[i].noNode && !flags[i].timedOut))) return { notRun: NOT_RUN.noNode, outcomes };
  if (failed.length) return { status: 1, out: `${each}\n${WITHHELD_LOG}`, outcomes, ...(timedOut ? { timedOut: true } : {}) };
  if (cells.some((c, i) => runnerError(c, flags[i]))) return { notRun: NOT_RUN.runnerError, outcomes };
  const stuck = cells.find((c, i) => !passed(c, flags[i]));
  if (stuck?.status === 'passed') return { notRun: NOT_RUN.noJobRan, outcomes };
  if (stuck) return { notRun: NOT_RUN.unfinished, outcomes };
  return { status: 0, out: `${cells.length} of ${cells.length} passed\n${each}`, outcomes };
}

// ---- the repositories a run reaches over the network
//
// act runs the pull request from a tar, but a step can still reach GitHub: a
// checkout by name, a git clone, a gh call, a private Composer or npm
// dependency. Miu's GitHub App mints one token per run for those
// repositories (the pull request's own only when a step names it) and no
// others: contents read only, GitHub's one-hour expiry, never cached, and
// revoked when the run ends. A run that reaches none gets no token. The
// profile's sibling is shipped in the tar instead (bin/qa-dashboard), so a
// workflow that skips its own download under act (`if: ${{ !env.ACT }}`)
// needs none for it. The job gets it as GITHUB_TOKEN (act's github.token) and as each
// secret the workflow uses for a GitHub token. The pull request's code can
// read it. Only the App's owner's repositories go in it; a public repository
// of another owner is read with it as with any token, and a checkout of one
// that is not public is not run.

const SECRET_REF = /\bsecrets\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*['"]([A-Za-z_]\w*)['"]\s*\])/g;
const EXPR = /\$\{\{([\s\S]*?)\}\}/g;
// Whether to make a GitHub token for the job (accessFor): only when the
// workflow names one, github.token or secrets.GITHUB_TOKEN, anywhere in the
// job, a step act leaves out (if: !env.ACT) included. This decides what the
// job can do, not what Miu shows: a job that got a token is shown only once
// the token is confirmed revoked (resultOf).
const TOKEN_REF = /\bgithub\s*(?:\.\s*token\b|\[\s*['"]token['"]\s*\])|\bsecrets\s*(?:\.\s*github_token\b|\[\s*['"]github_token['"]\s*\])/i;
const stringsIn = (v, out = [], depth = 0) => { if (typeof v === 'string') out.push(v); else if (v && typeof v === 'object' && depth < 64) for (const x of Object.values(v)) stringsIn(x, out, depth + 1); return out; };
const usesToken = (node) => stringsIn(node).some((t) => TOKEN_REF.test(t));
const needsOf = (job) => { const n = job?.needs ?? []; return typeof n === 'string' ? [n] : Array.isArray(n) ? n.filter((x) => typeof x === 'string') : []; };
const NAME = '[A-Za-z0-9_.-]+';
// What a run: script fetches from: a github.com URL, gh repo clone, gh api repos/..., gh -R/--repo.
const FETCHES = [
  new RegExp(`github\\.com[:/](${NAME})/(${NAME})`, 'g'),
  new RegExp(`\\bgh\\s+repo\\s+clone\\s+(${NAME})/(${NAME})`, 'g'),
  new RegExp(`\\bgh\\s+api\\s+/?repos/(${NAME})/(${NAME})`, 'g'),
  new RegExp(`\\bgh\\b[^\\n]*?\\s(?:-R|--repo)[=\\s]+(${NAME})/(${NAME})`, 'g'),
];
const repoName = (o, n) => `${o}/${n.replace(/\.git$/i, '')}`;
const ownSyntax = /\$\{\{\s*github\.repository\s*\}\}/g;
// A step act leaves out: its `if` is exactly `!env.ACT` (act sets ACT=true).
// Miu ships what such a step would download, like the profile's sibling.
const skippedUnderAct = (cond) => typeof cond === 'string' && /^\s*(?:\$\{\{\s*)?!\s*env\.ACT\s*(?:\}\})?\s*$/.test(cond);

// What the job, and the jobs it needs, reach:
// { checkouts, fetches: ['owner/name'], secrets: ['NAME'], token, composer, npm }, or { problem }.
// token: the job uses github.token or secrets.GITHUB_TOKEN, so it gets one.
// own stands in for ${{ github.repository }}.
export function reposNeeded(doc, job, own = '') {
  const jobs = doc && typeof doc === 'object' && doc.jobs && typeof doc.jobs === 'object' ? doc.jobs : {};
  const checkouts = new Set();
  const fetches = new Set();
  const secrets = new Set();
  let composer = false, npm = false;
  let token = usesToken(doc?.env ?? null);
  const seen = new Set();
  const todo = [job];
  // A secret beside github.token in one expression is a GitHub token too.
  const tokenSecrets = (text) => { for (const [, e] of String(text).matchAll(EXPR)) if (/\bgithub\.token\b/.test(e)) for (const m of e.matchAll(SECRET_REF)) secrets.add(m[1] ?? m[2]); };
  while (todo.length) {
    const id = todo.pop();
    if (seen.has(id) || !jobs[id] || typeof jobs[id] !== 'object') continue;
    seen.add(id);
    if (usesToken(jobs[id])) token = true;
    tokenSecrets(JSON.stringify(jobs[id].env ?? {}));
    for (const st of Array.isArray(jobs[id].steps) ? jobs[id].steps : []) {
      if (!st || typeof st !== 'object' || skippedUnderAct(st.if)) continue;
      tokenSecrets(JSON.stringify(st));
      if (typeof st.uses === 'string' && /^actions\/checkout@/i.test(st.uses)) {
        const w = st.with && typeof st.with === 'object' ? st.with : {};
        const r = typeof w.repository === 'string' ? w.repository.replace(ownSyntax, own) : w.repository;
        if (r !== undefined && r !== null && r !== '') {
          if (typeof r !== 'string' || !REPO.test(r)) return { problem: `a checkout in job ${id} names its repository with an expression or not as owner/name, so Miu cannot tell what to give it access to` };
          checkouts.add(r);
        } else if (Object.hasOwn(w, 'ref')) {
          // act checks out the run's own commit itself only with no ref
          // (act 0.2.97 isLocalCheckout); with one, actions/checkout fetches
          // this repository from GitHub, as a checkout that names it does.
          if (!REPO.test(own)) return { problem: `a checkout in job ${id} fetches a ref of this repository, and Miu does not know its name to give it access` };
          checkouts.add(own);
        }
        for (const m of String(w.token ?? '').matchAll(SECRET_REF)) secrets.add(m[1] ?? m[2]);
      }
      if (typeof st.run === 'string') {
        const run = st.run.replace(ownSyntax, own);
        for (const re of FETCHES) for (const m of run.matchAll(re)) fetches.add(repoName(m[1], m[2]));
        if (/\bcomposer\s+(?:install|update|require|create-project)\b/.test(run)) composer = true;
        if (/\b(?:npm\s+(?:ci|install|i)|yarn(?:\s+install)?|pnpm\s+(?:install|i))\b/.test(run)) npm = true;
      }
    }
    todo.push(...needsOf(jobs[id]));
  }
  return { checkouts: [...checkouts], fetches: [...fetches].filter((r) => REPO.test(r)), secrets: [...secrets], token, composer, npm };
}

// GitHub repositories a composer.json or package.json pulls from: Composer's
// vcs/git/github repositories, npm's github: and git URLs and owner/name.
export function manifestRepos(composerJson, packageJson) {
  const out = new Set();
  const fromUrl = (u) => { const m = String(u).match(new RegExp(`github\\.com[:/](${NAME})/(${NAME})`)); if (m) out.add(repoName(m[1], m[2])); };
  try {
    const c = composerJson ? JSON.parse(composerJson) : null;
    const repos = Array.isArray(c?.repositories) ? c.repositories : c?.repositories && typeof c.repositories === 'object' ? Object.values(c.repositories) : [];
    for (const r of repos) if (r && ['vcs', 'git', 'github'].includes(r.type)) fromUrl(r.url);
  } catch { /* not JSON: Composer fails on it by itself */ }
  try {
    const p = packageJson ? JSON.parse(packageJson) : null;
    for (const deps of [p?.dependencies, p?.devDependencies, p?.optionalDependencies]) {
      for (const v of Object.values(deps && typeof deps === 'object' ? deps : {})) {
        const s = String(v);
        const short = s.match(new RegExp(`^(?:github:)?(${NAME})/(${NAME})(?:#.*)?$`));
        if (short && !s.startsWith('.') && !/^(?:file|link|workspace|npm):/.test(s)) out.add(repoName(short[1], short[2]));
        else if (/^git/.test(s)) fromUrl(s);
      }
    }
  } catch { /* the same for npm */ }
  return [...out].filter((r) => REPO.test(r));
}

const gitShow = (dir, ref, file) => new Promise((resolve) => {
  execFile('git', ['-C', dir, 'show', `${ref}:${file}`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 60000 }, (e, out) => resolve(e ? null : out));
});

// The token, and whether a repository it reads the code of uses Git LFS
// (lfsCheck; the LFS hold, runOnWorker): true on any answer that is not clear.
async function defaultMint(owner, names, opts) {
  const { ciRepoToken } = await import('./ghapp.mjs');
  const got = await ciRepoToken(owner, names, opts);
  if (!got?.token || opts?.permissions) return got;
  let lfs = false;
  for (const n of names) if (await lfsCheck(`${owner}/${n}`, got.token)) { lfs = true; break; }
  return { ...got, lfs };
}
// true only when GitHub confirmed the revocation (ghapp revokeConfirmed).
async function defaultRevoke(token) {
  const { revokeConfirmed } = await import('./ghapp.mjs');
  return revokeConfirmed(token);
}

// What one tree of the repository says the run reaches: its workflow, and
// its composer.json and package.json when a step runs Composer or npm.
async function needsAt(ci, dir, at, own) {
  const text = await gitShow(dir, at, ci.workflow);
  let found = { checkouts: [], fetches: [], secrets: [], token: false };
  if (text !== null) {
    const [w] = await parseWorkflows([{ path: ci.workflow, text }]);
    if (w?.doc) found = reposNeeded(w.doc, ci.job, own);
  }
  if (found.problem) return found;
  const manifests = found.composer || found.npm
    ? manifestRepos(found.composer ? await gitShow(dir, at, 'composer.json') : null, found.npm ? await gitShow(dir, at, 'package.json') : null)
    : [];
  return { repos: [...found.checkouts, ...found.fetches, ...manifests], checkouts: found.checkouts, secrets: found.secrets, token: found.token === true };
}

// Sandbox fills every secrets.X inside ${{ }} of a step that reaches act from
// the server's ci_secrets (sandbox.local.yml), unless Miu gives it, with this
// pattern over the parsed step. These read the parsed workflow the same way.
const exprSecrets = (value, out) => { for (const [, e] of JSON.stringify(value ?? null).matchAll(EXPR)) for (const m of e.matchAll(SECRET_REF)) out.add(m[1] ?? m[2]); };
// Sandbox's deploy-class actions (ci.py _DENY_LIST_*): it stubs them and fills
// none of their secrets.
const DEPLOY_PREFIXES = ['10up/action-wordpress-plugin-deploy', '10up/action-wordpress-plugin-asset-update'];
const DEPLOY_WORDS = ['deploy', 'release', 'publish', 'gh-pages', 'svn', 'push'];
const deployClass = (uses) => { const p = String(uses).split('@')[0].toLowerCase(); return DEPLOY_PREFIXES.includes(p) || DEPLOY_WORDS.some((w) => p.includes(w)); };
// The secrets a job names in the steps act runs, step by step as Sandbox
// reads them. Sandbox fills only the --job's own steps; the jobs it needs get
// the same file, so they reach no other name. withDeploy: count deploy-class
// steps too, stricter.
function jobSecrets(doc, job, { withDeploy }) {
  const out = new Set();
  const j = doc?.jobs && typeof doc.jobs === 'object' ? doc.jobs[job] : null;
  for (const st of j && typeof j === 'object' && Array.isArray(j.steps) ? j.steps : []) {
    if (!st || typeof st !== 'object' || skippedUnderAct(st.if)) continue;
    if (!withDeploy && typeof st.uses === 'string' && deployClass(st.uses)) continue;
    exprSecrets(st, out);
  }
  return out;
}
// The server's CI secrets a run may name: those the same job names in the
// workflow at `from`, the base branch's tip, in steps
// Sandbox fills. A pull request writes its own workflow, so it gets no secret
// that job does not already get. No `from`, or no such job: none.
async function allowedSecrets(dir, from, ci) {
  if (!from) return new Set();
  const text = await gitShow(dir, from, ci.workflow);
  const [w] = text === null ? [] : await parseWorkflows([{ path: ci.workflow, text }]).catch(() => []);
  return jobSecrets(w?.doc, ci.job, { withDeploy: false });
}
// What the run's job names, as parsed (YAML escapes decoded), deploy-class
// steps included: at least what Sandbox fills. null when it cannot be read. A
// file that is not a YAML mapping names none here: the worker refuses it, and
// checks names on what act reads.
async function namedSecrets(dir, ref, ci) {
  const text = await gitShow(dir, ref, ci.workflow);
  if (text === null) return null;
  const [w] = await parseWorkflows([{ path: ci.workflow, text }]).catch(() => [{}]);
  return jobSecrets(w?.doc, ci.job, { withDeploy: true });
}

const unique = (list) => [...new Map(list.map((r) => [r.toLowerCase(), r])).values()];
const ownerOf = (r) => r.split('/')[0].toLowerCase();

// The repositories a run may read, and what it will try to read.
// Granted: the profile's sandbox_ci.repos and what the base branch's tip
// (trustedRef) says the run reaches, the pull request's own repo included
// when a step names it. Without a
// trustedRef (a QA run's fast check) nothing is read from the repository
// for this: its workflow and manifests are the pull request's own.
// Needed: what the tree being run (ref) says, which the pull request may
// have changed. A need outside the grant is not run, never a wider token.
export async function repoNeeds(ci, dir, ref, own, trustedRef) {
  const trusted = trustedRef ? await needsAt(ci, dir, trustedRef, own) : { repos: [], checkouts: [], secrets: [] };
  if (trusted.problem) return trusted;
  const run = trustedRef === ref ? trusted : await needsAt(ci, dir, ref, own);
  if (run.problem) return run;
  // The pull request's own repo is in it only when a step fetches it by name.
  const granted = unique([...(ci.repos ?? []), ...trusted.repos]);
  const owner = ownerOf(own || granted[0] || run.repos[0] || '');
  const grantedKeys = new Set(granted.map((r) => r.toLowerCase()));
  const outside = unique(run.repos).filter((r) => ownerOf(r) === owner && !grantedKeys.has(r.toLowerCase()));
  return { repos: granted, checkouts: unique([...trusted.checkouts, ...run.checkouts]), secrets: [...new Set([...trusted.secrets, ...run.secrets])], token: run.token === true, outside };
}

// GITHUB_TOKEN and at most this many more names (the worker's header is one digit).
const MAX_ALIASES = 8;
const MAX_MIRRORS = 4;
export const MIRRORS_FILE = '/etc/miu/ci-mirrors';

// Repositories this server reads with a deploy key instead of the GitHub App:
// the first word of each line of the root-owned list bin/miu-sandbox-ci reads
// (repository, key file, the key's fingerprint). Miu only names them; the
// worker picks the key and checks it.
export function deployKeyRepos(file = MIRRORS_FILE) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0]).filter((r) => REPO.test(r));
}

// { secrets: [[name, value]], token, mirrors: ['owner/name'] } for the run, or { notRun }.
// mint is called only when the run needs a token; runOnWorker's takes the
// whole run lock and marks the token live first.
// mirrors: granted repos the run reads other than by actions/checkout (Composer,
// npm, git), which this server reads with a deploy key (deployKeyRepos).
async function accessFor(ci, dir, ref, own, trustedRef, mint, keyed = [], beforeMint = async () => ({}), secretsFrom = trustedRef) {
  const need = await repoNeeds(ci, dir, ref, own, trustedRef).catch((e) => ({ problem: `could not read what the workflow needs: ${String(e.message).slice(0, 200)}` }));
  if (need.problem) return { notRun: need.problem };
  if (need.outside.length) return { notRun: `no access to ${need.outside.join(', ')}: ${trustedRef ? 'the pull request needs it and its base branch does not' : 'a job its base branch does not run the same way gets only the repositories in the profile\'s repos'}` };
  const owner = (own || need.repos[0] || '').split('/')[0];
  const granted = need.repos.filter((r) => ownerOf(r) === owner.toLowerCase());
  // actions/checkout fetches with a token, so a checked-out repo is never read with a key.
  // The list's spelling: each sudo rule for bin/miu-ci-mirror names it exactly.
  const keyedAs = new Map(keyed.map((r) => [r.toLowerCase(), r]));
  const checkedOut = new Set(need.checkouts.map((r) => r.toLowerCase()));
  const viaKey = granted.filter((r) => keyedAs.has(r.toLowerCase()) && !checkedOut.has(r.toLowerCase()));
  const mirrors = [...new Set(viaKey.map((r) => keyedAs.get(r.toLowerCase())))];
  if (mirrors.length > MAX_MIRRORS) return { notRun: `the run reads ${mirrors.length} repositories with a deploy key; Miu gives at most ${MAX_MIRRORS}` };
  const mine = granted.filter((r) => !viaKey.includes(r));
  // Another owner's checkout must be public; its other mentions (downloads) are left alone.
  const elsewhere = need.checkouts.filter((r) => ownerOf(r) !== owner.toLowerCase());
  // actions/checkout wants a token even for a public repo: then one that reads no code.
  const names = ['GITHUB_TOKEN', ...need.secrets.filter((n) => n !== 'GITHUB_TOKEN' && SECRET_NAME.test(n))];
  if (names.length > MAX_ALIASES + 1) return { notRun: `the workflow uses ${names.length - 1} secrets as a GitHub token; Miu gives at most ${MAX_ALIASES}` };
  // Names Miu gives (the token) win over the server's; any other the workflow
  // names must be one the base branch's workflows name too.
  // The worker checks the same again on the files act reads (allow=, below).
  // A job that uses github.token gets a real one, as on GitHub, and so has a
  // credential: the worker then says "token", and Miu shows the job's text
  // only once GitHub confirmed the token revoked, TEXT_DELAY_MS later
  // (textShown), with the run lock held until then (runOnWorker).
  const wantsToken = need.secrets.length > 0 || need.token === true;
  const given = mine.length || elsewhere.length || wantsToken ? new Set(names) : new Set();
  const allowed = await allowedSecrets(dir, secretsFrom, ci);
  const named = await namedSecrets(dir, ref, ci);
  if (named === null) return { notRun: `could not read ${ci.workflow} (missing or over 4 MB) to check which CI secrets it names` };
  const fresh = [...named].filter((n) => !given.has(n) && !allowed.has(n));
  if (fresh.length) return { notRun: `the workflow names ${fresh.length === 1 ? 'a secret' : 'secrets'} (${fresh.slice(0, 5).join(', ')}) that job ${ci.job} on the base branch does not; a pull request's own workflow gets only the server's CI secrets the base branch's same job already uses` };
  const allow = [...allowed].filter((n) => !given.has(n) && SECRET_NAME.test(n)).sort();
  if (allow.join(',').length > 2048) return { notRun: 'the base branch\'s job names more CI secrets than Miu passes to the worker' };
  // The deploy-key copies, which can take minutes, before any token exists.
  const prepared = mirrors.length ? await beforeMint(mirrors) : {};
  if (prepared.notRun) return prepared;
  // Nothing to read with a token, and none named: none.
  if (!mine.length && !elsewhere.length && !wantsToken) return { secrets: [], mirrors, prepared, allow };
  // A workflow that names one anyway (Pro's COMPOSER_AUTH, after the deploy
  // key took its private package) gets one that reads no code, as below: on
  // GitHub github.token is always a real token, and Composer sends it with
  // every download, public ones too.
  if (!mine.length && !own) return { notRun: `the workflow ${elsewhere.length ? `checks out ${elsewhere.join(', ')}` : 'uses a GitHub token'}, and Miu does not know this pull request's repository to make a token with` };
  const opts = mine.length ? { publicRepos: elsewhere } : { publicRepos: elsewhere, permissions: { metadata: 'read' } };
  const wanted = mine.length || elsewhere.length ? [...mine, ...elsewhere] : [own];
  let got;
  try { got = await mint(owner, (mine.length ? mine : [own]).map((r) => r.split('/')[1]), opts); }
  catch (e) { return { notRun: `could not get access to ${wanted.join(', ')}: ${String(e.message).slice(0, 200)}` }; }
  if (!got?.token) return { notRun: `no access to ${(got?.missing?.length ? got.missing : wanted).join(', ')}: ${got?.missing?.every((r) => ownerOf(r) !== owner.toLowerCase()) ? 'it is not public' : 'install the Miu GitHub App there, or give this server a deploy key for it (docs/install.md; a deploy key serves Composer, npm and git, not actions/checkout)'}` };
  // reads: what the token reads the code of (a metadata-only token reads none), for the LFS hold.
  return { token: got.token, secrets: names.map((n) => [n, got.token]), mirrors, prepared, allow, reads: mine.length ? mine : [], lfs: got.lfs === true };
}

// The first thing on the worker's stdin: how many secrets, then NAME=value lines.
// ---- deploy-key repositories: the job's copy

const run = (cmd, args, { input, env, maxBuffer = 16 * 1024 * 1024 } = {}) => new Promise((resolve) => {
  const child = execFile(cmd, args, { encoding: 'buffer', maxBuffer, timeout: 600000, env }, (e, stdout, stderr) => resolve({ ok: !e, stdout, stderr: String(stderr ?? ''), error: e }));
  if (input !== undefined) child.stdin.end(input);
});
export const MAX_BUNDLE = 512 * 1024 * 1024;
const GITHUB_URL = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;

// composer.lock without the dist of each deploy-key package: Composer tries
// the zip from GitHub's API first, which the key cannot open, and does not fall
// back to the git source then. null when nothing changes.
export function lockWithoutDists(text, repos) {
  let lock;
  try { lock = JSON.parse(text); } catch { return null; }
  const want = new Set(repos.map((r) => r.toLowerCase()));
  let changed = false;
  for (const key of ['packages', 'packages-dev']) {
    for (const p of Array.isArray(lock?.[key]) ? lock[key] : []) {
      const m = String(p?.source?.url ?? '').match(GITHUB_URL);
      if (m && want.has(m[1].toLowerCase()) && p.dist !== undefined) { delete p.dist; changed = true; }
    }
  }
  return changed ? `${JSON.stringify(lock, null, 4)}\n` : null;
}

// The deploy-key repositories (the list's spelling, which the sudo rule names)
// that composer.lock installs from GitHub, each with the owner/name spellings
// its source URLs use, and those URLs as written: git's insteadOf matches a
// URL's start exactly.
export function lockKeyedRepos(text, repos) {
  let lock;
  try { lock = JSON.parse(text); } catch { return []; }
  const listed = new Map(repos.map((r) => [r.toLowerCase(), r]));
  const out = new Map();
  for (const key of ['packages', 'packages-dev']) {
    for (const p of Array.isArray(lock?.[key]) ? lock[key] : []) {
      const m = String(p?.source?.url ?? '').match(GITHUB_URL);
      const r = m && REPO.test(m[1]) && listed.get(m[1].toLowerCase());
      if (r) {
        const k = out.get(r) ?? { names: new Set(), urls: new Set() };
        k.names.add(m[1]); k.urls.add(String(p.source.url));
        out.set(r, k);
      }
    }
  }
  return [...out].map(([repo, k]) => ({ repo, names: [...k.names], urls: [...k.urls] }));
}

const MIRROR_TMP = 'miu-ci-mirror-';
// Copies a run left when Miu stopped mid-run (its finally never ran): older
// than the longest run, they belong to no run. The dashboard calls this at start.
export function sweepMirrorCopies(olderThanMs = (MAX_MINUTES + 30) * 60 * 1000, dir = os.tmpdir()) {
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.startsWith(MIRROR_TMP))) {
    try { if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > olderThanMs) { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); n++; } } catch { /* gone already */ }
  }
  return n;
}

// A commit on top of ref with each deploy-key repository's bare copy at
// .miu-ci/mirrors/<owner>/<name>.git and the lock change above, for the tar.
// bin/miu-ci-mirror fetches with the key, as its own account, and hands over
// only a bundle. The new objects go to a throwaway object store beside dir's
// (gitEnv, for git archive too), so dir's clone does not grow with each run;
// done() removes it. { ref, notes, gitEnv, done } or { notRun }.
async function withMirrors(dir, ref, mirrors, env) {
  const user = env.MIU_CI_MIRROR_USER, helper = env.MIU_CI_MIRROR_HELPER;
  if (!user || !helper) return { notRun: `this server reads ${mirrors.join(', ')} with a deploy key, but has no ci-mirror account; run install.sh again` };
  const objects = await run('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  if (!objects.ok) return { notRun: 'could not find the commit to run' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), MIRROR_TMP));
  const done = () => fs.rmSync(tmp, { recursive: true, force: true });
  const gitEnv = { GIT_OBJECT_DIRECTORY: path.join(tmp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: String(objects.stdout).trim() };
  const git = (args, opts = {}) => run('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], { ...opts, env: { ...process.env, ...gitEnv, ...(opts.env ?? {}) } });
  const index = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  const notes = [];
  let handed = false;
  try {
    fs.mkdirSync(path.join(tmp, 'objects'));
    if (!(await git(['read-tree', ref], { env: index })).ok) return { notRun: 'could not read the commit to run' };
    const add = async (file, at) => {
      const blob = await git(['hash-object', '-w', '--', file]);
      if (!blob.ok) throw new Error(`could not store ${at}`);
      if (!(await git(['update-index', '--add', '--cacheinfo', `100644,${String(blob.stdout).trim()},${at}`], { env: index })).ok) throw new Error(`could not add ${at}`);
    };
    for (const repo of mirrors) {
      const got = await run('sudo', ['-n', '-H', '-u', user, helper, repo], { maxBuffer: MAX_BUNDLE, env });
      notes.push(...got.stderr.split('\n').filter((l) => l.startsWith('ci-mirror: note: ')).map((l) => `Note: ${l.slice(17)}`));
      if (!got.ok) return { notRun: lastLine(got.stderr) || `could not get ${repo} with the server's deploy key` };
      const bundle = path.join(tmp, 'r.bundle'), bare = path.join(tmp, 'r.git');
      fs.rmSync(bare, { recursive: true, force: true });
      fs.writeFileSync(bundle, got.stdout);
      const ok = (await run('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--bare', bundle, bare])).ok
        && (await run('git', ['-C', bare, '-c', 'core.hooksPath=/dev/null', 'remote', 'remove', 'origin'])).ok
        && (await run('git', ['-C', bare, 'repack', '-a', '-d', '-q'])).ok
        && (await run('git', ['-C', bare, 'pack-refs', '--all'])).ok;
      if (!ok) return { notRun: `the server's copy of ${repo} is not a git bundle` };
      const at = `.miu-ci/mirrors/${repo.toLowerCase()}.git`;
      fs.writeFileSync(path.join(bare, 'refs', '.miu'), 'refs live in packed-refs\n');
      fs.mkdirSync(path.join(bare, 'objects', 'info'), { recursive: true });
      fs.writeFileSync(path.join(bare, 'objects', 'info', '.miu'), '');
      const files = ['HEAD', 'config', 'packed-refs', 'refs/.miu', 'objects/info/.miu', ...fs.readdirSync(path.join(bare, 'objects', 'pack')).filter((f) => /^pack-[0-9a-f]+\.(pack|idx)$/.test(f)).map((f) => `objects/pack/${f}`)];
      for (const f of files) if (fs.existsSync(path.join(bare, f))) await add(path.join(bare, f), `${at}/${f}`);
    }
    const lock = await git(['show', `${ref}:composer.lock`]);
    const changed = lock.ok ? lockWithoutDists(String(lock.stdout), mirrors) : null;
    if (changed) { fs.writeFileSync(path.join(tmp, 'composer.lock'), changed); await add(path.join(tmp, 'composer.lock'), 'composer.lock'); }
    const tree = await git(['write-tree'], { env: index });
    const who = { GIT_AUTHOR_NAME: 'Miu', GIT_AUTHOR_EMAIL: 'miu@localhost', GIT_COMMITTER_NAME: 'Miu', GIT_COMMITTER_EMAIL: 'miu@localhost' };
    const sha = tree.ok && await git(['commit-tree', String(tree.stdout).trim(), '-p', ref, '-m', `Miu CI: ${mirrors.join(', ')} from the server's deploy key`], { env: who });
    if (!sha?.ok) return { notRun: 'could not make the commit with the deploy-key copies' };
    // The bundle and the unpacked copy are in the new pack already.
    for (const f of ['r.bundle', 'r.git', 'composer.lock']) fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
    handed = true;
    return { ref: String(sha.stdout).trim(), notes, gitEnv, done };
  } catch (e) {
    return { notRun: String(e.message) };
  } finally {
    if (!handed) done();
  }
}

// The first line may name the pull request's repository (` repo=owner/name`,
// whose line in the worker's /etc/miu/ci-secret-names caps allow=), the
// deploy-key repositories (` mirrors=owner/name,...`) and the server's CI
// secrets the run may name (` allow=NAME,...`).
const headerOf = (secrets, mirrors = [], allow = [], repo = '') => `miu-ci-secrets ${secrets.length}${REPO.test(repo) ? ` repo=${repo}` : ''}${mirrors.length ? ` mirrors=${mirrors.join(',')}` : ''}${allow.length ? ` allow=${allow.join(',')}` : ''}\n${secrets.map(([n, v]) => `${n}=${v}\n`).join('')}`;


// ref: the commit to send, HEAD of the checkout at dir by default; a full sha
// sends that commit from a bare clone. onStart gets the process id, so that a
// restarted dashboard can stop a run it no longer waits for. repo: the pull
// request's own repository; trustedRef: the base branch's tip in the same
// clone. mint and revoke stand in for the GitHub App in tests. spool: a path
// prefix; the worker then writes to <spool>.out and <spool>.err, not to pipes,
// so it outlives this process and a restarted dashboard can wait for it
// (adoptSandboxCi).
export async function runSandboxCi(check, dir, env = process.env, opts = {}) {
  const r = await runOnWorker(check, dir, env, opts);
  // An answer from Miu itself, before the worker ran (the worker's always
  // has a class, resultOf): no job had a CI secret, so its words are shown.
  return r.notRun && r.secrets === undefined && r !== TOO_LONG ? { ...r, secrets: 'none' } : r;
}
async function runOnWorker(check, dir, env, { limitMs, stopWaitMs = STOP_WAIT_MS, ref = 'HEAD', onStart, repo = '', trustedRef = null, secretsFrom = trustedRef, mint = defaultMint, revoke = defaultRevoke, spool = null } = {}) {
  const problem = sandboxCiProblem(check);
  if (problem) return { notRun: problem };
  if (!REF.test(ref)) return { notRun: 'not a commit to run' };
  const user = env.MIU_SANDBOX_USER;
  const worker = ownWorker(env.MIU_SANDBOX_WORKER);
  if (!user || !worker) return { notRun: 'Sandbox CI is not set up on this server; run install.sh with --sandbox-user' };
  if (trustedRef !== null && !REF.test(trustedRef)) return { notRun: 'not a commit to read the base branch from' };
  if (secretsFrom !== null && !REF.test(secretsFrom)) return { notRun: 'not a commit to read the base branch\'s secrets from' };
  const lockDir = lockDirOf(env);
  // Runs from before this Miu started may still go (an older release's, a
  // dashboard's that restarted): none starts until they ended (drainCi).
  const enabledAt = ciTextEnabledAt(lockDir);
  if (enabledAt === null) return { notRun: NOT_RUN.draining };
  const startedAt = Date.now();
  // A token is marked live before it exists, until GitHub's own expiry once
  // it says it, then until its hold after the confirmed revocation.
  let live = null;
  const mintMarked = async (...a) => {
    live = writeMark(lockDir, null, startedAt + TOKEN_LIFE_MS + MINT_SLACK_MS);
    // No token handed out (ghapp revokes one it made and did not hand out): no mark.
    const got = await deadline(mint(...a), MINT_DEADLINE_MS, 'the GitHub App did not answer in time').catch((e) => { fs.rmSync(live, { force: true }); live = null; throw e; });
    if (!got?.token) { fs.rmSync(live, { force: true }); live = null; }
    else if (Number.isFinite(got.expiresAt)) writeMark(lockDir, live, got.expiresAt + CLOCK_SLACK_MS);
    return got;
  };
  // The deploy-key copies are made before any token (accessFor calls this
  // first), and their throwaway object store goes when the run ends.
  let copies = null;
  const access = await accessFor(check.sandbox_ci, dir, ref, repo, trustedRef, mintMarked, deployKeyRepos(env.MIU_CI_MIRRORS_CONF ?? MIRRORS_FILE), async (mirrors) => (copies = await withMirrors(dir, ref, mirrors, env)), secretsFrom);
  if (access.notRun) { copies?.done?.(); return { notRun: access.notRun }; }
  const notes = copies?.notes ?? [];
  // How long after its revocation a link the token could ask for may work.
  const ownRead = (access.reads ?? []).some((r) => r.toLowerCase() === String(repo).toLowerCase());
  const holdMs = access.token && (access.lfs === true || (ownRead && await ownLfs(dir, [ref, trustedRef]))) ? LFS_HOLD_MS : TEXT_DELAY_MS;
  let got, revokedAt = null;
  try {
    got = await sendToWorker(check, dir, { ...env, ...(copies?.gitEnv ?? {}) }, { limitMs, stopWaitMs, ref: copies?.ref ?? ref, onStart, user, worker, secrets: access.secrets, mirrors: access.mirrors ?? [], allow: access.allow ?? [], spool, repo });
  } finally {
    copies?.done?.();
    // The worker revokes it too, and confirms it, before it lets go of the CI
    // lock (bin/miu-sandbox-ci). Here, three tries, before the result is read:
    // its text is shown only once GitHub confirmed (revokeConfirmed; a 401
    // after the worker's own revocation counts), holdMs later. The live mark
    // then lasts until the hold ends, so a run that starts before then waits
    // for it too. A failure is logged, without the token; the mark stays until
    // GitHub's expiry.
    if (access.token) {
      for (let i = 0; i < 3 && revokedAt === null; i++) if (await revoke(access.token).then((ok) => ok === true, () => false)) revokedAt = Date.now();
      if (revokedAt === null) console.error(`ci: could not confirm the run's GitHub token revoked for ${check.label ?? check.sandbox_ci.job}; its text is withheld, and so is that of every CI run starting before it expires`);
      else if (live) writeMark(lockDir, live, revokedAt + holdMs, revokedAt);
    }
  }
  if (!got.io) return got;
  const r = resultOf(got.io, access.token, { sent: (access.secrets?.length ?? 0) > 0, revokedAt, holdMs, liveTokenUntil: liveTokenUntil(lockDir, startedAt, live), enabled: ciTextEnabledAt(lockDir) === enabledAt });
  if (!notes.length || r.notRun) return r;
  const head = `${notes.join('\n')}\n\n`;
  return { ...r, out: head + (r.out ?? ''), ...(r.log !== undefined ? { log: head + r.log } : {}) };
}

const deadline = (p, ms, why) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(why)), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };

// ---- one token at a time
//
// act keeps state between runs on this server: its tool cache volume
// (act-toolcache), and its cache server unless the worker turns it off
// (bin/miu-sandbox-ci, --no-cache-server). A job could leave its token, or a
// signed link it asked for, there for a later job to show. So the worker
// holds the CI lock (/usr/local/lib/miu/ci.lock, root's, made by
// miu-release) for its whole life: shared for a run with no token, whole for
// one with a token, until it has revoked the token and GitHub confirmed it.
// The lock is the worker's own descriptor, so a dashboard that restarts
// changes nothing. A run waits for it at most CI_LOCK_WAIT_MS, then is not
// run ("try again later").
//
// Live marks, on durable disk ($MIU_RUNS/.ci-token/live-*.json, never
// tmpfs): { written, until } for each token, written before it is made, its
// until GitHub's expiry (expires_at) plus CLOCK_SLACK_MS once GitHub says
// it, and its revocation plus its hold once confirmed. Any run that started
// before a mark's until shows its text from that time only, whichever
// process ran it (the dashboard, a QA run's fast checks), after a restart
// too. A mark is never taken as ended when its until is more than
// MARK_SPAN_MS past the time it was written, or when the clock reads
// earlier than that time; a folder or mark that cannot be read counts as a
// token live for ever.
export const TOKEN_LIFE_MS = 60 * 60 * 1000;
export const CI_LOCK_WAIT_MS = 20 * 60 * 1000;
const MINT_SLACK_MS = 2 * 60 * 1000;
const CLOCK_SLACK_MS = 2 * 60 * 1000;
const MARK_SPAN_MS = 2 * 60 * 60 * 1000;
const MINT_DEADLINE_MS = 3 * 60 * 1000;
const NEVER = Number.MAX_SAFE_INTEGER;
export const lockDirOf = (env) => env.MIU_CI_LOCK_DIR || path.join(env.MIU_RUNS || fileURLToPath(new URL('../runs', import.meta.url)), '.ci-token');
// Writes a mark (a new one when file is null), whole or not at all.
function writeMark(dir, file, until, written = Date.now()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = file ?? path.join(dir, `live-${crypto.randomBytes(8).toString('hex')}.json`);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ written: Math.floor(written), until: Math.ceil(until) }), { mode: 0o600 });
  fs.renameSync(tmp, f);
  return f;
}
// The latest end of another run's live mark that a run started at `since`
// could have met, or null. Marks a day past their end are removed.
export function liveTokenUntil(dir, since, own = null, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return NEVER; }
  let latest = null;
  for (const n of names) {
    if (!/^live-[0-9a-f]+\.json$/.test(n) || path.join(dir, n) === own) continue;
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { m = null; }
    const sane = Number.isFinite(m?.written) && Number.isFinite(m?.until) && m.until - m.written <= MARK_SPAN_MS && now >= m.written;
    // Held for good, and the rest still pruned; the file is named for whoever removes it by hand.
    if (!sane) console.error(`ci: the CI live mark ${path.join(dir, n)} cannot be read or is not sane; CI text stays held until it is removed`);
    const until = sane ? m.until : NEVER;
    if (until > since) latest = Math.max(latest ?? 0, until);
    else if (until < now - 24 * 3600 * 1000) fs.rmSync(path.join(dir, n), { force: true });
  }
  return latest;
}

// ---- Git LFS: a longer hold
//
// The repositories the run's token reads the code of (accessFor's reads):
// each one's root .gitattributes on GitHub's default branch, through the
// token (defaultMint, lfsCheck), and for the pull request's own one also
// every .gitattributes in this clone at the commit run and at the base
// (ownLfs). filter=lfs anywhere, or an answer Miu cannot read: LFS_HOLD_MS.
// Else TEXT_DELAY_MS.
const LFS = /\bfilter\s*=\s*lfs\b/;
async function ownLfs(dir, refs) {
  for (const ref of refs.filter((x) => x && REF.test(x))) {
    const names = await new Promise((resolve) => execFile('git', ['-C', dir, 'ls-tree', '-r', '--name-only', ref], { maxBuffer: 64 * 1024 * 1024, timeout: 60000 }, (e, out) => resolve(e ? null : out.split('\n'))));
    if (names === null) return true;
    for (const f of names.filter((n) => n === '.gitattributes' || n.endsWith('/.gitattributes'))) {
      const text = await gitShow(dir, ref, f);
      if (text === null || LFS.test(text)) return true;
    }
  }
  return false;
}
// true, false, or true for anything but a clear answer.
async function lfsCheck(repo, token) {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/contents/.gitattributes`, { headers: { Accept: 'application/vnd.github.raw', 'User-Agent': 'miu', Authorization: `token ${token}` }, signal: AbortSignal.timeout(30000) });
    if (res.status === 404) return false;
    if (!res.ok) return true;
    return LFS.test(await res.text());
  } catch { return true; }
}

// ---- after a restart or a deploy: drain first
//
// Workers and QA runs a previous dashboard started (an older release's
// among them) hold no CI lock of this release and may not hold back a
// token. So the dashboard, when it starts, waits for every one that was
// already going (sandbox-ci, miu-sandbox-ci, qa-run on this server, by
// /proc) to end, then writes text-enabled.json: { revision, at }. Until a
// stamp of this release is there no CI run starts (NOT_RUN.draining, tried
// again later), and a run taken up from before it, or one that overlapped
// another stamp, is "unknown": withheld.
const ENABLED = 'text-enabled.json';
export function ciTextEnabledAt(dir, revision = REVISION) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, ENABLED), 'utf8'));
    return s?.revision === revision && Number.isFinite(s.at) ? s.at : null;
  } catch { return null; }
}
export function enableCiText(dir, revision = REVISION, at = Date.now()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, ENABLED);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ revision, at }), { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
}
// The CI processes going now, other than this one: [pid, start time] by /proc.
export function ciProcesses(proc = '/proc') {
  let pids;
  try { pids = fs.readdirSync(proc).filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid); } catch { return []; }
  const out = [];
  for (const p of pids) {
    try {
      const argv = fs.readFileSync(path.join(proc, p, 'cmdline'), 'utf8').split('\0');
      if (!argv.some((a) => ['sandbox-ci', 'miu-sandbox-ci', 'qa-run'].includes(path.basename(a)))) continue;
      out.push([Number(p), startOf(proc, p)]);
    } catch { /* gone */ }
  }
  return out;
}
const startOf = (proc, p) => { try { return fs.readFileSync(path.join(proc, String(p), 'stat'), 'utf8').split(') ').pop().split(' ')[19]; } catch { return null; } };
export async function drainCi({ dir, revision = REVISION, proc = '/proc', pollMs = 5000, log = () => {} }) {
  const before = ciProcesses(proc);
  if (before.length) log(`ci: waiting for ${before.length} CI process(es) from before this start to end; until then no CI run starts and their text is withheld`);
  for (;;) {
    const going = before.filter(([p, t]) => startOf(proc, p) !== null && startOf(proc, p) === t);
    if (!going.length) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  enableCiText(dir, revision);
  log('ci: CI runs start again');
}

// This release's own copy of the worker, when bin/miu-release installed one
// (<lib>/versions/<commit>/sandbox-ci beside <lib>/sandbox-ci): a run keeps
// the worker of the release it started from, as it keeps its code. The sudo
// rule names both paths (install.sh).
const REVISION = (() => { try { return fs.readFileSync(new URL('../REVISION', import.meta.url), 'utf8').trim(); } catch { return ''; } })();
export function ownWorker(worker, revision = REVISION) {
  if (!worker || !/^[0-9a-f]{40}$/.test(revision)) return worker;
  const versions = path.join(path.dirname(worker), 'versions');
  const own = path.join(versions, revision, path.basename(worker));
  // .per-release: the sudo rule allows these copies (bin/miu-release worker).
  return fs.existsSync(path.join(versions, '.per-release')) && fs.existsSync(own) ? own : worker;
}

// How long a job may take before it is stopped.
// The worker may first wait up to CI_LOCK_WAIT_MS for the CI lock (bin/miu-sandbox-ci).
export const limitOf = (check) => secondsOf(check.sandbox_ci) * 1000 + GRACE_MS + CI_LOCK_WAIT_MS;
// Miu stopped the worker at the job's limit: failed and timed out, and
// nothing of the job's output is read.
const TOO_LONG = Object.freeze({ status: 1, timedOut: true, out: `${TIMED_OUT}\n` });

// A spooled worker's output, then the files go. It comes back as written:
// resultOf masks each field (maskField), after its check on the original.
// Another process's token is not known there, so any installation token and
// its base64 forms come out.
const ANY_TOKEN = /ghs_[A-Za-z0-9]{20,}|eC1hY2Nlc3MtdG9rZW46[A-Za-z0-9+/=]{20,}|Z2hzX[A-Za-z0-9+/=]{20,}/g;
function readSpool(spool) {
  const io = {};
  for (const [k, ext] of [['stdout', 'out'], ['stderr', 'err']]) {
    try { io[k] = fs.readFileSync(`${spool}.${ext}`, 'utf8'); } catch { io[k] = ''; }
    fs.rmSync(`${spool}.${ext}`, { force: true });
  }
  return io;
}
// A result to take up: a report, or the worker's own timeout (resultOf).
const spooledReport = (spool) => { try { const t = fs.readFileSync(`${spool}.out`, 'utf8'); return !!reportIn(t) || t.split('\n').includes('miu-ci-timed-out'); } catch { return false; } };

// A job a stopped dashboard started with a spool (runSandboxCi), taken up by
// the next one: wait for its process group to end, still within its time
// limit, then read its result. live: the worker still runs as pid (checked by
// the caller, by its command line). Without a live worker or a finished
// report there is nothing to wait for: null, and the job runs again.
export function adoptSandboxCi(check, { pid, live, spool, startedAt, sent = true, lockDir = lockDirOf(process.env), limitMs, stopWaitMs = STOP_WAIT_MS, isLive = live ? () => { try { process.kill(pid, 0); return true; } catch { return false; } } : () => false, pollMs = 2000, now = Date.now }) {
  if (!spool || !fs.existsSync(`${spool}.out`)) return null;
  if (!live && !spooledReport(spool)) { readSpool(spool); return null; }
  const deadline = (startedAt ?? now()) + (limitMs ?? limitOf(check));
  return new Promise((resolve) => {
    let stopping = null;
    const look = () => {
      // A run taken up after a restart began before this dashboard's drain
      // (drainCi) and holds back no token here: "unknown" unless it started
      // after this release's stamp.
      if (!isLive()) { const io = readSpool(spool); const at = ciTextEnabledAt(lockDir); return resolve(stopping ? TOO_LONG : resultOf(io, null, { sent: sent !== false, liveTokenUntil: liveTokenUntil(lockDir, startedAt ?? 0), enabled: at !== null && Number.isFinite(startedAt) && startedAt >= at })); }
      if (!stopping && now() > deadline) {
        stopping = now();
        try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ }
      }
      if (stopping && now() - stopping > stopWaitMs) { readSpool(spool); return resolve(TOO_LONG); }
      setTimeout(look, pollMs).unref?.();
    };
    look();
  });
}

// Resolves with { io } (the worker's stdout and stderr, for resultOf) when it
// ended by itself, or a result of its own (TOO_LONG, could not start).
function sendToWorker(check, dir, env, { limitMs, stopWaitMs, ref, onStart, user, worker, secrets, mirrors, allow, spool, repo }) {
  const limit = limitMs ?? limitOf(check);
  return new Promise((resolve) => {
    let out = 'pipe', err = 'pipe';
    if (spool) {
      try { out = fs.openSync(`${spool}.out`, 'w', 0o600); err = fs.openSync(`${spool}.err`, 'w', 0o600); } catch (e) { resolve({ notRun: `could not start Sandbox CI: ${e.message}` }); return; }
    }
    // Its own process group, so that stopping it also stops what it started.
    const child = spawn('bash', ['-c', SEND_COMMIT, 'miu-sandbox-ci', dir, ref, user, worker, ...workerArgs(check.sandbox_ci)], { env, detached: true, stdio: ['pipe', out, err] });
    if (spool) { fs.closeSync(out); fs.closeSync(err); }
    child.stdin.on('error', () => {});
    child.stdin.end(headerOf(secrets, mirrors, allow, repo));
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let giveUp;
    const finish = (result) => { clearTimeout(timer); clearTimeout(giveUp); resolve(result); };
    if (child.pid) onStart?.(child.pid, { sent: (secrets?.length ?? 0) > 0 });
    // As text, so a character split across two chunks is whole.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      giveUp = setTimeout(() => { child.unref(); child.stdout?.destroy(); child.stderr?.destroy(); if (spool) readSpool(spool); finish(TOO_LONG); }, stopWaitMs);
    }, limit);
    child.on('close', () => {
      const io = spool ? readSpool(spool) : { stdout, stderr };
      finish(timedOut ? TOO_LONG : { io });
    });
    child.on('error', (e) => { if (spool) readSpool(spool); finish({ notRun: `could not start Sandbox CI: ${e.message}` }); });
  });
}
