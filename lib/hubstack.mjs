// The two Hubs a Hub PR's run tests on, when the Hub's profile says
// `stack: { kind: "full" }` (docs/profiles.md): Sandbox stacks on this server
// instead of Hubs on the QA machine.
//
//   pr   the PR's own stack, pr-hub-<n> (lib/prstacks.mjs), at the PR's head
//   dev  pr-hub-base, the whole stack at dev: the "before"
//
// The dashboard makes and follows the stacks (lib/prstackctl.mjs); a run only
// waits until each has applied the commit it must test, then signs the QA
// agent in (bin/qa-hub-signin) and writes context/hubs.json. The sign-in
// states are files in <run>/private/, readable by Miu and the agent account
// only, and deleted when the run ends (dropSessions). Each stack's WordPress
// gets a wp-admin session too (lib/wpsession.mjs), ended at the run's end.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BASE, ZONE, urls, describe, RESUMABLE, pauseVerdict, pauseNote } from './prstacks.mjs';
import { fromStatus, followOf } from './prstackctl.mjs';
import { EMAIL as STAFF_EMAIL, APP_EMAIL } from './hubsignin.mjs';
import { startWpSession, endWpSessions, SESSIONS_FILE, REDACT_FILE } from './wpsession.mjs';

const lastJson = (text) => {
  for (const line of String(text ?? '').trim().split('\n').reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* not this line */ }
  }
  return null;
};

// role -> commit each side must have applied. The pr side: the PR's head for its
// own role and each partner's head for theirs. The dev side: whatever dev is.
export function expectedHeads({ selfRole, sha, partners = {} }) {
  const want = { [selfRole]: sha };
  for (const [role, p] of Object.entries(partners)) if (p?.headRefOid) want[role] = p.headRefOid;
  return want;
}

// The stack a run's pr side is: the Hub PR's.
export const prStackName = ({ selfRole, pr, partners = {} }) => `pr-hub-${selfRole === 'hub' ? pr : partners.hub?.number}`;

// A run that resumed a paused follow (lib/prstacks.mjs RESUMABLE) waits
// this long for a status read that answers and shows it going again. Status
// errors after a pause never fall back to the whole timeout.
export const PAUSE_GRACE_MS = 12 * 60 * 1000;

// Wait until `name` has applied `want` (role -> sha; {} = anything applied).
// Resolves { ok, applied, why }. A failed build of exactly these heads ends the wait.
// So does a paused follow, which builds nothing (Hub #373, 2026-11-30: 45
// minutes on one), even at the heads asked for: it is resumed once when
// pauseVerdict allows, and the wait then ends by PAUSE_GRACE_MS unless a
// status read clears the pause; any other pause ends the wait at once with
// pauseNote's remedy (the queue parks on it: lib/queuectl.mjs stackBlocked)
// and { paused: { name, reason, code } }.
// Nothing here removes, takes down or adds a stack.
// Every worker call and sleep is held to the time left.
// planned: the dashboard's entry for the stack (runs/.stacks.json), or null.
export async function waitApplied({ run, name, want, planned = null, timeoutMs = 45 * 60 * 1000, everyMs = 60 * 1000, pauseGraceMs = PAUSE_GRACE_MS, now = Date.now, sleep, log = () => {} }) {
  // No stack is coming: say so now rather than hold the run lock for the whole wait.
  if (planned && ['refused', 'failed', 'removing', 'removed'].includes(planned.state)) return { ok: false, applied: null, why: `no test stack: ${describe(planned)}` };
  const until = now() + timeoutMs;
  // Set when a pause is seen; only a status read that answers, with the follow not paused, clears it.
  let pauseUntil = null;
  let resumed = false;
  let last = 'no status yet';
  const end = () => Math.min(until, pauseUntil ?? Infinity);
  const call = (args) => run(args, { timeoutMs: Math.max(1000, end() - now()) });
  const blocked = (reason, code, why, applied = null) => ({ ok: false, applied, why: pauseNote(name, reason, why), paused: { name, reason: reason ?? null, code } });
  for (;;) {
    const r = await call(['status', name]);
    const v = lastJson(r.out);
    if (v?.code === 'follow_not_found' && !(planned && ['waiting', 'adding'].includes(planned.state))) return { ok: false, applied: null, why: 'no test stack follows it (test stacks are off in Settings, or the pull request was never queued)' };
    if (r.code === 0 && v && v.ok !== false) {
      const st = followOf(v);
      const s = fromStatus(v, 'hub');
      const applied = st.applied ?? null;
      if (s.paused) {
        pauseUntil ??= now() + pauseGraceMs;
        if (resumed) return blocked(s.pauseReason, 'paused_again', 'Sandbox paused it again after Miu resumed it once', applied);
        const c = RESUMABLE.has(s.pauseReason) ? lastJson((await call(['containers', name])).out) : null;
        const verdict = pauseVerdict(s.pauseReason, c);
        if (!verdict.resume) return blocked(s.pauseReason, verdict.code, verdict.why, applied);
        resumed = true;
        const rr = await call(['resume', name]);
        const rv = lastJson(rr.out);
        if (rr.code !== 0 || !rv || rv.ok === false) return blocked(s.pauseReason, 'resume_failed', `Miu's resume failed (${rv?.code ?? (rr.err || `exit ${rr.code}`)})`, applied);
        log(`hub stack ${name}: paused (${s.pauseReason}) with every container running; resumed it once`);
        last = `resumed after a pause (${s.pauseReason})`;
      } else {
        pauseUntil = null;
        const matches = applied && Object.entries(want).every(([role, sha]) => applied[role] === sha);
        if (matches) return { ok: true, applied };
        const tried = st.attempt?.heads ?? st.failed_heads ?? null;
        if (s.failed && tried && Object.entries(want).every(([role, sha]) => tried[role] === sha)) return { ok: false, applied, why: `the stack's build of this commit failed${s.failedReason ? `: ${s.failedReason}` : ''}` };
        // A fetch that fails (a deploy key) fails every commit alike.
        if (s.failed && /fetch failed|deploy key/.test(s.failedReason ?? '')) return { ok: false, applied, why: s.failedReason };
        last = applied ? `at ${Object.entries(applied).map(([k, x]) => `${k} ${String(x).slice(0, 7)}`).join(', ')}` : (s.attemptRunning ? 'building' : 'not built yet');
      }
    } else last = v?.code ?? `status exit ${r.code}`;
    if (now() >= end()) {
      if (pauseUntil !== null) return { ok: false, applied: null, why: `follow ${name} was paused, and Sandbox did not report it going again within ${Math.round(pauseGraceMs / 60000)} minutes (${last}). Check it with "sb host follow status --name ${name} --here" on the stack host` };
      return { ok: false, applied: null, why: `the stack did not reach this commit in time (${last})` };
    }
    log(`hub stack ${name}: waiting (${last})`);
    await sleep(Math.max(0, Math.min(everyMs, end() - now())));
  }
}

