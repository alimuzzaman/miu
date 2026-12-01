// The CI section of a result comment: for each pull request of the run (the
// tested one and its linked Free, Pro or Hub pull requests), each CI job Miu
// ran in its Sandbox CI (lib/ci.mjs) and what came of it, with the commit it
// ran on. CI runs beside the QA run, so it may still be going when the
// comment is posted: the comment then says so, and the dashboard edits the
// same comment's section when CI is done (sweepCiComments). Nothing here
// posts a comment.
import fs from 'node:fs';
import path from 'node:path';
import { rest as githubRest } from './github.mjs';
import { collaborator as githubCollaborator } from './ghuser.mjs';
import { fixedReason, textShown, textFrom, TIMED_OUT } from './sandboxci.mjs';
import { readCiRecords } from './ci.mjs';

export const CI_START = '<!-- miu-ci -->';
export const CI_END = '<!-- /miu-ci -->';
// How long a comment waits for CI before its section says CI did not finish.
export const CI_WAIT_MS = 4 * 3600 * 1000;
// The section stays well inside a GitHub comment (65,536 characters): the
// report around it is cut to leave this much (lib/publish.mjs).
export const CI_MAX = 12000;

// Text from the pull request's own run (test names, messages, job labels,
// reasons) is one line with no < or >, so it can never hold an HTML comment
// (Miu's own markers are those), and no @mention. Test names go in a code span.
const clean = (s, max) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/</g, '‹').replace(/>/g, '›').replace(/@/g, '@\u200b').trim().slice(0, max);
const code = (s, max = 200) => `\`${clean(s, max).replace(/`+/g, ' ')}\``;
// Outside a code span, Markdown's own characters are escaped and a URL is not
// one GitHub links: a workflow, job or step name from the pull request is text.
const plain = (s, max = 300) => clean(s, max).replace(/[\\`*_[\]~|&]/g, '\\$&').replace(/:\/\//g, ':/\u200b/').replace(/\bwww\./gi, (w) => `${w.slice(0, 3)}\u200b.`);
const short = (sha) => (typeof sha === 'string' && sha ? `\`${sha.slice(0, 7)}\`` : 'an unknown commit');

// Still going: no record yet, still reading the workflows, a read that is
// tried again, or a job in the line or running.
const going = (rec) => !rec || rec.state === 'detecting' || (rec.state === 'not_run' && rec.transient) || (rec.state === 'ready' && (rec.jobs ?? []).some((j) => j.status === 'queued' || j.status === 'running'));
export const ciInProgress = (entries) => entries.some(({ rec }) => going(rec));

// A PHP test's name without its namespace (the file says where it is).
const testName = (n) => String(n ?? '').replace(/^[\w\\.]+[\\.](?=\w+::)/, '');
const fenced = (s, max) => same(s).replace(/[\r\n]+/g, ' ').replace(/</g, '‹').replace(/>/g, '›')
  .replace(/@/g, '@\u200b').replace(/`{3,}/g, (m) => "'".repeat(m.length)).slice(0, max);
const textBlock = (lines, indent) => (lines.length ? [`${indent}\`\`\`text`, ...lines.map((l) => `${indent}${l}`), `${indent}\`\`\``] : []);
// A failing test: its short name (the only code span), the runs it failed in,
// whether it fails on the base too, where it failed as plain text, and its
// message (the first line, then up to four lines of an expected/actual diff)
// folded away in a text block. on: the runs it failed in. base: the base mark.
function testLines(f, on = '', base = '') {
  const msg = String(f.message ?? '').split('\n').filter((l) => l.trim()).slice(0, 5).map((l, i) => fenced(l, i ? 160 : 300));
  const where = f.at ?? f.file;
  const head = `  - ${code(testName(f.name))}${where ? ` in ${plain(same(where), 160)}` : ''}${on}${base}`;
  if (!msg.length) return [head];
  // The blank line ends the HTML block, so the fence below it is Markdown.
  return [head, '    <details><summary>Message</summary>', '', ...textBlock(msg, '    '), '    </details>'];
}
// Why a job failed when no test report names a failing test: from its log.
const reasonLines = (f, indent = '  ') => textBlock((f?.lines ?? []).slice(0, 3).map((l) => fenced(l, 240)), indent);
// No failed step found in the log: its end may say why, and may not.
const POSSIBLE = 'Possible cause (from the end of the log)';
const NO_REPORT = '  - No test report names the failing tests; the job\'s log is on the dashboard\'s CI tab.';
const WITHHELD = 'Details withheld: this job may have received a credential that still works (CI secrets from Sandbox, or a GitHub token Miu made for this or another run and has not confirmed revoked, or confirmed less than five minutes ago), which Miu cannot take out of what the job wrote, so only its status and test counts are shown.';
// A finished job that is not textShown (a class other than "none", a token
// not confirmed revoked, an older record): status and counts only.
// The time the section is rendered for (render sets it; it runs at once).
let renderAt = Date.now();
const withheldOf = (j) => (j.status === 'passed' || j.status === 'failed') && !textShown(j, renderAt);
// Why a job did not run: a job that is not textShown (an older record too)
// shows fixed words only (lib/sandboxci.mjs NOT_RUN).
const reasonOf = (j) => (textShown(j, renderAt) ? j.reason : fixedReason(j.reason));
// The earliest time a finished job's text is due (textFrom) after now, or
// null: a token run's hold after its revocation, a run that met another's
// live token. Only a time within two hours: a mark that never ends is not one.
const HOLD_HORIZON_MS = 2 * 60 * 60 * 1000;
export function releaseOf(entries, now = Date.now()) {
  let at = null;
  for (const e of entries) for (const j of e.rec?.jobs ?? []) {
    if (!['passed', 'failed', 'not_run'].includes(j.status)) continue;
    const t = textFrom(j);
    if (t !== null && t > now && t - now <= HOLD_HORIZON_MS) at = at === null ? t : Math.min(at, t);
  }
  return at;
}

