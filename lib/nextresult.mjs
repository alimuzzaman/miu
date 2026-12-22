// The proposed result of a run, by counting: OK, OK with open problems, or NOT
// OK, and a headline with the numbers. Only bin/qa-replay uses it, to compare
// it with what finished runs reported. A live run still gets computeVerdict().
import { blocks, computeVerdict, summary, OPEN } from './report.mjs';

export const RESULTS = { ok: 'OK', open_problems: 'OK with open problems', not_ok: 'NOT OK', no_result: 'NO RESULT', already_fixed: 'ALREADY FIXED ON DEV' };

// The repo's own checks that leave a question about the PR, from
// context/fast-checks.md, each in a few words: one that gave no answer (Miu
// stopped it, the run ended first, or the suite hit a time limit of its own),
// and one that failed. A failure on dev too does not clear it: Miu compares only
// the exit codes, so nothing shows that the same tests fail the same way.
export function openChecks(text) {
  return String(text ?? '').split(/\n(?=- \S[^\n]*: )/).flatMap((part) => {
    const [, label, state] = /^- ([^:\n]+): ([^\n]*)/.exec(part) ?? [];
    if (!label) return [];
    if (/^(timed out after|running$|waiting$)/.test(state) || (/^FAILED/.test(state) && /exceeded the timeout of \d+ seconds/.test(part))) return [`${label} did not finish`];
    if (!/^FAILED/.test(state)) return [];
    const dev = /passes on dev/.test(state) ? 'passes on dev' : /also fails on dev/.test(state) ? 'dev fails too, not shown to be the same failure' : /dev timed out/.test(state) ? 'dev did not finish' : 'not compared with dev';
    return [`${label} failed (${dev})`];
  });
}

// r is what validate() returned (one PR's part of a paired run: forMember()).
export function nextResult(r, { checks = [] } = {}) {
  const today = computeVerdict(r);
  const s = summary(r);
  const blockers = r.issues.filter(blocks);
  // Claims with at least one combo that applies.
  const claims = r.criteria.map((c) => Object.values(c.results).map((v) => v.status).filter((x) => x !== 'skipped')).filter((x) => x.length);
  const settled = (x) => x === 'pass' || x === 'fail';
  const none = claims.filter((x) => !x.some(settled));
  const counts = {
    blockers: blockers.length, majors: s.majors - blockers.filter((i) => i.severity === 'major').length, failed: s.failed, checks, leads: s.leads,
    claims: claims.length, untested: none.length,
    cannot: none.filter((x) => x.every((v) => v === 'untestable')).length,
    partly: claims.filter((x) => x.some(settled) && x.some((v) => OPEN.includes(v) || v === 'untestable')).length,
  };
  // Today's rules already decide the rest: a new blocker is NOT OK, and a run that proved nothing has no result.
  const result = today === 'ok' && (counts.majors || counts.failed || checks.length) ? 'open_problems' : today;
  return { result, counts, headline: headline(result, counts) };
}

const n = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
function headline(result, c) {
  const found = [c.blockers && n(c.blockers, 'new blocker'), c.majors && n(c.majors, 'new major problem'), c.failed && n(c.failed, 'failed claim'), ...c.checks].filter(Boolean);
  const tested = [
    c.untested && `${c.untested} of ${n(c.claims, 'claim')} not tested${c.cannot ? ` (${c.cannot} cannot be tested here)` : ''}`,
    c.partly && `${n(c.partly, 'claim')} tested only in part`,
    c.leads && `${n(c.leads, 'unconfirmed blocker')} to check by hand`,
  ].filter(Boolean);
  return `${RESULTS[result]}${found.length ? `: ${found.join(', ')}` : ''}.${tested.length ? ` ${tested.join('. ')}.` : ''}`;
}
