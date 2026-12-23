// What the repo's own suites said, kept so that two runs of one can be compared:
// for the pull request and for dev, the commit, whether the suite finished, and
// each failed test by name with its error. bin/qa-run records them from the
// fast checks (the agent never holds them) and saves suites.json.
//
// "The same on dev" needs the same test name and the same error, once what
// differs between any two runs is out (plainError), one failure on dev for each
// on the pull request, and the same exit code. Whatever cannot be read for
// certain (a crash, a format not known here, a count that does not match the
// suite's own, anything said after its summary) has failed: null, and is never
// the same as anything.
import crypto from 'node:crypto';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const MAX_TESTS = 300, MAX_NAME = 300, MAX_ERROR = 600, MAX_READ = 20000, MAX_OUT = 4e6;
// A test by its whole name: two long ones may differ only after the cut.
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const idOf = (name) => (name.length <= MAX_NAME ? name : sha(name));
const TIMED_OUT = /^(?:Error: )?(?:(?:Test|Hook) timed out in |This test was aborted after )/m;

// PHPUnit 9: its lists after "Time:", numbered per kind, then the totals.
// Warnings and risky tests are failures too: the suites run with failOnWarning
// and failOnRisky. A total of a kind not known here could be why it failed.
const TOTALS = /^Tests: \d+, Assertions: \d+((?:, [A-Z][\w ]*: \d+)*)\.$/gm;
const FAILING = ['Errors', 'Failures', 'Warnings', 'Risky'];
// What may follow a suite's summary. Any other line (an error on the way out, a
// second command's) could be why the check failed.
const after = (text, end, ok) => text.slice(end).split('\n').every((l) => !l.trim() || ok(l));
function phpFailures(text, status) {
  const totals = [...text.matchAll(TOTALS)], from = text.search(/^Time: .*Memory: /m);
  if (totals.length !== 1 || from < 0 || from > totals[0].index) return null;
  // Composer's own line, with the exit code this check gave.
  if (!after(text, totals[0].index + totals[0][0].length, (l) => /^Script .+ handling the [\w:-]+ event returned with error code (\d+)$/.exec(l)?.[1] === String(status))) return null;
  const counts = [...totals[0][1].matchAll(/, ([^:]+): (\d+)/g)];
  if (counts.some(([, kind]) => ![...FAILING, 'Skipped', 'Incomplete'].includes(kind))) return null;
  const want = counts.reduce((n, [, kind, k]) => n + (FAILING.includes(kind) ? Number(k) : 0), 0);
  const out = [];
  let left = 0, number = 0, failing = false, now = null;
  for (const line of text.slice(from, totals[0].index).split('\n')) {
    const head = left ? null : /^There (?:was|were) (\d+) (error|failure|warning|risky test|skipped test|incomplete test)s?:$/.exec(line);
    // "--" stands between two lists, not in the last error before it.
    if (head) { while (now && /^(--)?$/.test(now.lines.at(-1) ?? 'x')) now.lines.pop(); left = Number(head[1]); number = 0; failing = !/skipped|incomplete/.test(head[2]); now = null; continue; }
    const item = left ? /^(\d+)\) (.+)$/.exec(line) : null;
    if (item && Number(item[1]) === number + 1) {
      left--; number++;
      now = { name: item[2], lines: [] };
      if (failing) out.push(now);
    } else if (/^(FAILURES|ERRORS|WARNINGS)!$/.test(line) && !left) now = null;
    else now?.lines.push(line);
  }
  return !left && out.length === want ? out : null;
}

// Vitest: "FAIL <file> > <test>", one or more, then the error they share, up to
// a rule that ends with [2/5]. An error outside any test, or coverage below its
// limit, fails the suite with no test to name.
function vitestFailures(text) {
  const totals = [...text.matchAll(/^ *Tests {2}(.+)$/gm)];
  if (totals.length !== 1 || /^ *(Errors {2}\d+ error|ERROR: Coverage )/m.test(text)) return null;
  const from = text.search(/^⎯+ Failed (Suites|Tests) \d+ ⎯+$/m);
  if (from < 0) return null;
  const end = text.slice(totals[0].index + totals[0][0].length);
  if (!/^ *Duration {2}\S/m.test(end) || !after(end, 0, (l) => /^ *(?:Start at|Duration) {2}\S/.test(l))) return null;
  const want = Number(/^⎯+ Failed Suites (\d+) ⎯+$/m.exec(text)?.[1] ?? 0) + Number(/(\d+) failed/.exec(totals[0][1])?.[1] ?? 0);
  const out = [];
  let group = [], lines = [], frame = false;
  for (const line of text.slice(from, totals[0].index).split('\n')) {
    const name = /^ FAIL {2}(.+)$/.exec(line)?.[1];
    if (name && !lines.length) { group.push(name); continue; }
    if (/^⎯+\[\d+\/\d+\]⎯+$/.test(line)) { out.push(...group.map((g) => ({ name: g, lines }))); group = []; lines = []; frame = false; continue; }
    // The source lines printed under the place it failed are not the error.
    if (/^ +❯ /.test(line)) frame = true;
    else if (frame && /^ *\d*\|/.test(line)) continue;
    if (group.length) lines.push(line);
  }
  return !group.length && out.length === want ? out : null;
}

