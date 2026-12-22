// The proposed result of a run, by counting: OK, OK with open problems, or NOT
// OK, and a headline with the numbers. A run computes it beside computeVerdict()
// and saves both in nextresult.json; what it publishes is computeVerdict()'s
// unless Miu's own environment says MIU_PUBLISH_RESULT=new. bin/qa-replay counts
// finished runs again with it.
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

// Which result a run publishes. Read from Miu's own environment when the run
// starts, before its agent does: nothing in the run folder can change it.
export const publishesNew = (env = process.env) => env.MIU_PUBLISH_RESULT === 'new';

// members: [{ key, results, verdict, fast }], one per pull request of the run;
// fast is the text of its fast checks, for the one whose suites ran. Never
// throws and changes nothing it is given: one it could not count says why.
export function besideOld(members) {
  return members.map(({ key, results, verdict, fast }) => {
    try {
      const { result, headline, counts } = nextResult(structuredClone(results), { checks: openChecks(fast) });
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
function headline(result, c) {
  const found = [c.blockers && n(c.blockers, 'new blocker'), c.majors && n(c.majors, 'new major problem'), c.failed && n(c.failed, 'failed claim'), ...c.checks].filter(Boolean);
  const tested = [
    c.untested && `${c.untested} of ${n(c.claims, 'claim')} not tested${c.cannot ? ` (${c.cannot} cannot be tested here)` : ''}`,
    c.partly && `${n(c.partly, 'claim')} tested only in part`,
    c.leads && `${n(c.leads, 'unconfirmed blocker')} to check by hand`,
  ].filter(Boolean);
  return `${RESULTS[result]}${found.length ? `: ${found.join(', ')}` : ''}.${tested.length ? ` ${tested.join('. ')}.` : ''}`;
}
