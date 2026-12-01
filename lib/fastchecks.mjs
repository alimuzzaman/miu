// A QA run's fast checks (bin/qa-run): the repo's own suites on the PR head,
// each written to context/fast-checks.md as it finishes, with a failure run
// again on dev so the agent can tell a new failure from one dev already has.
// What a check runs and where comes from the caller; the run log and the file
// are written here, and a Sandbox CI job whose text is withheld gives them
// fixed words only (lib/sandboxci.mjs).
import { fastCheckOutput, notRunReason, outcomeLines, resultTextFrom } from './sandboxci.mjs';

// checks: the profile's fast_checks. write(name, text): a context file. log(line): the run log.
export function createFastChecks({ checks = [], write, log, now = Date.now, later = (fn, ms) => setTimeout(fn, ms).unref?.() }) {
  const lines = new Map(checks.map((c) => [c.label, `- ${c.label}: waiting`]));
  let finished = false;
  const flush = (done) => { finished = done; write('fast-checks.md', ['# Fast checks on the PR head', '', done ? '' : '_Still running; read this file again later._', '', ...lines.values()].join('\n')); };
  const secs = (t0) => `${Math.round((now() - t0) / 1000)}s`;
  // Why a check did not run, as the run log and the file may say it.
  const why = (c, r) => (c.sandbox_ci ? notRunReason(r, now()) : r.notRun);
  // A Sandbox CI check whose text is held until a time (a token run's hold
  // after its revocation, lib/sandboxci.mjs textFrom): written with fixed
  // words now, and written again with its text once that time comes, while
  // this QA run still goes (refresh).
  const held = new Map();
  const put = (label, render, results) => {
    lines.set(label, render());
    // Within two hours, as the comment's (lib/cicomment.mjs releaseOf); later is never here.
    const due = results.map(resultTextFrom).filter((t) => t !== null && t > now() && t - now() <= 2 * 3600 * 1000);
    if (!due.length) { held.delete(label); return; }
    const at = Math.max(...due);
    held.set(label, { render, at });
    later(() => refresh(), at - now() + 1000);
  };
  function refresh() {
    let changed = false;
    for (const [label, h] of held) if (now() >= h.at) { lines.set(label, h.render()); held.delete(label); changed = true; }
    if (changed) flush(finished);
  }

  // prDir: the PR's check folder, or null. devDir: null when there is no dev
  // side, else a function that makes the dev check folder (it may throw).
  // skip(c): why a check is not run here, or null. run(c, dir): its result.
  async function runAll({ prDir, devDir = null, skip = () => null, run }) {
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
        put(c.label, () => [`- ${c.label}: not run (${why(c, r)})`, ...jobs].join('\n'), c.sandbox_ci ? [r] : []);
        log(`check ${c.label}: not run, ${why(c, r)}`); flush(false); continue;
      }
      const line = `- ${c.label}: ${r.status === 0 ? 'passed' : `FAILED (exit ${r.status})`}`;
      let d = null;
      log(`check ${c.label}: ${r.status === 0 ? 'passed' : 'failed'} in ${secs(t0)}`);
      if (r.status !== 0 && devDir) {
        log(`check ${c.label}: running on dev to compare`);
        // The PR's check folder is its own, so it stays as the check left it.
        try { d = await run(c, devDir()); } catch (e) { d = { notRun: `the dev checkout failed: ${String(e.message).split('\n')[0].slice(0, 200)}`, secrets: 'none' }; }
        log(`check ${c.label}: ${d.notRun ? 'no comparison with dev' : d.status === 0 ? 'passes on dev' : 'also fails on dev'}`);
      }
      const head = line;
      put(c.label, () => [d?.notRun ? `${head}, could not be compared with dev (${why(c, d)})` : d ? `${head}${d.status === 0 ? ', passes on dev, so this PR introduced it' : ', also fails on dev, so it is not from this PR'}` : head, '', fastCheckOutput(r, now()), ''].join('\n'), c.sandbox_ci ? [r, ...(d ? [d] : [])] : []);
      flush(false);
    }
  }
  return { lines, flush, runAll, refresh };
}
