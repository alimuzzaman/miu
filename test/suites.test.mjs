// Failed tests, the pull request's beside dev's (lib/suites.mjs), and what
// leaves the new result's count only with proof (lib/nextresult.mjs). The two
// fixtures are what PHPUnit 9.6 and Vitest 4 printed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { suiteRecord, suiteOutput, compareSuite, plainError, filesToRepeat, passedAgain, goneAgain } from '../lib/suites.mjs';
import { nextResult, openChecks, alsoOnDev, failedOnce, besideOld } from '../lib/nextresult.mjs';
import { computeVerdict } from '../lib/report.mjs';
import { markWaived, issueId, savedText } from '../lib/waivers.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const PHP = fixture('suite-php.txt'), JS = fixture('suite-js.txt');
const PR = '/data/wt/check-pr-shop/shop', DEV = '/data/wt/check-dev-shop/shop';
// The same suite on dev, where every run differs: other folder, lines.
const onDev = (out) => out.replaceAll(PR, DEV).replace(/(\.php|\.js):(\d+)/g, (_, f, n) => `${f}:${Number(n) + 7}`)
  .replace('14.999999663991145', '14.99999812');
const rec = (out, side = 'pr', status = 1) => suiteRecord({ status, out }, { commit: side === 'pr' ? 'aaa' : 'bbb', dir: side === 'pr' ? PR : DEV });
const php = (...tests) => `PHPUnit 9.6.39\n\nTime: 00:01.000, Memory: 6.00 MB\n\nThere ${tests.length === 1 ? 'was 1 failure' : `were ${tests.length} failures`}:\n\n${tests.map(([name, error], k) => `${k + 1}) ${name}\n${error}\n`).join('\n')}\nFAILURES!\nTests: 9, Assertions: 9, Failures: ${tests.length}.\n`;
const FAILED = '- PHP tests: FAILED (exit 1), also fails on dev, so it is not from this PR\n';
const passed = { criteria: [{ id: 1, results: { A: { status: 'pass' } } }], issues: [] };
// The headline of a run that proved its claim, with the suite's two outputs.
const headline = (pr, dev, text = FAILED) => { const suites = { 'PHP tests': { pr, dev } }; return nextResult(passed, { checks: openChecks(text, suites), onDev: alsoOnDev(suites) }).headline; };

test('every failure of a real suite is read by name, with its error', () => {
  const p = rec(PHP, 'pr', 2);
  assert.deepEqual([p.commit, p.finished, p.failed.map((t) => t.name)], ['aaa', true, ['CartTest::test_error', 'CartTest::test_warn', 'CartTest::test_float', 'CartTest::test_rows with data set "two words" (2)', 'CartTest::test_rows with data set #0 (3)', 'CartTest::test_object', 'CartTest::test_risky']]);
  assert.equal(p.failed[1].error, 'careful');
  const j = rec(JS);
  assert.deepEqual(j.failed.map((t) => t.name), ['t/b.test.js [ t/b.test.js ]', 't/a.test.js > cart > adds 1', 't/a.test.js > cart > adds 2', 't/a.test.js > cart > total', 't/a.test.js > late']);
  assert.equal(j.failed[1].error, 'Error: same boom\n❯ t/a.test.js');
  assert.equal(j.failed[2].error, j.failed[1].error);
});

test('the same failures on dev, in another folder at another time, are no open problem; another number is, and one that ran out of time', () => {
  assert.equal(headline(rec(PHP, 'pr', 2), rec(onDev(PHP), 'dev', 2)), 'OK with open problems: PHP tests: 1 new failure (CartTest::test_float). 6 tests also fail on dev.');
  const sameNumber = onDev(PHP).replace('14.99999812', '14.999999663991145');
  assert.equal(headline(rec(PHP, 'pr', 2), rec(sameNumber, 'dev', 2)), 'OK. 7 tests also fail on dev.');
  const { same, fresh } = compareSuite({ pr: rec(JS), dev: rec(onDev(JS), 'dev') });
  assert.deepEqual([same.length, fresh.map((t) => t.name)], [4, ['t/a.test.js > late']]);
});