// An error without what differs between any two runs of the same test: where
// the checkout is, line numbers in its files, the random part of a temporary
// name (Miu's own folder, PHP's uniqid), and addresses. Everything else stays,
// numbers, dates and times above all: any of them can be the very thing that is wrong.
export function plainError(text, dir = null) {
  let s = String(text);
  if (dir) s = s.split(`${dir}/`).join('').split(dir).join('.').split(`${path.dirname(dir)}/`).join('../');
  return s
    .replace(/(?:\/[\w.@+-]+)+\/wt\/([\w.@+-]+)\//g, (_, name) => `../${name.replace(/(^|-)(?:pr|dev)(?=-|$)/, '$1<side>')}/`)
    .replace(/(?:\/[\w.@+-]+)*\/miu-check-\w{6}(?!\w)/g, '/tmp/<random>')
    .replace(/\/tmp\/[\w.@+/<>-]+/g, (p) => p.replace(/(?<![0-9a-f])(?:5f|6[0-9a-f]|7[0-7])[0-9a-f]{11}(?:\.\d{8})?(?![0-9a-f])/g, '<random>'))
    .replace(/(\.(?:php|phpt|inc|[cm]?[jt]sx?|vue))(?::\d+(?::\d+)?|\(\d+\))/g, '$1')
    .replace(/\bon line \d+/g, 'on line <n>')
    .replace(/\b0x[0-9a-f]{6,}\b/gi, '<address>')
    .replace(/\bObject (?:&[0-9a-f]+|#\d+)/g, 'Object <address>')
    .replace(/\b(127\.0\.0\.1|localhost|\[::1\]):\d+/g, '$1:<port>')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

// What a run keeps of a check's result until its suites are counted: the whole
// output only when suiteRecord reads it, so several long ones cannot take the
// run's memory with them.
export const suiteOutput = (r) => (r.status !== 0 && String(r.out ?? '').length <= MAX_OUT ? r : { ...r, out: '', ...(r.status === 0 ? {} : { tooLong: true }) });

// r: what the check gave ({ status, out, timeoutSeconds? } or { notRun }), run in
// dir at commit. clean takes secrets out, before anything is read or cut.
export function suiteRecord(r, { commit = null, dir = null, clean = (t) => t } = {}) {
  // 124 and up: a time limit, a signal, or PHP's fatal error (255).
  const finished = !r.notRun && !r.timeoutSeconds && Number.isInteger(r.status) && r.status >= 0 && r.status < 124;
  if (!finished) return { commit, finished, failed: null };
  const exit = r.status;
  if (exit === 0) return { commit, finished, exit, failed: [] };
  // Not even copied: it could take the run's memory with it.
  if (r.tooLong || String(r.out ?? '').length > MAX_OUT) return { commit, finished, exit, failed: null };
  const text = clean(stripVTControlCharacters(String(r.out ?? '')).replace(/\r/g, ''));
  // Composer's own time limit ends the suite too.
  if (/exceeded the timeout of \d+ seconds/.test(text)) return { commit, finished: false, failed: null };
  const php = phpFailures(text, exit), js = vitestFailures(text);
  const list = php && js ? null : php ?? js;
  if (!list?.length || list.length > MAX_TESTS) return { commit, finished, exit, failed: null };
  return { commit, finished, exit, failed: list.map(({ name, lines }) => {
    const whole = lines.join('\n'), error = plainError(whole.slice(0, MAX_READ), dir);
    // key: the whole name and error, so two that differ after the cut are not
    // the same. No error, one too long to read whole, and a test that ran out
    // of time (it gave no answer) have none.
    return { name: name.slice(0, MAX_NAME), ...(name.length > MAX_NAME ? { id: idOf(name) } : {}), error: error.slice(0, MAX_ERROR), key: error && whole.length <= MAX_READ && !TIMED_OUT.test(error) ? sha(`${name}\n${error}`) : null };
  }) };
}

// The Vitest files of new failures, to run again on the pull request's code: a
// time limit or a dropped connection on a busy server fails once, and dev, run
// at another moment, does not have it. Null when there is nothing to run again,
// or so much that no busy server explains it. Vitest only: it runs each file in
// a process of its own, so a file alone tests the same thing. PHPUnit's tests
// share one, and a failure an earlier test causes would be gone when run alone.
const MAX_AGAIN = 20;
const fileOf = (name) => {
  const file = /^(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?: > | \[ )/.exec(name)?.[1];
  return file && /^(?![-/])[\w@.+/-]+$/.test(file) && !file.split('/').includes('..') ? file : null;
};
export function filesToRepeat(suite) {
  const files = compareSuite(suite)?.fresh.map((t) => fileOf(t.name));
  return files?.length && files.length <= MAX_AGAIN && files.every(Boolean) ? [...new Set(files)] : null;
}
// What running files again gave ({ status, out }), read from Vitest's JSON
// report: the tests that passed, by the name a failure has (idOf). dir: the
// folder it ran in; files: those asked for. Empty when the run did not finish,
// the report is not there, whole and only once, a file asked for ran no test,
// or the run failed with nothing in it that did.
export function passedAgain(r, { dir, files, clean = (t) => t }) {
  if (r.notRun || r.timeoutSeconds || r.cut || ![0, 1].includes(r.status)) return new Set();
  const reports = String(r.out ?? '').split('\n').filter((l) => l.startsWith('{"numTotalTestSuites":'));
  let report = null;
  try { report = reports.length === 1 ? JSON.parse(reports[0]) : null; } catch { /* cut short */ }
  if (!Array.isArray(report?.testResults)) return new Set();
  if (r.status !== 0 && report.testResults.every((f) => f.status === 'passed')) return new Set();
  const seen = new Map(), ran = new Set();
  // Two tests of one name cannot be told apart, so neither says anything.
  const say = (name, ok) => { const key = idOf(clean(name)); seen.set(key, ok && !seen.has(key)); };
  for (const f of report.testResults) {
    const at = String(f.name), tests = f.assertionResults ?? [];
    if (!at.startsWith(`${dir}/`)) continue;
    const file = at.slice(dir.length + 1);
    if (tests.some((t) => t.status === 'passed' || t.status === 'failed')) ran.add(file);
    for (const t of tests) say([file, ...(t.ancestorTitles ?? []), t.title].join(' > '), t.status === 'passed');
    // A file that failed as a whole ("a.test.js [ a.test.js ]") is back when its tests run.
    say(`${file} [ ${file} ]`, f.status === 'passed' && tests.some((t) => t.status === 'passed'));
  }
  return new Set(files.every((f) => ran.has(f)) ? [...seen].filter(([, ok]) => ok).map(([id]) => id) : []);
}
const testId = (t) => t.id ?? t.name;
// Which of the new failures did not come back (testId): those that passed in
// every run again. passed: passedAgain() of each.
export function goneAgain(suite, passed) {
  if (!passed.length) return [];
  const ids = suite.pr.failed?.map(testId) ?? [];
  return (compareSuite(suite)?.fresh ?? []).map(testId).filter((id) => ids.indexOf(id) === ids.lastIndexOf(id) && passed.every((p) => p.has(id)));
}

// suite: { pr, dev }, each a suiteRecord, and gone: the failures that did not
// come back (goneAgain). The pull request's failures, split into those dev has
// too, one for one, those that did not come back, and new ones; null when that
// cannot be told.
export function compareSuite(suite) {
  const mine = suite?.pr?.finished && suite.pr.failed, theirs = suite?.dev?.finished && suite.dev.failed;
  if (!mine?.length || !theirs) return null;
  // Two exit codes: something other than these tests went wrong on one side.
  if (theirs.length && suite.pr.exit !== suite.dev.exit) return null;
  const left = theirs.map((t) => t.key).filter(Boolean), same = [], fresh = [], once = [];
  for (const t of mine) {
    const at = left.indexOf(t.key);
    if (at < 0) { (suite.gone?.includes(testId(t)) ? once : fresh).push(t); continue; }
    left.splice(at, 1);
    same.push(t);
  }
  return { same, fresh, once };
}
