// A QA run's fast checks (bin/qa-run): the repo's own suites on the PR head,
// each written to context/fast-checks.md as it finishes, with a failure run
// again on dev so the agent can tell a new failure from one dev already has.
// What a check runs and where comes from the caller; the run log and the file
// are written here, and a Sandbox CI job whose text is withheld gives them
// fixed words only (lib/sandboxci.mjs).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { STARTED } from './checkbox.mjs';
import { fastCheckOutput, notRunReason, outcomeLines, resultTextFrom } from './sandboxci.mjs';

const DEFAULT_TIMEOUT_SECONDS = 1200;
export function validFastCheckTimeout(seconds) {
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600;
}

// The process groups of commands going on here. A command can leave some of its
// own behind, so its group counts until it is empty, not until its output ends.
const groups = new Map(); // pid -> what sends its group a signal
let ending = false;
const inGroup = (pid) => { try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const commandsLeft = () => [...groups.keys()].some(inGroup);
// Ends them all and starts no more. Tries for 15 seconds; commandsLeft says whether it worked.
export async function endFastCommands() {
  ending = true;
  for (const from = Date.now(); commandsLeft() && Date.now() - from < 15000; await new Promise((r) => setTimeout(r, 200))) {
    for (const signal of groups.values()) signal(Date.now() - from < 5000 ? 'SIGTERM' : 'SIGKILL');
  }
}

// started(pid): told of the command's own process group; returns what to call
// once that is empty. What is left of it at the command's deadline is killed.
// box: { command, ...options } when the check runs as the checks' account
// (lib/checkbox.mjs). This account cannot signal that one's processes: closing
// the launcher's stdin ends them all, and so does this process's own end.
export function runFastCommand(check, dir, env, started = () => () => {}, box = null) {
  const { timeout_seconds: seconds = DEFAULT_TIMEOUT_SECONDS } = check;
  if (!validFastCheckTimeout(seconds)) {
    return Promise.resolve({ notRun: 'timeout_seconds must be an integer from 1 to 3600' });
  }
  if (ending) return Promise.resolve({ notRun: 'the run is ending' });
  return new Promise((resolve) => {
    // Composer can leave PHPUnit and its children running after Composer exits.
    let bin = 'bash', args = ['-c', check.cmd];
    // The launcher's own limit is only for when this one fails.
    if (box) try { [bin, args] = box.command(check.cmd, { ...box, seconds: seconds + 30 }); } catch (e) { resolve({ notRun: e.message }); return; }
    const child = spawn(bin, args, box ? { detached: true } : { cwd: dir, env, detached: true });
    child.stdin?.on('error', () => {});
    const ended = child.pid ? started(child.pid) : () => {}, deadline = Date.now() + seconds * 1000;
    const group = (signal) => { if (box) child.stdin.destroy(); else try { process.kill(-child.pid, signal); } catch { /* gone */ } };
    if (child.pid) groups.set(child.pid, group);
    // max_out: as much output as the caller reads; more is dropped, and said (cut).
    const { max_out: most = Infinity } = check, take = (data) => { if (out.length < most) out += data; else cut = true; };
    let out = '', cut = false, done = false, timedOut = false, hard = null;
    const finish = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(hard);
      if (timedOut) group('SIGKILL');
      const emptied = () => {
        if (child.pid && inGroup(child.pid)) { if (Date.now() >= deadline) group('SIGKILL'); return false; }
        groups.delete(child.pid);
        ended();
        return true;
      };
      if (!emptied()) { const poll = setInterval(() => { if (emptied()) clearInterval(poll); }, 500).unref(); }
      // sudo or the launcher, not the check: no result, never a failed one.
      const last = out.trim().split('\n').at(-1);
      const not = box && (!out.includes(STARTED) || (status === 125 && last.startsWith('miu-check-exec: '))) ? last || `exit ${status}` : null;
      if (box) out = out.replace(STARTED, '');
      resolve(ending ? { notRun: 'the run is ending' } : not !== null ? { notRun: `the checks' account could not run it: ${not.slice(0, 200)}` } : { status: timedOut ? 124 : status, out, ...(cut ? { cut } : {}), ...(timedOut ? { timeoutSeconds: seconds } : {}) });
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => {
      timedOut = true;
      group('SIGTERM');
      hard = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(124);
      }, 10000);
    }, seconds * 1000);
    child.on('close', finish);
    child.on('error', (error) => { out += String(error); finish(-1); });
  });
}