// The agent account may read the session files and nothing else in private/.
// Run after the run folder is shared with it (lib/agentuser.mjs shareRunDir
// grants it rw everywhere), so this is what holds.
export function grantSessions(runDir, agentUser) {
  if (!agentUser) return;
  const priv = path.join(runDir, 'private');
  if (!fs.existsSync(priv)) return;
  const set = (spec, p) => {
    const r = spawnSync('setfacl', ['-m', spec, p], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`setfacl on ${path.basename(p)} failed: ${(r.stderr || '').trim()}`);
  };
  set(`u:${agentUser}:x`, priv);
  for (const f of fs.readdirSync(priv)) set(`u:${agentUser}:r,m::r`, path.join(priv, f));
}

// Which sign-ins a run needs. The staff console only when the pull request
// touches it: the Hub mails at most 5 staff links an hour per address and
// network (XSPEED_HUB_STAFF_LINK_NET_MAX), and drops the rest without a word.
// The account app always: a Hub change is mostly seen through it. A profile
// with no admin area cannot say, so the console is signed in to.
export const signInsFor = (areas = {}) => ({ admin: !('admin' in areas) || !!areas.admin, app: true });

// Both sides. Resolves { hubs, infra }: hubs is what context/hubs.json holds.
//   run: the worker (lib/prstackctl.mjs sudoRunner); signin(args) -> { code, out }: bin/qa-hub-signin
//   need: signInsFor(triage areas)
export async function prepareHubStacks({ run, signin, selfRole, pr, sha, partners = {}, runDir, runsDir, need = { admin: true, app: true }, log = () => {}, sleep, now, timeoutMs }) {
  const infra = [];
  const hubs = {};
  const priv = path.join(runDir, 'private');
  fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
  const sides = [
    { which: 'pr', name: prStackName({ selfRole, pr, partners }), want: expectedHeads({ selfRole, sha, partners }) },
    { which: 'dev', name: BASE.name, want: {} },
  ];
  await Promise.all(sides.map(async (side) => {
    let planned = null;
    try { planned = Object.values(JSON.parse(fs.readFileSync(path.join(runsDir, '.stacks.json'), 'utf8'))).find((x) => x.name === side.name) ?? null; } catch { /* no plan file: a stack made by hand */ }
    const w = await waitApplied({ run, name: side.name, want: side.want, planned, log, sleep, now, timeoutMs });
    if (!w.ok) {
      infra.push({ what: `The ${side.which} Hub stack ${side.name} is not ready: ${w.why}`, impact: side.which === 'pr' ? 'runtime criteria cannot be tested' : 'claims cannot be reproduced on dev', blocking: true });
      return;
    }
    const p = lastJson((await run(['ports', side.name])).out);
    const port = p?.ports?.mailpit;
    if (!p?.ok || !Number.isInteger(port) || !p.created_at || !p.copy_id) {
      infra.push({ what: `The ${side.which} Hub stack ${side.name} has no Mailpit port or no incarnation (${p?.code ?? 'ports failed'})`, impact: 'Miu cannot sign in to it', blocking: true });
      return;
    }
    const adminState = path.join(priv, `hub-${side.which}-admin.json`);
    const appState = path.join(priv, `hub-${side.which}-app.json`);
    const u = urls(side.name, 'full');
    hubs[side.which] = {
      kind: 'stack', stack: side.name, commit: w.applied?.hub ?? null, applied: w.applied,
      hub: u.hub, admin: u.admin, renderer: u.renderer, wp: u.site, panel: u.panel,
      staff_email: STAFF_EMAIL, app_email: APP_EMAIL,
      admin_state: null, app_state: null, wp_state: null,
      ...(need.admin ? {} : { admin_skipped: 'the pull request does not touch the admin console' }),
    };
    if (!need.admin) log(`hub stack ${side.name}: no staff sign-in (the pull request does not touch the profile's admin area)`);
    // wp-admin on the stack's own public WordPress (lib/wpsession.mjs), for
    // claims that need a site the Hub can reach. On its own, like the others.
    const wp = await startWpSession({ run, stack: side.name, host: new URL(u.site).hostname, runDir });
    if (wp.ok) hubs[side.which].wp_state = wp.state;
    else infra.push({ what: `Miu could not sign in to ${side.name} wp-admin (${wp.code})`, impact: `the stack's WordPress (${u.site}) needs a manual sign-in`, blocking: false });
    if (!need.admin && !need.app) return;
    const s = await signin(['--stack', side.name, '--incarnation', `${p.created_at}/${p.copy_id}`, '--mailpit-port', String(port),
      ...(need.admin ? ['--admin-out', adminState] : []), ...(need.app ? ['--app-out', appState] : []), '--runs-dir', runsDir]);
    const out = lastJson(s.out);
    // Each side on its own: a helper without per-side results speaks for both.
    const result = (k) => out?.[k] ?? (s.code === 0 && out?.ok ? { ok: true } : { ok: false, error: out?.error ?? `exit ${s.code}` });
    const got = [];
    for (const [k, asked, file, what] of [['admin', need.admin, adminState, 'the admin console'], ['app', need.app, appState, 'the account app']]) {
      if (!asked) continue;
      const r = result(k);
      if (r.ok) { hubs[side.which][`${k}_state`] = file; got.push(k); listForRedaction(file, priv); continue; }
      infra.push({ what: `Miu could not sign in to ${side.name} ${k}${r.code ? ` (${r.code})` : ''}: ${r.error ?? 'no reason given'}`, impact: `${what} needs a manual sign-in`, blocking: false });
    }
    if (got.length) log(`hub stack ${side.name}: ready at hub ${String(w.applied?.hub ?? '').slice(0, 7)}, signed in to ${got.join(' and ')}${out?.admin?.enrolled ?? out?.enrolled ? ' (authenticator enrolled)' : ''}`);
  }));
  return { hubs, infra };
}

