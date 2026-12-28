// Post a finished run to its pull request: the short report with the full
// report folded under it, the commit status, and the QA labels. Used by
// bin/qa-dashboard for its "Post to PR" button and `miu-queue post`: manual
// and dry runs post nothing by themselves.
//
// If the pull request has moved on since the tested commit, the comment says
// so and the labels say "Needs Re-Test" instead of a merge recommendation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, loadLedger, forMember } from './report.mjs';
import { withAppToken } from './ghapp.mjs';
import { publishFullReport, postMember, noteLocalImages, ciTargets } from './publish.mjs';
import { uploadImage, uploadToken, isAttachment, NO_TOKEN } from './attachments.mjs';
import { readCiRecord, readCiRecords } from './ci.mjs';
import { ciBlock, ciEntries, savePending } from './cicomment.mjs';

// agent-notes credentials: the environment, or the agent-notes MCP entry in
// the user's Claude config (read, never printed).
function agentNotesEnv() {
  if (process.env.AGENT_NOTES_MCP_URL && process.env.AGENT_NOTES_TOKEN) return;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    let found = null;
    (function walk(o) { if (!o || typeof o !== 'object' || found) return; for (const [k, v] of Object.entries(o)) { if (k === 'agent-notes' && v?.url) { found = v; return; } walk(v); } })(cfg);
    const auth = found?.headers?.Authorization ?? found?.headers?.authorization;
    if (found && auth) { process.env.AGENT_NOTES_MCP_URL = found.url; process.env.AGENT_NOTES_TOKEN = auth.replace(/^Bearer\s+/i, ''); }
  } catch { /* no agent-notes: the report goes inline only */ }
}

// GitHub writes go out as the Miu App when it is installed. ready: called once
// everything is prepared, right before the first comment; it throws to stop the
// post (uploads take minutes, and a push or a new run can come in between).
// guard(member, moved): the same for one pull request, right before its own
// comment (postMember). only: the keys to post, for a run that is already on
// GitHub for the rest of its pair; those keep what posted.json says of them.
export async function postRun(runDir, { log = () => {}, ready = async () => {}, guard = null, only = null } = {}) {
  const meta = path.join(runDir, 'qa-run.json');
  if (fs.existsSync(meta) && JSON.parse(fs.readFileSync(meta, 'utf8')).githubApp) {
    throw new Error('This CLI run can only publish through its GitHub App.');
  }
  return withAppToken((asApp) => post(runDir, log, asApp, { ready, guard, only }), log);
}