// checks: the profile's fast_checks. write(name, text): a context file. log(line): the run log.
// hold(text, at): keeps the file's text with a held check's text in, for the
// dashboard to write once `at` comes (holdFastChecks); hold(null) when none is held.
export function createFastChecks({ checks = [], write, log, now = Date.now, hold = () => {} }) {
  const lines = new Map(checks.map((c) => [c.label, `- ${c.label}: waiting`]));
  // A Sandbox CI check whose text is held until a time (a token run's hold
  // after its revocation, lib/sandboxci.mjs textFrom): fixed words in the
  // file now; the text as it will read then goes to hold(), so it is written
  // after this QA run ended too.
  const held = new Map();
  const fileText = (done, t = null) => ['# Fast checks on the PR head', '', done ? '' : '_Still running; read this file again later._', '', ...[...lines].map(([label, line]) => (t !== null && held.has(label) ? held.get(label).render(t) : line))].join('\n');
  const flush = (done) => {
    write('fast-checks.md', fileText(done));
    const at = held.size ? Math.max(...[...held.values()].map((h) => h.at)) : null;
    hold(at === null ? null : fileText(done, at), at);
  };
  const secs = (t0) => `${Math.round((now() - t0) / 1000)}s`;
  // Why a check did not run, as the run log and the file may say it at t.
  const why = (c, r, t = now()) => (c.sandbox_ci ? notRunReason(r, t) : r.notRun);
  const put = (label, render, results) => {
    lines.set(label, render(now()));
    // Within two hours, as the comment's (lib/cicomment.mjs releaseOf); later is never here.
    const due = results.map(resultTextFrom).filter((t) => t !== null && t > now() && t - now() <= 2 * 3600 * 1000);
    if (due.length) held.set(label, { render, at: Math.max(...due) });
    else held.delete(label);
  };

  // prDir: the PR's check folder, or null. devDir: null when there is no dev
  // side, else a function that makes the dev check folder (it may throw).
  // again(c): runs the files of the new failures again (lib/suites.mjs);
  // { gone, left }: the names that did not come back and how many did, or null.
  // skip(c): why a check is not run here, or null. run(c, dir): its result.
  async function runAll({ prDir, devDir = null, skip = () => null, run, again = async () => null }) {
    for (const c of checks) {
      if (!prDir) { lines.set(c.label, `- ${c.label}: not run (no PR checkout)`); continue; }
      const skipped = skip(c);
      if (skipped) { lines.set(c.label, `- ${c.label}: not run (${skipped})`); continue; }
      log(`check ${c.label}: running`);
      lines.set(c.label, `- ${c.label}: running`); flush(false);
      const t0 = now();
      const r = await run(c, prDir);
      if (r.notRun) {
        // A withheld Sandbox CI run's jobs, by their fixed outcomes, beside the reason.
        const jobs = c.sandbox_ci ? outcomeLines(r.outcomes).map((l) => `  - ${l}`) : [];
        put(c.label, (t) => [`- ${c.label}: not run (${why(c, r, t)})`, ...jobs].join('\n'), c.sandbox_ci ? [r] : []);
        log(`check ${c.label}: not run, ${why(c, r)}`); flush(false); continue;
      }
      if (r.timeoutSeconds) {
        const head = `- ${c.label}: timed out after ${r.timeoutSeconds}s. No result.`;
        put(c.label, (t) => [head, '', fastCheckOutput(r, t), ''].join('\n'), []);
        log(`check ${c.label}: timed out after ${r.timeoutSeconds}s`);
        flush(false);
        continue;
      }
      const line = `- ${c.label}: ${r.status === 0 ? 'passed' : `FAILED (exit ${r.status})`}`;
      let d = null;
      log(`check ${c.label}: ${r.status === 0 ? 'passed' : 'failed'} in ${secs(t0)}`);
      if (r.status !== 0 && devDir) {
        log(`check ${c.label}: running on dev to compare`);
        // The PR's check folder is its own, so it stays as the check left it.
        try { d = await run(c, devDir()); } catch (e) { d = { notRun: `the dev checkout failed: ${String(e.message).split('\n')[0].slice(0, 200)}`, secrets: 'none' }; }
        log(`check ${c.label}: ${d.notRun ? 'no comparison with dev' : d.timeoutSeconds ? `timed out on dev after ${d.timeoutSeconds}s` : d.status === 0 ? 'passes on dev' : 'also fails on dev'}`);
      }
      let once = null;
      if (d && !d.notRun && !d.timeoutSeconds && !c.sandbox_ci) {
        try { once = await again(c); } catch (e) { log(`check ${c.label}: not run again, ${e.message}`); }
        if (once) log(`check ${c.label}: ran the new failures again, ${once.gone.length} passed, ${once.left} did not`);
      }
      const back = once?.gone.length ? once.gone : null;
      const seen = back ? `. Run again twice, ${back.length} of the ${back.length + once.left} failures dev does not have passed both times (named below): not from this PR unless you can show it` : '';
      const named = back ? ['', 'Passed when run again:', ...back.map((name) => `  - ${name}`)] : [];
      const summary = (t) => {
        if (d?.notRun) return `${line}, could not be compared with dev (${why(c, d, t)})`;
        if (d?.timeoutSeconds) return `${line}, dev timed out after ${d.timeoutSeconds}s. No comparison.`;
        if (d?.status === 0) return `${line}, passes on dev${once && !once.left ? '' : ', so this PR introduced it'}${seen}`;
        if (d) return `${line}, also fails on dev, so it is not from this PR${seen}`;
        return line;
      };
      put(c.label, (t) => [summary(t), ...named, '', fastCheckOutput(r, t), ''].join('\n'), c.sandbox_ci ? [r, ...(d ? [d] : [])] : []);
      flush(false);
    }
  }
  return { lines, flush, runAll };
}