test('another error, a renamed test and a new test stay open, by name', () => {
  const pr = php(['A::one', 'expected 1, got 2'], ['A::two', 'broken']);
  assert.equal(headline(rec(pr), rec(php(['A::one', 'expected 1, got 3'], ['A::two', 'broken']), 'dev')), 'OK with open problems: PHP tests: 1 new failure (A::one). 1 test also fails on dev.');
  assert.equal(headline(rec(pr), rec(php(['A::one', 'expected 1, got 2'], ['A::second', 'broken']), 'dev')), 'OK with open problems: PHP tests: 1 new failure (A::two). 1 test also fails on dev.');
  assert.equal(headline(rec(pr), { commit: 'bbb', finished: true, failed: [] }, '- PHP tests: FAILED (exit 1), passes on dev, so this PR introduced it\n'), 'OK with open problems: PHP tests: 2 new failures (A::one, A::two).');
  const many = php(...['a', 'b', 'c', 'd', 'e'].map((x) => [`A::${x}`, x]));
  assert.match(headline(rec(many), rec(php(['A::x', 'x']), 'dev')), /5 new failures \(A::a, A::b, A::c and 2 more\)/);
});

test('one failure on dev clears one on the pull request', () => {
  const one = ['A::one', 'broken'], pr = rec(php(one, one, one));
  assert.equal(headline(pr, rec(php(one), 'dev')), 'OK with open problems: PHP tests: 2 new failures (A::one, A::one). 1 test also fails on dev.');
  assert.equal(headline(pr, rec(php(one, one, one), 'dev')), 'OK. 3 tests also fail on dev.');
});

test('another exit code than dev\'s, or a word after the summary, is not the same', () => {
  const out = php(['A::one', 'broken']), open = 'OK with open problems: PHP tests failed (dev fails too, not shown to be the same failure).';
  assert.equal(headline(rec(out), rec(out, 'dev', 2)), open);
  for (const end of ['Error: the build is broken\n', 'Script phpunit handling the test event returned with error code 2\n', '\n> tsc\n', 'PHP Fatal error:  x\n']) {
    assert.equal(headline(rec(out + end), rec(out, 'dev')), open, end);
    assert.equal(rec(JS + end).failed, null, end);
  }
  assert.equal(headline(rec(`${out}Script phpunit handling the test event returned with error code 1\n`), rec(out, 'dev')), 'OK. 1 test also fails on dev.');
});

test('a suite that did not finish, on either side, is never the same', () => {
  const out = php(['A::one', 'broken']), late = suiteRecord({ status: 124, out, timeoutSeconds: 1800 });
  assert.deepEqual(late, { commit: null, finished: false, failed: null });
  assert.equal(headline(rec(out), late, '- PHP tests: FAILED (exit 1), dev timed out after 1800s. No comparison.\n'), 'OK with open problems: PHP tests failed (dev did not finish).');
  assert.equal(headline(late, rec(out, 'dev'), '- PHP tests: timed out after 1800s. No result.\n'), 'OK with open problems: PHP tests did not finish.');
  // Killed, PHP's fatal error, Composer's own time limit, and a check that could not run.
  for (const r of [{ status: null, out }, { status: 255, out }, { status: 1, out: `${out}The process "phpunit" exceeded the timeout of 300 seconds.\n` }, { notRun: 'the run is ending' }]) {
    assert.equal(suiteRecord(r).finished, false, JSON.stringify(r).slice(0, 80));
    assert.equal(headline(rec(out), suiteRecord(r)), 'OK with open problems: PHP tests failed (dev fails too, not shown to be the same failure).');
  }
});

test('what cannot be read for certain is treated as before: not shown to be the same', () => {
  const good = php(['A::one', 'broken'], ['A::two', 'broken']);
  for (const [why, out] of Object.entries({
    'no test names': 'src/a.ts(3,1): error TS2322: no\n',
    'fewer names than the suite counted': good.replace('2) A::two\nbroken\n', ''),
    'a failure of a kind not known here': good.replace('Failures: 2.', 'Failures: 2, PHPUnit Warnings: 1.'),
    'two suites in one check': good + good,
    'a summary cut off': JS.slice(0, JS.lastIndexOf('Duration')),
    'more output than is read': `${'x\n'.repeat(2e6 + 1)}${good}`,
    'an error outside any test': JS.replace('Test Files', ' Errors  1 error\n Test Files'),
    'too many to keep': php(...Array.from({ length: 301 }, (_, k) => [`A::t${k}`, 'x'])),
  })) {
    const pr = rec(out), dev = rec(out, 'dev');
    assert.deepEqual([pr.finished, pr.failed], [true, null], why);
    assert.equal(headline(pr, dev), 'OK with open problems: PHP tests failed (dev fails too, not shown to be the same failure).', why);
    assert.equal(headline(rec(good), dev), headline(pr, dev), why);
  }
  assert.equal(headline(undefined, undefined), 'OK with open problems: PHP tests failed (dev fails too, not shown to be the same failure).');
  // A failure that says nothing cannot be shown to be the same.
  assert.equal(compareSuite({ pr: rec(php(['A::one', ''])), dev: rec(php(['A::one', '']), 'dev') }).same.length, 0);
});