// A job's test counts: each one its report gave, zero too, in both classes;
// a missing one is not 0 and is never taken from the list of failures. Test
// files that failed to load are a line of their own (loadLine), not failures.
const known = (v) => Number.isInteger(v) && v >= 0;
function countsText(t, ok) {
  if (!t) return '';
  const T = known(t.total) ? t.total : null, P = known(t.passed) ? t.passed : null, F = known(t.failedCount) ? t.failedCount : null;
  if (ok) {
    const s = [T !== null && P !== null ? `${P} of ${T} tests` : T !== null ? `${T} tests` : P !== null ? `${P} tests passed` : '', F !== null ? `${F} failed` : ''].filter(Boolean).join(', ');
    return s ? ` (${s})` : '';
  }
  const parts = [];
  if (F !== null) parts.push(T !== null ? `${F} of ${T} tests failed` : `${F} test${F === 1 ? '' : 's'} failed`);
  else if (T !== null) parts.push(`${T} tests`);
  if (P !== null) parts.push(`${P} passed`);
  return parts.length ? `, ${parts.join(', ')}` : '';
}
// A row for a test file that failed to load (bin/miu-sandbox-ci), not a failed test.
const loadRow = (f) => f?.load === true;
// Failed tests not named in rows: the known count less the named ones.
const unnamed = (t) => { const named = (t?.failed ?? []).filter((f) => !loadRow(f)).length; return Math.max(0, (known(t?.failedCount) ? t.failedCount : named) - named); };
const loadLine = (t) => (known(t?.loadErrors) && t.loadErrors ? `\n  - ${t.loadErrors} test file${t.loadErrors === 1 ? '' : 's'} failed to load` : '');

function jobHead(j) {
  const t = j.tests;
  if (j.status === 'passed') return `- ✅ ${plain(j.label, 120)}: passed${countsText(t, true)}${loadLine(t)}`;
  if (j.status === 'failed') {
    const step = !withheldOf(j) && !t?.failed?.length && j.failure?.step ? ` at step "${plain(j.failure.step, 120)}"${Number.isInteger(j.failure.exit) ? ` (exit ${j.failure.exit})` : ''}` : '';
    return `- ❌ ${plain(j.label, 120)}: failed${j.reason === TIMED_OUT ? ' (timed out)' : ''}${countsText(t, false)}${step}${loadLine(t)}`;
  }
  if (j.status === 'running') return `- ⏳ ${plain(j.label, 120)}: running`;
  if (j.status === 'queued') return `- ⏳ ${plain(j.label, 120)}: waiting for a CI slot`;
  const why = reasonOf(j);
  return `- ⚪ ${plain(j.label, 120)}: not run${why ? `: ${plain(why)}` : ''}`;
}

