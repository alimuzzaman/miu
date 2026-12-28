// Publishing for a finished run. Everything that writes outside the runner
// lives here and runs after the agent has exited, with tokens the agent never
// saw (bin/qa-run strips them from the agent's environment).
import fs from 'node:fs';
import path from 'node:path';
import { prBasic, rest, restAll, validRepo } from './github.mjs';
import { collaborator } from './ghuser.mjs';
import { uploadImage } from './attachments.mjs';
import { project } from './project.mjs';
import { DEFAULT_LABELS, labelNames } from './labels.mjs';
import { putCiBlock, CI_MAX } from './cicomment.mjs';

// An image a report shows that has no public address (not saved, not
// uploaded, no token for it) becomes a note in its place, so a post never fails
// over an image. why(file) gives the reason for each one.
const LOCAL_IMG = /!?\[([^\]]*)\]\(((?!https?:)[^)\s]*\.(?:png|jpe?g|webp|gif))\)/gi;
export function noteLocalImages(text, why) {
  return text.replace(LOCAL_IMG, (all, alt, ref) => `_(screenshot ${path.basename(ref)} not attached: ${why(path.basename(ref))}${alt ? `; ${alt}` : ''})_`);
}

// Replace evidence ids used as images (before/after tables) with their GitHub URLs.
// Without an upload the cell says where to find the file instead.
// upload false (a dry run): the image stays here as evidence/<file>, which
// posting later uploads (lib/postrun.mjs).
export async function resolveImages(results, runDir, ledger, repo, { upload = true } = {}) {
  const cache = new Map();
  const resolve = async (ref) => {
    if (!ref || /^https?:\/\//.test(ref)) return ref;
    if (cache.has(ref)) return cache.get(ref);
    const row = ledger.get(ref);
    const file = row ? path.join(runDir, 'evidence', row.file) : path.join(runDir, ref);
    let url = null;
    if (upload && fs.existsSync(file)) {
      try { url = await uploadImage(file, repo); } catch (e) { console.error(String(e)); }
    }
    const out = url ?? (row && fs.existsSync(file) ? `evidence/${row.file}` : `${ref}`);
    cache.set(ref, out);
    return out;
  };
  for (const i of results.issues ?? []) {
    if (i.before_after?.images) i.before_after.images = await Promise.all(i.before_after.images.map(resolve));
  }
  return results;
}

// ---- agent-notes over MCP streamable HTTP (full reports).
async function mcpCall(endpoint, token, tool, args) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };
  const post = async (body, session) => {
    const res = await fetch(endpoint, { method: 'POST', headers: session ? { ...headers, 'Mcp-Session-Id': session } : headers, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`agent-notes ${body.method}: HTTP ${res.status} ${text.slice(0, 300)}`);
    const json = text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).pop();
    return { session: res.headers.get('mcp-session-id') ?? session, msg: json ? JSON.parse(json) : null };
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'miu', version: '1' } } });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, init.session).catch(() => {});
  const { msg } = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, init.session);
  if (msg?.error) throw new Error(`agent-notes ${tool}: ${msg.error.message}`);
  const text = (msg?.result?.content ?? []).map((c) => c.text).join('\n');
  if (msg?.result?.isError) throw new Error(`agent-notes ${tool}: ${text}`);
  return text;
}

export async function publishFullReport({ title, markdown, slug }) {
  const endpoint = process.env.AGENT_NOTES_MCP_URL;
  const token = process.env.AGENT_NOTES_TOKEN;
  if (!endpoint || !token) return null;
  const text = slug
    ? await mcpCall(endpoint, token, 'update_note', { slug, title, content: markdown })
    : await mcpCall(endpoint, token, 'create_note', { title, content: markdown });
  const url = text.match(/https?:\/\/\S+\/n\/[A-Za-z0-9_-]+/)?.[0];
  if (!url && slug) return { url: `${new URL(endpoint).origin}/n/${slug}`, slug };
  if (!url) throw new Error(`agent-notes returned no URL: ${text.slice(0, 200)}`);
  return { url, slug: url.split('/n/')[1] };
}

// ---- GitHub (comment + commit status), through lib/github.mjs: the Miu App's
// token when it is installed, with retries on network hiccups.
// Miu finds its own comments by this marker (project.json `marker`).
const M = project().marker;
const MARKER = (pr) => `<!-- ${M} pr=${pr} -->`;
const num = (n) => { const v = Number(n); if (!Number.isInteger(v) || v < 1) throw new Error('not a PR number'); return v; };
const repoOk = (r) => { if (!validRepo(r)) throw new Error('not a repo name'); return r; };

