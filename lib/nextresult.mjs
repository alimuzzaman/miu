// The proposed result of a run, by counting: OK, OK with open problems, or NOT
// OK, and a headline with the numbers. A run computes it beside computeVerdict()
// and saves both in nextresult.json (resultsDir); what it publishes is
// computeVerdict()'s unless Miu's own environment says MIU_PUBLISH_RESULT=new.
// bin/qa-replay counts finished runs again with it.
import path from 'node:path';
import vm from 'node:vm';
import { blocks, computeVerdict, summary, OPEN } from './report.mjs';
import { compareSuite } from './suites.mjs';
import { waivable } from './waivers.mjs';

export const RESULTS = { ok: 'OK', open_problems: 'OK with open problems', not_ok: 'NOT OK', no_result: 'NO RESULT', already_fixed: 'ALREADY FIXED ON DEV' };

// The repo's own checks that leave a question about the PR, from
// context/fast-checks.md, each in a few words: one that gave no answer (Miu
// stopped it, the run ended first, or the suite hit a time limit of its own),
// and one that failed. suites (lib/suites.mjs) says which tests failed: when
// every one fails the same way on dev the check is not open, else the new ones
// are named. Where that cannot be told, a failure on dev too does not clear it:
// the exit codes do not show that the same tests fail the same way. from: the
// repo whose checks these are, named in a paired run.
const NAMED = 3;
export function openChecks(text, suites = {}, from = null) {
  return String(text ?? '').split(/\n(?=- \S[^\n]*: )/).flatMap((part) => {
    const [, label, state] = /^- ([^:\n]+): ([^\n]*)/.exec(part) ?? [];
    if (!label) return [];
    const name = from ? `${from} ${label}` : label;
    if (/^(timed out after|running$|waiting$)/.test(state) || (/^FAILED/.test(state) && /exceeded the timeout of \d+ seconds/.test(part))) return [`${name} did not finish`];
    if (!/^FAILED/.test(state)) return [];
    const tests = compareSuite(suites?.[label]);
    if (tests) {
      const { fresh } = tests, more = fresh.length - NAMED;
      return fresh.length ? [`${name}: ${n(fresh.length, 'new failure')} (${fresh.slice(0, NAMED).map((t) => t.name.slice(0, 150)).join(', ')}${more > 0 ? ` and ${more} more` : ''})`] : [];
    }
    const dev = /passes on dev/.test(state) ? 'passes on dev' : /also fails on dev/.test(state) ? 'dev fails too, not shown to be the same failure' : /dev timed out/.test(state) ? 'dev did not finish' : 'not compared with dev';
    return [`${name} failed (${dev})`];
  });
}

// The tests of failed suites that fail the same way on dev.
export const alsoOnDev = (suites) => Object.values(suites ?? {}).reduce((k, s) => k + (compareSuite(s)?.same.length ?? 0), 0);
// Those that failed once and passed when their files ran again: said, not counted.
export const failedOnce = (suites) => Object.values(suites ?? {}).reduce((k, s) => k + (compareSuite(s)?.once.length ?? 0), 0);

// Two things take a finding out of the count, and here each needs proof from
// Miu's own records (today's verdict does not ask for it):
//   - A blocker is unconfirmed when Miu holds fewer captures of it than
//     confirming takes: two, or one for a failed check. The same capture cited
//     twice is one. What the agent calls it changes nothing.
//   - A waiver covers a finding only when what the person waived, saved with the
//     waiver, is that finding, not just one with its four-digit id (markWaived).
// A claim that restates a finding no longer waived counts again too.
const captured = (i) => new Set(i.evidence ?? []).size >= (waivable(i) ? 2 : 1);
export function proven(r) {
  const lead = (i) => (blocks({ ...i, unconfirmed: false, waived: undefined }) ? !captured(i) : i.unconfirmed);
  const issues = r.issues.map((i) => ({ ...i, unconfirmed: lead(i), waived: i.waived?.same ? i.waived : undefined }));
  const waived = new Set(issues.filter((i) => i.waived).map((i) => i.waive_id));
  return { ...r, issues, criteria: r.criteria.map((c) => (c.waived_with && !waived.has(c.waived_with) ? { ...c, waived_with: undefined } : c)) };
}