test('only what differs between any two runs is left out of an error', () => {
  const same = (a, b) => assert.equal(plainError(a, PR), plainError(b, DEV));
  same(`in ${PR}/includes/a.php:12`, `in ${DEV}/includes/a.php:99`);
  same(`${PR}/a.php on line 31`, `${DEV}/a.php on line 7`);
  same('/data/wt/shop-pr/a.php(12): f()', '/data/wt/shop-dev/a.php(13): f()');
  same('no /tmp/miu-check-Ab12Cd/shop-694912345abcd/page.html', 'no /tmp/miu-check-Zz98Yy/shop-6949123fffff0/page.html');
  same('Object #12 at 0x7ffee4c0 on 127.0.0.1:40123', 'Object #98 at 0x7f00a1b2 on 127.0.0.1:51234');
  const differ = (a, b) => assert.notEqual(plainError(a, PR), plainError(b, DEV));
  differ('max-age is 60 seconds', 'max-age is 600 seconds');
  differ('expected 1.5', 'expected 2.5');
  differ('expected 2026-01-01', 'expected 2025-01-01');
  // A date or a time can be what is wrong.
  differ('due 2026-12-22T10:19:54Z', 'due 2026-12-23T10:19:54Z');
  differ('opens at 10:19:54', 'opens at 09:19:54');
  differ('expires 1797934792', 'expires 1797938392');
  differ('key 5d41402abc4b2a76b9719d911017c592', 'key 7d793037a0760186574b0282f2f435e7');
  differ(`${PR}/includes/a.php:12`, `${DEV}/includes/b.php:12`);
  differ('no /tmp/page/a.html', 'no /tmp/page/b.html');
  differ('no /tmp/miu-check-Ab12Cd/cart2.html', 'no /tmp/miu-check-Zz98Yy/cart3.html');
  differ('no /tmp/A1/page.html', 'no /tmp/B2/page.html');
  differ('1.234567', '1.234568');
  differ('it took 5 ms', 'it took 500 ms');
  differ('/data/wt/shop-pr/a.php', '/data/wt/shop-pro-dev/a.php');
});

test('a run keeps no output it will not read, and records the same', () => {
  const out = php(['A::one', 'broken']), long = `${'x'.repeat(4e6)}${out}`;
  assert.equal(suiteOutput({ status: 1, out }).out, out);
  for (const r of [{ status: 1, out: long }, { status: 124, out: long, timeoutSeconds: 5 }, { status: 0, out }, { status: 0, out: long }, { notRun: 'x' }]) {
    const kept = suiteOutput(r);
    assert.equal(kept.out ?? '', '');
    assert.deepEqual(suiteRecord(kept), suiteRecord(r));
  }
});

test('the record holds no secret and is cut short, and two errors that differ after the cut are not the same', () => {
  const long = (end) => php(['A::one', `token SECRET-VALUE ${'x'.repeat(5000)}${end}`]);
  const [a, b] = ['a', 'b'].map((end) => suiteRecord({ status: 1, out: long(end) }, { clean: (t) => t.replaceAll('SECRET-VALUE', '[redacted]') }));
  assert.match(a.failed[0].error, /^token \[redacted\] x/);
  assert.equal(a.failed[0].error.length, 600);
  assert.equal(compareSuite({ pr: a, dev: b }).same.length, 0);
  assert.equal(compareSuite({ pr: a, dev: a }).same.length, 1);
  // Not read to its end in reasonable time: not compared.
  const huge = suiteRecord({ status: 1, out: php(['A::one', 'x/'.repeat(500000)]) });
  assert.equal(compareSuite({ pr: huge, dev: huge }).same.length, 0);
});

test('what a run publishes stays the old result while the new one tells dev\'s failures from new ones', () => {
  const out = php(['A::one', 'broken']);
  const results = { ...passed, issues: [{ kind: 'ci', severity: 'major', title: 'The PHP test suite fails', evidence: ['ev-001'], unconfirmed: true }] };
  const [b] = besideOld([{ key: 'a#1', results, verdict: computeVerdict(results), fast: FAILED, suites: { 'PHP tests': { pr: rec(out), dev: rec(out, 'dev') } } }]);
  assert.deepEqual([b.old, b.new], ['ok', 'not_ok']);
  assert.equal(b.headline, 'NOT OK: 1 new blocker. 1 test also fails on dev.');
});