// Miu's reports on a PR: issue comments, and reviews (kind 'review') on
// pull requests someone else opened.
export async function previousRuns(repo, pr) {
  const [comments, reviews] = await Promise.all([
    restAll(`repos/${repoOk(repo)}/issues/${num(pr)}/comments`),
    restAll(`repos/${repoOk(repo)}/pulls/${num(pr)}/reviews`),
  ]);
  const all = [...comments.map((c) => ({ ...c, kind: 'comment' })), ...reviews.map((c) => ({ ...c, kind: 'review' }))];
  // Miu's own metadata is the last of the report: an earlier match is text the report quotes.
  const last = (body, re) => [...body.matchAll(new RegExp(re, 'g'))].pop()?.[1];
  return all.filter((c) => (c.body ?? '').includes(MARKER(pr))).map((c) => ({
    id: c.id, kind: c.kind, body: c.body, html_url: c.html_url, author: c.user?.login ?? null,
    sha: last(c.body, `<!-- ${M}-sha=([0-9a-f]+) -->`),
    round: Number(last(c.body, `<!-- ${M}-round=(\\d+) -->`) ?? 1),
    noteSlug: last(c.body, `<!-- ${M}-note=([A-Za-z0-9_-]+) -->`),
  }));
}

// Edit one of Miu's reports in place, comment or review.
function editReport(repo, pr, c, body, as) {
  return c.kind === 'review'
    ? rest('PUT', `repos/${repo}/pulls/${num(pr)}/reviews/${c.id}`, { body: { body }, ...as })
    : rest('PATCH', `repos/${repo}/issues/comments/${c.id}`, { body: { body }, ...as });
}

// Where a report lives, from its URL: a review (#pullrequestreview-ID) or a
// comment (#issuecomment-ID). For the dashboard's Confirm / Not a bug edits.
export function reportRef(url) {
  const m = String(url ?? '').match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)#(pullrequestreview|issuecomment)-(\d+)/);
  return m ? { repo: m[1], pr: Number(m[2]), kind: m[3] === 'pullrequestreview' ? 'review' : 'comment', id: Number(m[4]) } : null;
}
// The posted reports whose CI section may change later, for savePending
// (lib/cicomment.mjs): a review is read and edited by its pull request too.
export const ciTargets = (posted, fallback = false) => posted.flatMap((x) => {
  const ref = reportRef(x.url);
  return ref ? [{ repo: x.repo ?? ref.repo, id: ref.id, fallback, ...(ref.kind === 'review' ? { kind: 'review', pr: ref.pr } : {}) }] : [];
});
export async function readReport(ref, opts = {}) {
  const r = ref.kind === 'review'
    ? await rest('GET', `repos/${ref.repo}/pulls/${ref.pr}/reviews/${ref.id}`, opts)
    : await rest('GET', `repos/${ref.repo}/issues/comments/${ref.id}`, opts);
  return r.body ?? '';
}
export const writeReport = (ref, body, opts = {}) => editReport(ref.repo, ref.pr, ref, body, opts);