// given is what validate() returned (one PR's part of a paired run: forMember()).
export function nextResult(given, { checks = [], onDev = 0, once = 0, from = null } = {}) {
  const r = proven(given);
  const today = computeVerdict(r);
  const s = summary(r);
  const blockers = r.issues.filter(blocks);
  // Claims with at least one combo that applies.
  const claims = r.criteria.map((c) => Object.values(c.results).map((v) => v.status).filter((x) => x !== 'skipped')).filter((x) => x.length);
  const settled = (x) => x === 'pass' || x === 'fail';
  const none = claims.filter((x) => !x.some(settled));
  const counts = {
    blockers: blockers.length, majors: s.majors - blockers.filter((i) => i.severity === 'major').length, failed: s.failed, checks, onDev, once, leads: s.leads,
    claims: claims.length, untested: none.length,
    cannot: none.filter((x) => x.every((v) => v === 'untestable')).length,
    partly: claims.filter((x) => x.some(settled) && x.some((v) => OPEN.includes(v) || v === 'untestable')).length,
  };
  // Today's rules already decide the rest: a new blocker is NOT OK, and a run that proved nothing has no result.
  const result = today === 'ok' && (counts.majors || counts.failed || checks.length) ? 'open_problems' : today;
  return { result, counts, headline: headline(result, counts, from) };
}

// Which result a run publishes. Read from Miu's own environment when the run
// starts, before its agent does: nothing in the run folder can change it.
export const publishesNew = (env = process.env) => env.MIU_PUBLISH_RESULT === 'new';

// Where a run's nextresult.json and suites.json are: beside the run folders and
// not in the run's own, which the agent may write in and rename.
export const resultsDir = (runDir) => path.join(path.dirname(runDir), '.results', path.basename(runDir));

// f(), for at most ms: a count that takes longer ends with an error, a regex in
// the middle of a long text too.
export const within = (ms, f) => vm.runInNewContext('f()', { f }, { timeout: ms });

// members: [{ key, results, verdict, fast, suites, from }], one per pull request
// of the run; fast is the text of its fast checks and suites the record of their
// tests (lib/suites.mjs). A pair is tested together, so the suites that ran
// count for both, by the name of their repo (from). Never throws and changes
// nothing it is given: one it could not count says why.
export function besideOld(members) {
  return members.map(({ key, results, verdict, fast, suites, from }) => {
    try {
      const { result, headline, counts } = within(10000, () => nextResult(structuredClone(results), { checks: openChecks(fast, suites, from), onDev: alsoOnDev(suites), once: failedOnce(suites), from }));
      return { key, old: verdict, new: result, headline: headline.replace(/\s+/g, ' '), counts };
    } catch (e) { return { key, old: verdict, new: null, error: String(e?.message ?? e).split('\n')[0].slice(0, 200) }; }
  });
}
export const besideLine = (b) => `result of ${b.key}: old ${RESULTS[b.old] ?? b.old}, new ${b.new ? `${RESULTS[b.new]}; ${b.headline}` : `not counted (${b.error})`}`;

// The new result as what is published: labels, the commit status and Slack know
// only today's words, so an OK with open problems is an OK to them, and the
// comment and the report say the rest (renderComment's next).
export const asVerdict = (result) => (result === 'open_problems' ? 'ok' : result);

const n = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
function headline(result, c, from) {
  const found = [c.blockers && n(c.blockers, 'new blocker'), c.majors && n(c.majors, 'new major problem'), c.failed && n(c.failed, 'failed claim'), ...c.checks].filter(Boolean);
  const tested = [
    c.untested && `${c.untested} of ${n(c.claims, 'claim')} not tested${c.cannot ? ` (${c.cannot} cannot be tested here)` : ''}`,
    c.partly && `${n(c.partly, 'claim')} tested only in part`,
    c.onDev && `${n(c.onDev, from ? `${from} test` : 'test')} also ${c.onDev === 1 ? 'fails' : 'fail'} on dev`,
    c.once && `${n(c.once, from ? `${from} test` : 'test')} failed once and passed when run again`,
    c.leads && `${n(c.leads, 'unconfirmed blocker')} to check by hand`,
  ].filter(Boolean);
  return `${RESULTS[result]}${found.length ? `: ${found.join(', ')}` : ''}.${tested.length ? ` ${tested.join('. ')}.` : ''}`;
}