// A storage state's cookie values go on the run's redaction list
// (bin/qa-evidence masks them in every file it writes), whatever form a
// capture writes them in.
function listForRedaction(file, priv) {
  try {
    const values = (JSON.parse(fs.readFileSync(file, 'utf8')).cookies ?? []).map((c) => c?.value).filter((v) => typeof v === 'string' && v.length >= 16);
    if (values.length) fs.appendFileSync(path.join(priv, REDACT_FILE), values.map((v) => `${v}\n`).join(''), { mode: 0o600 });
  } catch { /* no state: nothing to list */ }
}

// The end of a run: its WordPress sessions are ended on their stacks, then
// the sign-in states and any evidence left half captured go. A stack whose
// session could not be ended stays listed (private/wp-sessions.json, names
// only), so the next call, the exit handler's, tries again; the session
// expires on its own within 4 hours. Synchronous: it also runs on exit.
// Returns the stacks still not ended.
export function dropSessions(runDir, { endWp } = {}) {
  let left = [];
  try { left = endWpSessions(runDir, endWp).filter((r) => !r.ok).map((r) => r.stack); } catch { /* the states still go */ }
  const priv = path.join(runDir, 'private');
  fs.rmSync(priv, { recursive: true, force: true });
  fs.rmSync(path.join(runDir, 'evidence', '.staging'), { recursive: true, force: true });
  if (left.length) {
    fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(priv, SESSIONS_FILE), JSON.stringify(left), { mode: 0o600 });
  }
  return left;
}

export { ZONE };