// ---- held text, written by the dashboard
//
// One file per QA run in Miu's data folder (lib/sandboxci.mjs lockDirOf, on
// disk, 0700): { file, at, text }, where file is the run's
// context/fast-checks.md. The dashboard's sweep writes text into file once
// at has come, then removes the entry.
const HELD = 'fast-held';
const keyOf = (file) => crypto.createHash('sha256').update(file).digest('hex').slice(0, 24);
export function holdFastChecks(dir, file, text, at) {
  const d = path.join(dir, HELD);
  const f = path.join(d, `${keyOf(file)}.json`);
  if (text === null) { fs.rmSync(f, { force: true }); return; }
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ file, at, text }), { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
}
export function sweepFastChecks(dir, now = Date.now(), log = () => {}) {
  const d = path.join(dir, HELD);
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => /^[0-9a-f]{24}\.json$/.test(n)); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    const f = path.join(d, name);
    let h; try { h = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { h = null; }
    const ok = h && typeof h.file === 'string' && path.isAbsolute(h.file) && h.file.endsWith(`${path.sep}context${path.sep}fast-checks.md`) && typeof h.text === 'string' && Number.isFinite(h.at);
    if (ok && h.at > now) continue;
    // The run's folder may be gone; nothing is written outside a context folder.
    if (ok && fs.existsSync(path.dirname(h.file))) { fs.writeFileSync(h.file, h.text); n++; log(`fast checks: held text written to ${h.file}`); }
    fs.rmSync(f, { force: true });
  }
  return n;
}