// ctx: { names, onBase(j, f) }: how many failing tests to name, and the
// "also fails on <base>" mark of one job's failing test ('' when none).
function jobLine(j, { names: MAX_NAMES, onBase }) {
  const head = jobHead(j);
  if (j.status !== 'failed') return head;
  const t = j.tests;
  if (withheldOf(j)) return [head, `  - ${WITHHELD}`].join('\n');
  const shown = (t?.failed ?? []).slice(0, MAX_NAMES);
  const names = shown.flatMap((f) => testLines(f, '', onBase([j], f)));
  // Failed tests not shown: in rows past MAX_NAMES, or in no row at all.
  const hidden = (t?.failed ?? []).slice(MAX_NAMES).filter((f) => !loadRow(f)).length + unnamed(t);
  const more = hidden > 0 && t?.failed?.length ? [`  - ${shown.length ? `and ${hidden} more` : `${hidden} failing tests, named on the dashboard's CI tab`}`] : [];
  const why = !t?.failed?.length ? (MAX_NAMES && j.failure?.lines?.length ? (j.failure.step === null ? [`  - ${POSSIBLE}:`, ...reasonLines(j.failure, '    ')] : reasonLines(j.failure)) : [NO_REPORT]) : [];
  return [head, ...names, ...more, ...why].join('\n');
}

// The runs of one workflow job (its matrix: PHP 7.4, 8.3, 8.5) that failed
// often fail the same way: each failing test, or each reason from the log,
// once, with the runs it failed in. Under a line of their own, never under
// one run's line.
// Only the folders a run makes up itself are taken out, so equal failures
// compare equal: mktemp's /tmp/miu-ci.Ab12Cd, a name with a hex id
// (/tmp/xspeed-tests-1536c73afc52), PHP's /tmp/phpA1b2C3. Any other value counts.
const RUN_DIR = /\/tmp\/(?:[\w-]+\.[A-Za-z0-9]{6,}|[\w.-]+-[0-9a-f]{8,}|php[A-Za-z0-9]{6})(?=[/"'\s]|$)/g;
const same = (s) => String(s ?? '').replace(RUN_DIR, '/tmp/*');
// Raw: escaped where it is shown.
const tagOf = (j) => Object.values(j.matrix ?? {}).map(String).join('/') || String(j.label ?? '');
// The group's own line: "Failing tests, CI: php (7.4, 8.3, 8.5):", the job's
// label without its matrix values, then the failed runs' values.
function groupTitle(failed) {
  const j = failed[0];
  const own = ` (${Object.values(j.matrix ?? {}).map(String).join(', ')})`;
  const label = String(j.label ?? j.job ?? '');
  const name = !Object.keys(j.matrix ?? {}).length ? String(j.job ?? label) : label.endsWith(own) ? label.slice(0, -own.length) : label;
  const tests = failed.some((x) => !withheldOf(x) && x.tests?.failed?.length);
  return `- ${tests ? 'Failing tests' : 'Why they failed'}, ${plain(name, 120)} (${failed.map((x) => plain(tagOf(x), 40)).join(', ')}):`;
}
function groupLines(failed, { names: MAX_NAMES, onBase }) {
  const keys = failed.map((j) => Object.keys(j.matrix ?? {}));
  const by = keys.every((k) => k.length === 1 && k[0] === keys[0][0]) ? `${plain(keys[0][0], 40)} ` : '';
  const on = (js) => ` (${by}${js.map((j) => plain(tagOf(j), 40)).join(', ')})`;
  const items = new Map();
  let count = 0;
  for (const j of failed) {
    const t = j.tests;
    if (withheldOf(j)) {
      if (!items.has('w')) items.set('w', { w: true, jobs: [] });
      items.get('w').jobs.push(j);
    } else if (t?.failed?.length) {
      count += unnamed(t);
      for (const f of t.failed) {
        // The same test failing the same way: a different message, diff or
        // place (7.4 asserts, 8.3 throws) is its own line.
        const k = `t\0${f.file ?? ''}\0${f.name}\0${same(f.message)}\0${same(f.at)}`;
        if (!items.has(k)) items.set(k, { f, jobs: [] });
        items.get(k).jobs.push(j);
      }
    } else {
      const f = j.failure?.lines?.length ? j.failure : null;
      const k = f ? `r\0${f.step}\0${f.exit}\0${f.lines.join('\n')}` : 'n';
      if (!items.has(k)) items.set(k, { r: f, w: k === 'w', jobs: [] });
      items.get(k).jobs.push(j);
    }
  }
  // The ones that failed in the most runs first.
  const all = [...items.values()].sort((a, b) => b.jobs.length - a.jobs.length);
  const tests = all.filter((x) => x.f).slice(0, MAX_NAMES);
  const hidden = all.filter((x) => x.f && !loadRow(x.f)).length - tests.filter((x) => !loadRow(x.f)).length + count;
  const out = [groupTitle(failed), ...tests.flatMap((x) => testLines(x.f, on(x.jobs), onBase(x.jobs, x.f, on)))];
  if (hidden > 0) out.push(`  - ${tests.length ? `and ${hidden} more` : `${hidden} failing tests, named on the dashboard's CI tab`}`);
  for (const x of all.filter((y) => !y.f)) {
    if (x.w) out.push(`  - ${on(x.jobs).trim()}: ${WITHHELD}`);
    else if (x.r && MAX_NAMES) out.push(`  - ${x.r.step === null ? POSSIBLE : `Step "${plain(x.r.step, 120)}"`}${Number.isInteger(x.r.exit) ? ` (exit ${x.r.exit})` : ''}${on(x.jobs)}:`, ...reasonLines(x.r, '    '));
    else out.push(`  - No test report names the failing tests${on(x.jobs)}; the job's log is on the dashboard's CI tab.`);
  }
  return out;
}

// Each job one line. A matrix group's failures once, under a line of their
// own after the jobs' lines; a job alone keeps its failures under its line.
function jobLines(jobs, ctx) {
  const groupOf = (j) => (j.workflow && j.job && j.matrix ? `${j.workflow}\0${j.job}` : null);
  const failedIn = new Map();
  for (const j of jobs) if (j.status === 'failed' && groupOf(j)) failedIn.set(groupOf(j), [...(failedIn.get(groupOf(j)) ?? []), j]);
  const out = [], groups = [];
  for (const j of jobs) {
    const g = failedIn.get(groupOf(j));
    if (j.status !== 'failed' || !g) { out.push(jobLine(j, ctx)); continue; }
    out.push(jobHead(j));
    if (j === g.at(-1)) groups.push(...groupLines(g, ctx));
  }
  return [...out, ...groups];
}

// "Also fails on <base>": Miu runs no CI on a base branch itself, so the sign
// is another pull request tested against the same base SHA whose job (workflow, job,
// matrix values) failed the same test the same way (its message, the run's own
// folders aside) within a week. A job whose text is not shown counts for
// neither side. Records from before rec.base was kept have no base: no mark.
const BASE_WINDOW_MS = 7 * 24 * 3600 * 1000;
const jobKey = (j) => JSON.stringify([j.workflow, j.job, Object.entries(j.matrix ?? {}).sort(([a], [b]) => a.localeCompare(b))]);
const failKey = (j, f) => `${jobKey(j)}\0${f.file ?? ''}\0${f.name}\0${same(f.message)}`;
function baseMarks(rec, others, now) {
  const none = () => '';
  if (!rec?.base || !rec.baseSha || !Array.isArray(others) || !others.length) return none;
  const seen = new Map();
  for (const r of others) {
    if (r?.repo !== rec.repo || r.base !== rec.base || r.baseSha !== rec.baseSha || r.pr === rec.pr || !Number.isInteger(r.pr)) continue;
    for (const j of r.jobs ?? []) {
      if (j.status !== 'failed' || !textShown(j, now) || !(Math.abs(now - (j.finishedAt ?? r.at ?? 0)) <= BASE_WINDOW_MS)) continue;
      for (const f of j.tests?.failed ?? []) {
        if (loadRow(f)) continue;
        const k = failKey(j, f);
        if (!seen.has(k)) seen.set(k, new Set());
        seen.get(k).add(r.pr);
      }
    }
  }
  if (!seen.size) return none;
  // jobs: the runs this test failed in here; on: how a group names some of them.
  return (jobs, f, on = null) => {
    if (loadRow(f)) return '';
    const hit = jobs.filter((j) => seen.has(failKey(j, f)));
    if (!hit.length) return '';
    const prs = [...new Set(hit.flatMap((j) => [...seen.get(failKey(j, f))]))].sort((a, b) => b - a);
    const list = `${prs.slice(0, 3).map((n) => `#${n}`).join(', ')}${prs.length > 3 ? ` and ${prs.length - 3} more` : ''}`;
    const some = on && hit.length < jobs.length ? ` for ${on(hit).trim().slice(1, -1)}` : '';
    return `, also fails on ${plain(rec.base, 60)}${some} (${list})`;
  };
}

function entryText({ label, repo, pr, sha, rec, others }, names, now) {
  const name = `**${plain(label || repo, 60)} #${pr}**`;
  if (!rec) return `${name} at ${short(sha)}: CI has not started yet.`;
  const at = `${name} at ${short(rec.sha ?? sha)}`;
  if (rec.state === 'detecting') return `${at}: reading the workflows.`;
  if (rec.state === 'none') return `${at}: no PR CI. ${plain(rec.reason)}`;
  if (rec.state === 'not_run') return `${at}: CI did not run${rec.transient ? ' yet, it is tried again' : ''}: ${plain(rec.reason)}`;
  const jobs = rec.jobs ?? [];
  if (!jobs.length) return `${at}: no CI job.`;
  const n = (s) => jobs.filter((j) => j.status === s).length;
  const counts = [['passed', n('passed')], ['failed', n('failed')], ['running', n('running') + n('queued')], ['not run', n('not_run') + n('skipped')]].filter(([, k]) => k).map(([w, k]) => `${k} ${w}`).join(', ');
  return [`${at}: ${counts}`, ...jobLines(jobs, { names, onBase: baseMarks(rec, others, now) })].join('\n');
}

// entries: [{ label, repo, pr, sha, rec }], rec the CI record lib/ci.mjs keeps
// (null when CI has not started). gaveUp: CI did not finish in CI_WAIT_MS.
// { text, pending, releaseAt }: text is the whole section, markers included.
// now: the time it is rendered for. pending: CI still going, or a job's
// text is held until releaseAt (its file is kept, and the sweep edits the
// comment then).
export function ciBlock(entries, opts = {}) {
  // Fewer failing test names until it fits; the counts always stay.
  for (const names of [10, 3, 0]) {
    const out = render(entries, { ...opts, names });
    if (out.text.length <= CI_MAX) return out;
  }
  const out = render(entries, { ...opts, names: 0 });
  return { ...out, text: `${out.text.slice(0, CI_MAX - 200).replace(/\n[^\n]*$/, '')}\n\n_The rest is on the dashboard's CI tab._\n${CI_END}` };
}
function render(entries, { gaveUp = false, names = 10, now = Date.now() } = {}) {
  renderAt = now;
  const pending = ciInProgress(entries);
  const releaseAt = releaseOf(entries, now);
  const lines = [CI_START, '**CI**, in Miu\'s Sandbox CI on this server (GitHub Actions is not run)', ''];
  if (pending && !gaveUp) lines.push('_CI is still running. This comment is updated when it finishes._', '');
  if (pending && gaveUp) lines.push(`_CI did not finish within ${CI_WAIT_MS / 3600000} hours of this comment. The dashboard's CI tab shows where it stands._`, '');
  if (releaseAt !== null) lines.push(`_Some jobs' details are held until ${new Date(releaseAt).toISOString().slice(11, 16)} UTC, after the GitHub token Miu made for them was revoked. This comment is updated then._`, '');
  for (const e of entries) lines.push(entryText(e, names, now), '');
  lines.push(CI_END);
  return { text: lines.join('\n'), pending: (pending && !gaveUp) || releaseAt !== null, releaseAt };
}

// The members of a run, with each one's CI record: at the commit the run
// tested, else the pull request's newest (its head moved on). others(repo):
// the repo's other CI records (lib/ci.mjs readCiRecords), for the base mark;
// read only for a record with a failed job.
export function ciEntries(members, lookup, others = () => []) {
  return members.map((m) => {
    const rec = lookup(m.repo, m.pr, m.sha) ?? lookup(m.repo, m.pr) ?? null;
    return { label: m.label, repo: m.repo, pr: m.pr, sha: m.sha, rec, others: rec?.baseSha && (rec.jobs ?? []).some((j) => j.status === 'failed') ? others(m.repo) : [] };
  });
}

// The comment with its CI section put in (or replaced): before the footer,
// where the comment has one, else at the end. An empty text takes it out.
export function putCiBlock(body, text) {
  const s = String(body ?? '');
  const at = s.indexOf(CI_START), end = s.indexOf(CI_END, at);
  if (at !== -1 && end !== -1) return s.slice(0, at) + text + s.slice(end + CI_END.length);
  if (!text) return s;
  const foot = s.indexOf('\n<sub>Tested by Miu');
  return foot === -1 ? `${s}\n\n${text}` : `${s.slice(0, foot)}\n${text}\n${s.slice(foot)}`;
}

// What the dashboard needs to edit the comments later, written by whoever
// posted them (bin/qa-run, lib/postrun.mjs) when CI was still going:
// dir/<run>.json. comments: [{ repo, id, fallback }], fallback when it was
// posted without the App.
// One file per run; a comment is waited for by one file only, the newest (a
// rerun at the same commit edits the same comment).
export function savePending(dir, run, { members, comments = [], text, releaseAt = null, now = Date.now(), manual = false }) {
  if (!/^[\w.-]+$/.test(run) || (!manual && !comments.length)) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ids = new Set(comments.map((c) => `${c.repo}#${c.id}`));
  for (const f of fs.readdirSync(dir).filter((x) => /^[\w.-]+\.json$/.test(x) && x !== `${run}.json`)) {
    let p; try { p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!Array.isArray(p?.comments) || !p.comments.some((c) => ids.has(`${c.repo}#${c.id}`))) continue;
    p.comments = p.comments.filter((c) => !ids.has(`${c.repo}#${c.id}`));
    if (p.comments.length) writeAtomic(path.join(dir, f), p); else fs.rmSync(path.join(dir, f), { force: true });
  }
  writeAtomic(path.join(dir, `${run}.json`), { at: now, run, members, comments, last: text, releaseAt, ...(manual ? { manual } : {}) });
}
export const exactCi = (lookup) => (repo, pr, sha) => {
  const rec = sha && lookup(repo, pr, sha);
  return rec && rec.sha === sha ? rec : null;
};
// Never half a file: the sweep may read it at any moment.
function writeAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
export const commentId = (url) => Number(String(url ?? '').match(/#issuecomment-(\d+)$/)?.[1]) || null;

// Each waiting comment whose CI changed gets its section edited in place;
// once CI is done (or CI_WAIT_MS passed) its file goes. lookup(repo, pr,
// sha?) gives a CI record; others(repo) the repo's other records (the CI
// folder beside dir, as runs/.ci beside runs/.ci-comments). rest and
// collaborator stand in for GitHub in tests.
export async function sweepCiComments({ dir, lookup, others = (repo) => readCiRecords(path.join(path.dirname(dir), '.ci'), repo), rest = githubRest, collaborator = githubCollaborator, finishManual, now = Date.now(), log = () => {} }) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^[\w.-]+\.json$/.test(f)); } catch { return 0; }
  let edited = 0;
  for (const f of files) {
    const file = path.join(dir, f);
    let p; try { p = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { p = null; }
    if (!Array.isArray(p?.members) || !Array.isArray(p?.comments)) {
      // Not a file this writes (writeAtomic): kept a while in case, then gone.
      try { if (now - fs.statSync(file).mtimeMs > 10 * 60 * 1000) fs.rmSync(file, { force: true }); } catch { /* gone */ }
      continue;
    }
    if (p.manual) {
      if (!finishManual || p.run !== f.slice(0, -5)) continue;
      const entries = ciEntries(p.members, exactCi(lookup));
      const failed = entries.some(({ rec }) => rec?.jobs?.some((j) => j.status === 'failed'));
      const waiting = ciInProgress(entries);
      if (!failed && waiting && now - p.at < CI_WAIT_MS) continue;
      try {
        if (await finishManual(p.run, p.members, failed ? 'CI failed' : waiting ? 'CI did not finish within four hours' : null)) {
          // postRun may replace this file when the results are in but job text is still held.
          if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).manual) fs.rmSync(file, { force: true });
        }
      } catch (e) { log(`${f}: could not finish posting: ${String(e.message).split('\n')[0]}`); }
      continue;
    }
    // Text held until a time still ahead: the file stays, whatever else.
    const held = Number.isFinite(p.releaseAt) && p.releaseAt > now;
    // Long past its wait (a comment that cannot be edited, kept failing): given up,
    // counted from the release when text was held, so the sweep after it still edits it in.
    const since = Number.isFinite(p.releaseAt) ? Math.max(p.at ?? 0, p.releaseAt) : (p.at ?? 0);
    if (now - since > 2 * CI_WAIT_MS && !held) { log(`${f}: given up`); fs.rmSync(file, { force: true }); continue; }
    const entries = ciEntries(p.members, lookup, others);
    const gaveUp = now - (p.at ?? 0) > CI_WAIT_MS;
    const { text, pending, releaseAt } = ciBlock(entries, { gaveUp, now });
    if (pending && text === p.last) { if (releaseAt !== p.releaseAt) { p.releaseAt = releaseAt; writeAtomic(file, p); } continue; }
    const collab = collaborator();
    let failed = false;
    for (const c of p.comments) {
      if (c.done || !/^[\w.-]+\/[\w.-]+$/.test(c.repo ?? '') || !Number.isInteger(c.id)) continue;
      try {
        const got = await rest('GET', `repos/${c.repo}/issues/comments/${c.id}`, { fallback: !!c.fallback });
        const body = String(got?.body ?? '');
        // A later round folded it, or a person took the section out: left alone.
        if (/<!-- [\w-]+-superseded -->/.test(body) || !body.includes(CI_START)) { c.done = true; continue; }
        const next = putCiBlock(body, text);
        if (next === body) continue;
        // Only a comment's author can edit it: the collaborator when it posted it.
        const asCollab = collab && got?.user?.login && got.user.login.toLowerCase() === collab.login.toLowerCase();
        await rest('PATCH', `repos/${c.repo}/issues/comments/${c.id}`, { body: { body: next }, ...(asCollab ? { token: collab.token } : { fallback: !!c.fallback }) });
        edited++;
        log(`${c.repo} comment ${c.id}: CI section ${pending ? 'updated' : 'final'}`);
      } catch (e) {
        // Deleted, or no longer ours to edit: nothing to wait for.
        if (/HTTP (404|410)\b/.test(String(e.message))) { c.done = true; log(`${c.repo} comment ${c.id}: gone`); continue; }
        failed = true; log(`${c.repo} comment ${c.id}: not updated: ${String(e.message).split('\n')[0]}`);
      }
    }
    // A failed edit is tried again on the next sweep, with the same text.
    if (!failed) p.last = text;
    // The last release stays the basis of the give-up time until an edit went through.
    if (!failed || releaseAt !== null) p.releaseAt = releaseAt;
    if (!pending && !failed && !held) fs.rmSync(file, { force: true });
    else writeAtomic(file, p);
  }
  return edited;
}