test('a blocker counts when Miu holds the two different captures that confirm one, whatever the agent calls it', () => {
  const run = (issue) => { const r = { ...passed, issues: [{ title: 't', unconfirmed: true, ...issue }] }; return [computeVerdict(r), nextResult(r).result]; };
  assert.deepEqual(run({ severity: 'blocker', evidence: ['ev-001', 'ev-002'] }), ['ok', 'not_ok']);
  assert.deepEqual(run({ severity: 'blocker', evidence: ['ev-001'] }), ['ok', 'ok']);
  assert.deepEqual(run({ severity: 'blocker', evidence: ['ev-001', 'ev-001'] }), ['ok', 'ok']);
  assert.deepEqual(run({ severity: 'blocker', evidence: [] }), ['ok', 'ok']);
  assert.deepEqual(run({ severity: 'major', evidence: ['ev-001', 'ev-002'] }), ['ok', 'ok']);
  // Not called unconfirmed: today's result takes one capture cited twice, the new one does not.
  assert.deepEqual(run({ severity: 'blocker', evidence: ['ev-001', 'ev-002'], unconfirmed: false }), ['not_ok', 'not_ok']);
  assert.deepEqual(run({ severity: 'blocker', evidence: ['ev-001', 'ev-001'], unconfirmed: false }), ['not_ok', 'ok']);
  assert.deepEqual(run({ severity: 'blocker', kind: 'ci', evidence: ['ev-001'], unconfirmed: false }), ['not_ok', 'not_ok']);
});

test('a waiver counts only for the finding it was given for, not for one with its id', () => {
  const issue = { severity: 'blocker', title: 'The cart is empty', evidence: ['ev-001', 'ev-002'] }, id = issueId(issue);
  const run = (waiver, i = issue) => {
    const r = { criteria: [{ id: 1, results: { A: { status: 'pass' } } }, { id: 2, waived_with: issueId(i), results: { A: { status: 'fail' } } }], issues: [structuredClone(i)] };
    markWaived(r, { waivers: [{ id: issueId(i), by: 'alim', reason: 'r', ...waiver }] });
    const n = nextResult(r);
    return [computeVerdict(r), n.result, n.counts.failed];
  };
  assert.equal(id, issueId({ ...issue, title: 'the cart is EMPTY.' }));
  assert.deepEqual(run({ title: 'the cart is EMPTY.', severity: 'blocker' }), ['ok', 'ok', 0]);
  assert.deepEqual(run({ title: 'Another finding with this id', severity: 'blocker' }), ['ok', 'not_ok', 1]);
  assert.deepEqual(run({ title: 'The cart is empty', kind: 'business', severity: 'blocker' }), ['ok', 'not_ok', 1]);
  // Less severe than when it was waived: still waived. More severe, or not known how severe it was: not.
  assert.deepEqual(run({ title: issue.title, severity: 'blocker' }, { ...issue, severity: 'major' }), ['ok', 'ok', 0]);
  assert.deepEqual(run({ title: issue.title, severity: 'major' }), ['not_ok', 'not_ok', 1]);
  assert.deepEqual(run({ title: issue.title }), ['ok', 'not_ok', 1]);
  // The dashboard saves 300 characters of a title.
  const long = { ...issue, title: `${'The cart is empty. '.repeat(30)}` };
  assert.deepEqual(run({ title: savedText(long.title), severity: 'blocker' }, long), ['ok', 'ok', 0]);
  assert.equal(savedText(long.title).length, 300);
  // Nothing saved but the id, as an old waiver may be.
  assert.deepEqual(run({}), ['ok', 'not_ok', 1]);
  const rule = { kind: 'business', severity: 'blocker', rule: 'Never touch other plugins.', title: 'It edits a file', evidence: ['ev-001', 'ev-002'] };
  assert.deepEqual(run({ kind: 'business', rule: 'Never touch other plugins.', title: 'Said in other words', severity: 'blocker' }, rule), ['ok', 'ok', 0]);
  assert.deepEqual(run({ kind: 'business', rule: 'Another rule.', title: 'It edits a file', severity: 'blocker' }, rule), ['ok', 'not_ok', 1]);
});