// One report per round, as the team does it. A rerun at the same sha edits
// that round's report; a new sha posts a new one and folds the old one.
// On a pull request someone else opened the report is a review (event
// COMMENT: it neither approves nor blocks the merge, people still decide);
// on the poster's own one it stays a comment, and so it does for a run posted
// without labels (appAuthor), which only ever touches the App's own comments.
export async function postComment({ repo, pr, sha, round, body, noteSlug, appAuthor }) {
  const meta = `${MARKER(pr)}\n<!-- ${M}-sha=${sha} -->\n<!-- ${M}-round=${round} -->${noteSlug ? `\n<!-- ${M}-note=${noteSlug} -->` : ''}`;
  const full = `${body}\n\n${meta}\n`;
  const prior = (await previousRuns(repo, pr)).filter((c) => !appAuthor || c.author === appAuthor);
  // With a collaborator connected, a new report goes out as that person, with
  // the App's badge (lib/ghuser.mjs). Only a report's author can edit it, so
  // each earlier one is edited by whoever wrote it.
  const collab = appAuthor ? null : collaborator();
  const editAs = (c) => (collab && c.author && c.author.toLowerCase() === collab.login.toLowerCase() ? { token: collab.token } : {});
  const same = prior.find((c) => c.sha === sha);
  if (same) {
    await editReport(repo, pr, same, full, editAs(same));
    return same.html_url;
  }
  for (const old of prior.filter((c) => !c.body.includes(`<!-- ${M}-superseded -->`))) {
    const folded = `<details><summary>Round ${old.round} at \`${(old.sha ?? '').slice(0, 7)}\`, superseded by round ${round}</summary>\n\n${old.body}\n\n</details>\n<!-- ${M}-superseded -->`;
    await editReport(repo, pr, old, folded, editAs(old));
  }
  const as = collab ? { token: collab.token } : {};
  const author = appAuthor ? null : (await rest('GET', `repos/${repo}/pulls/${num(pr)}`)).user?.login ?? null;
  const own = !!appAuthor || !!(collab && author && author.toLowerCase() === collab.login.toLowerCase());
  if (!own) {
    try {
      const out = await rest('POST', `repos/${repo}/pulls/${num(pr)}/reviews`, { body: { body: full, event: 'COMMENT', commit_id: sha }, ...as });
      return out.html_url;
    } catch (e) {
      // A commit gone from the PR (a force push mid-run) refuses commit_id;
      // the review then sits on the current head.
      if (!/commit_id|422/i.test(String(e.message))) throw e;
      const out = await rest('POST', `repos/${repo}/pulls/${num(pr)}/reviews`, { body: { body: full, event: 'COMMENT' }, ...as });
      return out.html_url;
    }
  }
  const out = await rest('POST', `repos/${repo}/issues/${num(pr)}/comments`, { body: { body: full }, ...as });
  if (appAuthor && out.user?.login !== appAuthor) throw new Error('GitHub returned an unexpected comment author.');
  return out.html_url;
}

const STATUS = {
  ok: ['success', 'Found OK'],
  partial: ['failure', 'Found partially OK'],
  not_ok: ['failure', 'Found NOT OK'],
  no_result: ['error', 'No result yet, the run is repeated'],
  inconclusive: ['error', 'No result, the run is repeated'],
  already_fixed: ['failure', 'Already fixed on dev by another change'],
  pending: ['pending', 'Test running in a real environment'],
};

export async function setStatus({ repo, sha, verdict, url }) {
  const [state, description] = STATUS[verdict];
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error('not a commit sha');
  await rest('POST', `repos/${repoOk(repo)}/statuses/${sha}`, { body: { state, context: 'Miu', description, ...(url ? { target_url: url } : {}) } });
}

// ---- PR labels: the team's QA workflow labels, the same in all three repos.
// The names by role come from Settings (lib/labels.mjs); setLabelNames() swaps
// them in, so every importer of LABELS sees the current ones.
export const LABELS = {
  ...DEFAULT_LABELS,
  reproduced: 'AI Reproduced',
  notReproduced: 'AI Not Reproduced',
  already: 'Already In Dev',
  // A confirmed breach of the business rules ("Fits the product" in the report).
  against: 'Against Product',
};
export function setLabelNames(saved) { Object.assign(LABELS, labelNames(saved)); }
// Only an explicit test request can replace a human approval.
const miuResults = () => [LABELS.miuOk, LABELS.miuBugs, LABELS.reproduced, LABELS.notReproduced, LABELS.against];

export async function getLabels(repo, pr) {
  return (await restAll(`repos/${repoOk(repo)}/issues/${num(pr)}/labels`)).map((l) => l.name);
}

export async function setLabels(repo, pr, { add = [], remove = [] }) {
  const have = new Set(await getLabels(repo, pr));
  for (const name of remove) {
    if (have.has(name)) await rest('DELETE', `repos/${repo}/issues/${num(pr)}/labels/${encodeURIComponent(name)}`);
  }
  const missing = add.filter((n) => !have.has(n) || remove.includes(n));
  if (missing.length) await rest('POST', `repos/${repo}/issues/${num(pr)}/labels`, { body: { labels: missing } });
  return getLabels(repo, pr);
}