async function post(runDir, log, asApp, { ready, guard, only }) {
  const pr = JSON.parse(fs.readFileSync(path.join(runDir, 'context/pr.json'), 'utf8'));
  const repo = pr.url.split('/').slice(3, 5).join('/');
  // What the run wrote is what gets posted: re-rendering would drop what
  // qa-run added after the agent (model, infra problems, method notes).
  const saved = JSON.parse(fs.readFileSync(path.join(runDir, 'verdict.json'), 'utf8'));
  const { verdict, round = 1 } = saved;
  const none = (v) => v === 'inconclusive' || v === 'no_result';
  if (none(verdict) && !saved.members?.some((m) => !none(m.verdict))) throw new Error('This run has no result to post.');
  // A paired run posts to every PR of the pair, each with its own comment and verdict.
  const members = saved.members ?? [{ key: `${repo}#${pr.number}`, repo, pr: pr.number, sha: pr.headRefOid, round, verdict, comment: 'comment.md' }];
  const ciMembers = members.map((m) => ({ label: m.label ?? m.repo.split('/')[1], repo: m.repo, pr: m.pr, sha: m.sha }));
  const ciDir = path.join(path.dirname(runDir), '.ci');
  const lookup = (r, n, h) => readCiRecord(ciDir, r, n, h);
  // CI starts only on request: a pull request nobody asked it for has no CI
  // section, rather than one that says CI is still running.
  const ci = ciEntries(ciMembers, lookup, (r) => readCiRecords(ciDir, r)).filter(({ rec }) => rec);
  const ciNow = ci.length ? ciBlock(ci) : { text: null, pending: false };
  let fullMd = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
  let comments = members.map((m) => fs.readFileSync(path.join(runDir, m.comment), 'utf8'));
  // A dry run keeps its screenshots on this machine; posting puts the ones the
  // report shows on GitHub now and points the report at them.
  const local = /\]\(((?!https?:)[^)\s]*\.(?:png|jpe?g|webp|gif))\)/gi;
  const refs = new Set([...(fullMd + '\n' + comments.join('\n')).matchAll(local)].map((m) => m[1]));
  if (refs.size) {
    // Nothing about an image stops the post: one not saved, one that fails to
    // upload, or no token for it at all becomes a note in its place.
    const known = (() => { try { return JSON.parse(fs.readFileSync(path.join(runDir, 'screenshots.json'), 'utf8')); } catch { return {}; } })();
    // One uploaded elsewhere (Cloudinary, before 2026-12-25) is uploaded again.
    for (const [f, u] of Object.entries(known)) if (!isAttachment(u)) delete known[f];
    const why = new Map();
    for (const ref of refs) {
      const file = path.basename(ref);
      if (known[file]) continue;
      const onDisk = path.join(runDir, 'evidence', file);
      if (!fs.existsSync(onDisk)) { why.set(file, 'it was not saved during the run'); continue; }
      if (!uploadToken()) { why.set(file, NO_TOKEN); continue; }
      try { known[file] = await uploadImage(onDisk, repo); } catch (e) { why.set(file, 'the upload failed'); log(`screenshot ${file}: ${e.message}`); }
    }
    try { fs.writeFileSync(path.join(runDir, 'screenshots.json'), JSON.stringify(known, null, 2)); } catch { /* disk full: links still swap */ }
    const swap = (t) => noteLocalImages(t.replace(/\]\(((?!https?:)[^)\s]*\.(?:png|jpe?g|webp|gif))\)/gi, (all, ref) => (known[path.basename(ref)] ? `](${known[path.basename(ref)]})` : all)), (f) => why.get(f) ?? 'not uploaded');
    fullMd = swap(fullMd);
    comments = comments.map(swap);
    log(`screenshots: ${refs.size - why.size} on GitHub${why.size ? `, ${why.size} left out (${[...why.keys()].join(', ')})` : ''}`);
  }
  // Baselines decide the AI Reproduced / AI Not Reproduced labels.
  const { results } = validate(JSON.parse(fs.readFileSync(path.join(runDir, 'results.json'), 'utf8')), loadLedger(runDir), runDir, { uploaded: true });
  const match = (ref) => { const n = Number(String(ref ?? '').match(/(\d+)\s*$/)?.[1]); const hits = members.filter((m) => m.pr === n); return hits.length === 1 ? hits[0].key : hits.sort((x, y) => y.repo.length - x.repo.length).find((m) => String(ref).toLowerCase().includes(m.repo.split('/')[1]))?.key ?? null; };

  agentNotesEnv();
  let note = null;
  try { note = await publishFullReport({ title: `QA ${repo}#${pr.number} round ${round}`, markdown: fullMd }); } catch (e) { log(`full report not published to agent-notes: ${e.message}`); }
  await ready();
  const file = path.join(runDir, 'posted.json');
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const earlier = only ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  // Every pull request the result goes to, failed until it went through.
  const out = members.filter((m) => !m.read_only).map((m) => (earlier.members ?? [{ key: m.key, ...earlier }]).find((x) => same(x.key, m.key) && x.verdict)
    ?? { key: m.key, repo: m.repo, pr: m.pr, verdict: m.verdict, tested: m.sha, failed: true });
  // Saved after each one, so a retry after a failure or a restart knows what is left.
  let posted = null;
  const record = () => {
    const mine = out.find((m) => m.url);
    if (!mine) return;
    posted = { url: mine.url, at: new Date().toISOString(), as: asApp ? 'Miu App' : 'local gh login', verdict: mine.verdict, labels: mine.labels, stale: mine.stale, tested: mine.tested, now: mine.now, report: note?.url ?? null, ...(mine.failed ? { failed: true } : {}), ...(saved.members ? { members: out } : {}) };
    fs.writeFileSync(file, JSON.stringify(posted, null, 2));
  };
  for (const [i, m] of members.entries()) {
    // A settled partner was tested as code only (bin/qa-run): nothing goes to it.
    if (m.read_only) { log(`${m.key}: settled partner, nothing posted`); continue; }
    if (only && !only.some((k) => same(k, m.key))) continue;
    const comment = comments[i].replace(/^Full report: .*$/m, note?.url ? `Full report: ${note.url}` : 'Full report: below.');
    const r = await postMember({ repo: m.repo, pr: m.pr, sha: m.sha, round: m.round ?? round, comment, fullMd, note, verdict: m.verdict, results: saved.members ? forMember(results, m.key, match) : results, before: null, ci: ciNow.text, guard: guard && ((moved) => guard(m, moved)), log });
    const at = out.findIndex((x) => same(x.key, m.key));
    out[at] = r.refused ? { ...out[at], failed: true, refused: r.refused }
      : { key: m.key, repo: m.repo, pr: m.pr, url: r.url, verdict: m.verdict, stale: r.stale, tested: m.sha, now: r.now, labels: r.labels, ...(r.failed ? { failed: true } : {}) };
    record();
  }
  if (ciNow.pending) {
    try { savePending(path.join(path.dirname(runDir), '.ci-comments'), path.basename(runDir), { members: ci.map(({ label, repo: r, pr: n, sha }) => ({ label, repo: r, pr: n, sha })), text: ciNow.text, releaseAt: ciNow.releaseAt, comments: ciTargets(out, !asApp) }); }
    catch (e) { log(`ci: the comments' CI section will not be updated: ${e.message}`); }
  }
  if (!posted) throw new Error(out.find((m) => m.refused)?.refused ?? 'The comment was not posted; see the log.');
  return posted;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const dir of process.argv.slice(2)) {
    try { console.log(JSON.stringify(await postRun(path.resolve(dir), { log: console.error }))); }
    catch (e) { console.error(`${dir}: ${e.message}`); process.exitCode = 1; }
  }
}