// Vitest's own words for a run: the failed tests, then how many files ran.
const vitest = (failed, passed = 1) => {
  const files = new Set(failed.map(([name]) => name.split(' > ')[0])).size;
  const rule = '⎯'.repeat(10);
  return `${failed.length ? `${rule} Failed Tests ${failed.length} ${rule}\n\n${failed.map(([name, error], k) => ` FAIL  ${name}\n${error}\n${rule}[${k + 1}/${failed.length}]${rule}\n`).join('\n')}\n` : ''} Test Files  ${files ? `${files} failed${passed ? ' | ' : ''}` : ''}${passed ? `${passed} passed` : ''} (${files + passed})\n      Tests  ${failed.length ? `${failed.length} failed | ` : ''}9 passed (${failed.length + 9})\n   Start at  10:00:00\n   Duration  1.00s\n`;
};
const slow = ['src/a.test.ts > limits > keeps its limit', 'Error: Test timed out in 5000ms.'], cut = ['src/b.test.ts > reads it all', 'TypeError: fetch failed'];
const none = { commit: 'bbb', finished: true, exit: 0, failed: [] };
// Vitest's JSON report of a run again: { 'src/a.test.ts': { 'limits > keeps its limit': 'passed' } }.
const report = (files, dir = PR) => JSON.stringify({ numTotalTestSuites: 1, success: true, testResults: Object.entries(files).map(([file, tests]) => ({
  name: `${dir}/${file}`, status: Object.values(tests).includes('failed') ? 'failed' : 'passed',
  assertionResults: Object.entries(tests).map(([name, status]) => ({ ancestorTitles: name.split(' > ').slice(0, -1), title: name.split(' > ').at(-1), status })),
})) });
const read = (out, r = {}, files = ['src/a.test.ts', 'src/b.test.ts']) => passedAgain({ status: 0, out, ...r }, { dir: PR, files });
const A = { 'limits > keeps its limit': 'passed', 'limits > other': 'passed' }, B = { 'reads it all': 'passed' };

test('a new failure that passes in both runs again is said and not counted; one that comes back once is', () => {
  const suite = { pr: rec(vitest([slow, cut])), dev: none };
  assert.deepEqual(filesToRepeat(suite), ['src/a.test.ts', 'src/b.test.ts']);
  const text = (gone) => { const suites = { Tests: { ...suite, gone } }; return nextResult(passed, { checks: openChecks('- Tests: FAILED (exit 1), passes on dev\n', suites), onDev: alsoOnDev(suites), once: failedOnce(suites) }).headline; };
  const good = read(report({ 'src/a.test.ts': A, 'src/b.test.ts': B }));
  assert.equal(text(goneAgain(suite, [good, good])), 'OK. 2 tests failed once and passed when run again.');
  const back = read(report({ 'src/a.test.ts': A, 'src/b.test.ts': { 'reads it all': 'failed' } }), { status: 1 });
  assert.equal(text(goneAgain(suite, [good, back])), 'OK with open problems: Tests: 1 new failure (src/b.test.ts > reads it all). 1 test failed once and passed when run again.');
  assert.equal(text([]), 'OK with open problems: Tests: 2 new failures (src/a.test.ts > limits > keeps its limit, src/b.test.ts > reads it all).');
});

test('a run again clears only a test its report shows passing: not one skipped, missing or in another file, not half a report', () => {
  const suite = { pr: rec(vitest([slow, cut])), dev: none }, all = { 'src/a.test.ts': A, 'src/b.test.ts': B }, good = read(report(all));
  const left = (second) => goneAgain(suite, [good, second]);
  assert.equal(left(good).length, 2);
  assert.deepEqual(left(read(report({ ...all, 'src/a.test.ts': { ...A, 'limits > keeps its limit': 'skipped' } }))), ['src/b.test.ts > reads it all']);
  // A file asked for that is not in the report: the run did not do what was asked, so it clears nothing.
  assert.deepEqual(left(read(report({ 'src/b.test.ts': B, 'other/src/a.test.ts': A }))), []);
  assert.deepEqual(left(read(report({ 'src/b.test.ts': B }))), []);
  assert.deepEqual(left(read(report({ 'src/a.test.ts': { 'limits > other': 'skipped' }, 'src/b.test.ts': B }))), []);
  assert.deepEqual(left(read(report({ 'src/a.test.ts': {}, 'src/b.test.ts': B }))), []);
  // Every test passed and the run still failed: an error outside any test.
  assert.deepEqual(left(read(report(all), { status: 1 })), []);
  const nothing = ['', ' Test Files  2 passed (2)\n', report(all).slice(0, -20), `${report(all)}\n${report(all)}`, report(all, '/elsewhere')];
  for (const out of nothing) assert.deepEqual(left(read(out)), [], out.slice(0, 40));
  for (const r of [{ status: 124, timeoutSeconds: 300 }, { status: 137 }, { cut: true }, { notRun: 'the run is ending' }]) assert.deepEqual(left(read(report(all), r)), [], JSON.stringify(r));
  assert.deepEqual(goneAgain(suite, []), []);
});