// A partner PR that a person has already given a result, or that a run or a
// person is testing now, is settled. A run that pulls it in as a partner tests
// its code but writes nothing to it: no status, no labels, no comment. Only a
// test of that PR itself, asked for on that PR, may replace a person's result.
export function partnerSettled(labels) {
  const have = new Set(labels ?? []);
  return [...LABELS.humanOk, ...LABELS.humanBugs, LABELS.ongoing].some((l) => have.has(l));
}

export async function markSettledPartners(members, { noLabels, log }) {
  if (noLabels) return;
  for (const m of members.slice(1)) {
    try { m.readOnly = partnerSettled(await getLabels(m.repo, m.pr)); }
    catch (e) { m.readOnly = true; log(`labels not read on ${m.key}, so the run leaves it alone:`, e.message.split('\n')[0]); }
    if (m.readOnly) log(`${m.key}: has a person's result or a test running, so this run tests its code and writes nothing to it`);
  }
}

// Labels when a test starts: waiting and old results out, "Test Ongoing" in.
export function startLabels(automaticRun = false) {
  const remove = [...LABELS.request, LABELS.retest, ...miuResults(), ...LABELS.humanBugs, 'Needs Rebase', LABELS.already];
  if (!automaticRun) remove.push(...LABELS.humanOk);
  return { add: [LABELS.ongoing], remove };
}

// Labels when a test ends. A run with no result claims nothing: the labels the
// PR had before go back.
export function endLabels(verdict, results, before) {
  if (verdict === 'no_result' || verdict === 'inconclusive') return { add: before.filter((l) => l !== LABELS.ongoing), remove: [LABELS.ongoing] };
  if (verdict === 'already_fixed') return { add: [LABELS.already, LABELS.tested, LABELS.notReproduced], remove: [LABELS.ongoing, LABELS.miuOk, LABELS.miuBugs, LABELS.reproduced] };
  const base = (results.criteria ?? []).map((c) => c.baseline?.status);
  const add = [verdict === 'ok' ? LABELS.miuOk : LABELS.miuBugs, LABELS.tested];
  if (base.includes('reproduced')) add.push(LABELS.reproduced);
  if (base.includes('not_reproduced')) add.push(LABELS.notReproduced);
  if ((results.issues ?? []).some((i) => i.kind === 'business' && !i.unconfirmed && !i.waived && !i.already_on_dev)) add.push(LABELS.against);
  return { add, remove: [LABELS.ongoing, ...miuResults().filter((l) => !add.includes(l))] };
}

// The PR's head now, and whether the run tested it. A commit pushed during
// the run makes the result about older code.
export async function headMoved(repo, pr, testedSha) {
  const now = (await prBasic(repoOk(repo), num(pr))).headRefOid;
  return { now, stale: now !== testedSha };
}

export const staleNote = (tested, now) => `> Tested at \`${tested.slice(0, 7)}\`. The pull request has newer commits (\`${now.slice(0, 7)}\`) that this run did not test, so it needs another test before merging.\n`;

// Labels at the end of a run. When the head moved, the result is no merge
// signal: Miu's result labels come off and the comment's stale note says the
// new commits need a test. Miu never asks for that test itself: a request or
// retest label goes on only from a person, and one a developer set stays.
export function finalLabels({ verdict, results, before, stale }) {
  if (!stale) return endLabels(verdict, results, before);
  return { add: [LABELS.tested], remove: [LABELS.ongoing, ...miuResults()] };
}

// The PR comment: the short report, then the full report folded under it.
// GitHub stops at 65,536 characters; the evidence ledger table goes first.
// room: what a later edit may add (the CI section, lib/cicomment.mjs CI_MAX).
export function commentWithFullReport(comment, fullMd, fullUrl, room = 0) {
  const LIMIT = 64000 - room;
  const wrap = (md) => `${comment}\n\n<details>\n<summary><b>Full report</b></summary>\n\n${md}\n\n</details>`;
  let md = fullMd;
  if (wrap(md).length > LIMIT) md = md.replace(/<details>\s*<summary><b>Evidence ledger[\s\S]*?<\/details>/, `_The evidence ledger is in the run folder${fullUrl ? ` and at ${fullUrl}` : ''}._`);
  if (wrap(md).length > LIMIT) {
    const room = LIMIT - comment.length - 400;
    md = md.slice(0, room).replace(/\n[^\n]*$/, '') + `\n\n_The report was cut here to fit a GitHub comment.${fullUrl ? ` The rest is at ${fullUrl}.` : ''}_`;
    // A cut can leave a <details> open; close what is open so the comment renders.
    const open = (md.match(/<details/g) ?? []).length - (md.match(/<\/details>/g) ?? []).length;
    md += '\n</details>'.repeat(Math.max(0, open));
  }
  return wrap(md);
}

