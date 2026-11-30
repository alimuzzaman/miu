// A QA run's fast checks (bin/qa-run): the repo's own suites on the PR head,
// each written to context/fast-checks.md as it finishes, with a failure run
// again on dev so the agent can tell a new failure from one dev already has.
// What a check runs and where comes from the caller; the run log and the file
// are written here, and a Sandbox CI job whose text is withheld gives them
// fixed words only (lib/sandboxci.mjs).
import { fastCheckOutput, notRunReason, outcomeLines } from './sandboxci.mjs';

// checks: the profile's fast_checks. write(name, text): a context file. log(line): the run log.
export function createFastChecks({ checks = [], write, log, now = Date.now }) {
  const lines = new Map(checks.map((c) => [c.label, `- ${c.label}: waiting`]));
  const flush = (done) => write('fast-checks.md', ['# Fast checks on the PR head', '', done ? '' : '_Still running; read this file again later._', '', ...lines.values()].join('\n'));
  const secs = (t0) => `${Math.round((now() - t0) / 1000)}s`;
  // Why a check did not run, as the run log and the file may say it.
  const why = (c, r) => (c.sandbox_ci ? notRunReason(r) : r.notRun);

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
        const w = why(c, r);
        // A withheld Sandbox CI run's jobs, by their fixed outcomes, beside the reason.
        const jobs = c.sandbox_ci ? outcomeLines(r.outcomes).map((l) => `  - ${l}`) : [];
        lines.set(c.label, [`- ${c.label}: not run (${w})`, ...jobs].join('\n'));
        log(`check ${c.label}: not run, ${w}`); flush(false); continue;
      }
      let line = `- ${c.label}: ${r.status === 0 ? 'passed' : `FAILED (exit ${r.status})`}`;
      log(`check ${c.label}: ${r.status === 0 ? 'passed' : 'failed'} in ${secs(t0)}`);
      if (r.status !== 0 && devDir) {
        log(`check ${c.label}: running on dev to compare`);
        // The PR's check folder is its own, so it stays as the check left it.
        let d;
        try { d = await run(c, devDir()); } catch (e) { d = { notRun: `the dev checkout failed: ${String(e.message).split('\n')[0].slice(0, 200)}`, secrets: 'none' }; }
        line += d.notRun ? `, could not be compared with dev (${why(c, d)})` : d.status === 0 ? ', passes on dev, so this PR introduced it' : ', also fails on dev, so it is not from this PR';
        log(`check ${c.label}: ${d.notRun ? 'no comparison with dev' : d.status === 0 ? 'passes on dev' : 'also fails on dev'}`);
      }
      lines.set(c.label, [line, '', fastCheckOutput(r), ''].join('\n'));
      flush(false);
    }
  }
  return { lines, flush, runAll };
}