test('names that differ only after the cut are two tests, and a name two tests share clears nothing', () => {
  const long = 'x'.repeat(320), one = `src/a.test.ts > ${long} one`, two = `src/a.test.ts > ${long} two`;
  const again = (...names) => read(report({ 'src/a.test.ts': Object.fromEntries(names.map((n) => [n, 'passed'])) }), {}, ['src/a.test.ts']);
  const suite = { pr: rec(vitest([[one, 'broken']])), dev: none };
  assert.deepEqual(goneAgain(suite, [again(`${long} two`), again(`${long} two`)]), []);
  const both = { pr: rec(vitest([[one, 'broken'], [two, 'broken']])), dev: none }, gone = goneAgain(both, [again(`${long} one`), again(`${long} one`)]);
  const { once, fresh } = compareSuite({ ...both, gone });
  assert.deepEqual([once.length, fresh.length], [1, 1]);
  assert.equal(once[0].id, both.pr.failed[0].id);
  const b = ['src/b.test.ts > reads it all', 'broken'], good = read(report({ 'src/b.test.ts': B }), {}, ['src/b.test.ts']);
  assert.equal(goneAgain({ pr: rec(vitest([b])), dev: none }, [good, good]).length, 1);
  assert.deepEqual(goneAgain({ pr: rec(vitest([b, b])), dev: none }, [good, good]), [], 'it failed twice under one name');
  const twice = JSON.parse(report({ 'src/b.test.ts': B }));
  twice.testResults[0].assertionResults.push(twice.testResults[0].assertionResults[0]);
  assert.ok(!read(JSON.stringify(twice), {}, ['src/b.test.ts']).has('src/b.test.ts > reads it all'), 'which of the two passed is not known');
});

test('a file that failed as a whole is back when its tests run', () => {
  const twice = JSON.parse(report({ 'src/b.test.ts': B }));
  twice.testResults[0].assertionResults.push({ ancestorTitles: [], title: 'reads it all', status: 'failed' });
  twice.testResults[0].status = 'failed';
  assert.equal(read(JSON.stringify(twice), { status: 1 }, ['src/b.test.ts']).size, 0);
  assert.ok(read(report({ 'src/b.test.ts': B }), {}, ['src/b.test.ts']).has('src/b.test.ts [ src/b.test.ts ]'));
  assert.equal(read(report({ 'src/b.test.ts': { 'reads it all': 'skipped' } }), {}, ['src/b.test.ts']).size, 0);
});

test('only a few new Vitest failures are run again: not PHPUnit, not one dev has, not a name that is no plain file', () => {
  const dev = { commit: 'bbb', finished: true, exit: 1, failed: rec(vitest([cut]), 'dev').failed };
  assert.deepEqual(filesToRepeat({ pr: rec(vitest([slow, cut])), dev }), ['src/a.test.ts']);
  assert.equal(filesToRepeat({ pr: rec(vitest([cut])), dev }), null);
  assert.equal(filesToRepeat({ pr: rec(php(['A::one', 'broken'])), dev: { ...dev, failed: [] } }), null);
  assert.deepEqual(filesToRepeat({ pr: rec(vitest([['src/a.test.ts > validates the range 1..5', 'broken']])), dev: none }), ['src/a.test.ts']);
  for (const name of ["src/a';id;'.test.ts > x", '../a.test.ts > x', 'src/../a.test.ts > x', '-c.test.ts > x', '/etc/a.test.ts > x', 'src/a.ts > x']) assert.equal(filesToRepeat({ pr: rec(vitest([[name, 'broken']])), dev: none }), null, name);
  assert.equal(filesToRepeat({ pr: rec(vitest(Array.from({ length: 21 }, (_, k) => [`src/a.test.ts > t${k}`, 'broken']))), dev: none }), null);
});