// A queue pick is manual even if the entry already had a request label or
// launch options. A fresh queue entry has by: 'person'. The dashboard's
// direct start has launch options that include the person's posting choice.
export const manualStart = (entry) => entry?.by === 'person' && (entry.manual === true || (!entry.launch && !entry.label));

// What makes a run's result one with failures: a NOT OK verdict, a failed
// claim, a confirmed major or blocker, or a CI job that failed. results: the
// whole run's; ci: lib/cicomment.mjs ciEntries. Words for the run log.
export function failuresOf({ verdict, results, ci = [] }) {
  const out = [];
  if (verdict === 'not_ok' || verdict === 'partial') out.push(`verdict ${verdict}`);
  const failed = (results?.criteria ?? []).filter((c) => !c.waived_with && !c.already_on_dev_with && Object.values(c.results ?? {}).some((v) => v.status === 'fail')).length;
  if (failed) out.push(`${failed} failed claim${failed === 1 ? '' : 's'}`);
  const issues = (results?.issues ?? []).filter((i) => !i.unconfirmed && !i.waived && !i.already_on_dev && (i.severity === 'blocker' || i.severity === 'major')).length;
  if (issues) out.push(`${issues} confirmed blocker or major issue${issues === 1 ? '' : 's'}`);
  const jobs = ci.flatMap((e) => (e.rec?.jobs ?? []).filter((j) => j.status === 'failed').map(() => `${e.label ?? e.repo} #${e.pr}`));
  if (jobs.length) out.push(`${jobs.length} failed CI job${jobs.length === 1 ? '' : 's'} (${[...new Set(jobs)].join(', ')})`);
  return out;
}

// One PR of a finished run: comment, commit status, labels. Each step runs on
// its own, so one failure does not stop the rest, and the labels always come
// off "Test Ongoing". before: the labels it had when the test started (null
// for a dry run posted later: then what is on it now). An inconclusive result
// is not posted, and the PR gets its labels back.
// ci: the run's CI section (lib/cicomment.mjs ciBlock), put in the comment.
// guard(moved): a post that goes out only while its result is current. It gets
// the head as just read (undefined: not readable), and what it throws stops
// this PR before anything is written.
export async function postMember({ repo, pr, sha, round, comment, fullMd, note, verdict, results, before = null, ci = null, appAuthor, guard = null, log = () => {} }) {
  let failed = false;
  const step = async (name, fn) => { try { return await fn(); } catch (e) { failed = true; log(`${repo}#${pr} ${name} failed: ${String(e.message).split('\n')[0]}`); return undefined; } };
  const moved = await step('head check', () => headMoved(repo, pr, sha));
  const stale = !!moved?.stale, now = moved?.now ?? sha;
  if (guard) { try { guard(moved); } catch (e) { log(e.message); return { stale, now, failed: true, refused: e.message }; } }
  let url;
  if (verdict !== 'no_result' && verdict !== 'inconclusive') {
    let c = note?.url ? comment.replace(/^Full report: .*$/m, `Full report: ${note.url}`) : comment;
    if (stale) c = c.replace(/^(## [^\n]+\n)/, `$1\n${staleNote(sha, now)}`);
    if (ci) c = putCiBlock(c, ci);
    url = await step('comment', () => postComment({ repo, pr, sha, round, body: commentWithFullReport(c, fullMd, note?.url, ci ? CI_MAX : 0), noteSlug: note?.slug, appAuthor }));
    if (url) await step('status', () => setStatus({ repo, sha, verdict, url }));
  }
  if (appAuthor) return { url, stale, now, failed };
  const labels = await step('labels', async () => {
    const current = await getLabels(repo, pr);
    const had = before ?? current;
    const change = url ? finalLabels({ verdict, results, before: had, stale })
      : { add: had.filter((l) => l !== LABELS.ongoing), remove: [LABELS.ongoing] };
    // A dry run never ran the start-of-test step that takes the waiting labels off.
    if (url && !before && !stale) change.remove.push(...LABELS.request, LABELS.retest);
    return setLabels(repo, pr, change);
  });
  return { url, stale, now, labels, failed };
}
