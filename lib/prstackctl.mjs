// PR test stacks, carried out: the state file (runs/.stacks.json), the calls
// to bin/miu-pr-stack, and what a follow's status means for the run page.
// lib/prstacks.mjs decides; this does. Off unless Settings turns it on and
// install.sh put the worker in place (--sandbox-user).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { plan, inUse, stackName, kindFor, refusal, followBranches, urls, describe, LIVE, DEFAULT_BRANCH, BASE, PAUSED, pausedNote } from './prstacks.mjs';

export const WORKER = '/usr/local/lib/miu/pr-stack';
const STATUS_EVERY_MS = 5 * 60 * 1000; // Sandbox's follow polls every 5 minutes
const KEEP_REMOVED_MS = 14 * 24 * 60 * 60 * 1000;
// A base stack whose add failed waits this long before it is tried again, so
// it cannot take every scan's one add from the PR stacks.
const BASE_RETRY_MS = 15 * 60 * 1000;
const CALL_MS = 10 * 60 * 1000;

// The worker, as the account that owns Sandbox. Resolves { code, out }.
// { input } goes to the worker's stdin (wp-session's token), never its argv.
export function sudoRunner(user, worker = WORKER) {
  return (args, { input } = {}) => new Promise((resolve) => {
    const child = execFile('sudo', ['-n', '-H', '-u', user, worker, ...args], { timeout: CALL_MS, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}`.trim(), err: `${stderr}`.trim().slice(-500) });
    });
    child.stdin.end(input ?? '');
  });
}

const lastJson = (text) => {
  for (const line of String(text ?? '').trim().split('\n').reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* not this line */ }
  }
  return null;
};
const same = (a, b) => !!a && !!b && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);

// A follow's `status` view -> the fields the planner and the run page use.
// role is the PR's own role, whose repo's head is "the PR's commit".
// The one follow a `status` answer is about.
export const followOf = (view) => view?.follow ?? view?.follows?.[0] ?? view;

export function fromStatus(view, role) {
  const st = followOf(view);
  if (!st || typeof st !== 'object') return { statusError: 'no status' };
  const attempt = st.attempt ?? null;
  const check = st.last_check ?? null;
  const out = {
    applied: !!st.applied,
    appliedHead: st.applied?.[role] ?? null,
    attemptRunning: ['submitting', 'running'].includes(attempt?.status),
    failed: !!st.failed_heads && !same(st.failed_heads, st.applied) && (check?.reason === 'waiting_after_failure' || attempt?.status === 'failed'),
    failedReason: attempt?.status === 'failed' ? attempt.reason ?? null : null,
    attemptJob: attempt?.job_id ?? null,
    paused: !!st.paused,
    pauseReason: st.pause_reason ?? null,
    lastCheck: check ? { at: check.at ?? null, reason: check.reason ?? null } : null,
  };
  if (check?.reason === 'fetch_failed' || /fetch_failed|fetch of/.test(check?.error ?? '')) {
    out.failed = true;
    out.failedReason = /licensing/i.test(check?.error ?? '') ? 'licensing deploy key missing (WPDevelopers/licensing)' : `fetch failed: ${(check?.error ?? '').slice(0, 200)}`;
  }
  return out;
}

// Where bin/qa-hub-signin keeps a stack's Hub authenticator (lib/hubsignin.mjs).
export const totpPath = (runsDir, name) => path.join(runsDir, '.stacks', `${name}.totp`);

export function createStacks({ runsDir, run, now = () => Date.now(), log = console.error }) {
  const file = path.join(runsDir, '.stacks.json');
  const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  let all = load();
  const save = () => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); };
  let busy = false;

  // A PR in Miu's queue (or its live run) wants a stack. pr: GitHub's open-PR
  // row (headRepo, headRefName, headRefOid); pair: lib/pairs.mjs partners.
  // A plugin PR paired with a Hub PR shares the Hub PR's stack (pr-hub-<n>):
  // the stack is the Hub PR's, and the plugin PR is one of its members.
  function want(repo, number, role, pr, pair = {}) {
    const key = `${repo}#${number}`;
    if (role !== 'hub' && pair.hub?.repo && Number.isInteger(pair.hub.number)) {
      const { hub, ...others } = pair;
      // A stack this PR had on its own before the pairing is not needed any more.
      const own = all[key];
      if (own && ['waiting', 'refused'].includes(own.state)) delete all[key];
      else if (own && ['following', 'failed'].includes(own.state)) Object.assign(own, { state: 'removing', why: 'paired' });
      const s = want(hub.repo, hub.number, 'hub', hub, { ...others, [role]: { repo, number, ...pr } });
      if (!s.members.includes(key)) { s.members.push(key); s.partners = { ...s.partners, [role]: key }; save(); }
      return s;
    }
    const have = all[key];
    if (have && have.state !== 'removed') {
      have.head = pr.headRefOid ?? have.head;
      have.members ??= [key];
      // A partner came or went: the follow is declared again with the new branches.
      const why = refusal(repo, pr, pair);
      const branches = why ? null : followBranches(role, pr, pair, have.kind);
      if (branches && have.branches && !same(branches, have.branches)) {
        have.branches = branches;
        if (have.state === 'following') have.rebranch = true;
        save();
      }
      return have;
    }
    const why = refusal(repo, pr, pair);
    const kind = kindFor(role, pair);
    const s = {
      key, repo, number, role, kind, name: stackName(role, number, kind), members: [key],
      branches: why ? null : followBranches(role, pr, pair, kind),
      state: why ? 'refused' : 'waiting', why, at: now(), head: pr.headRefOid ?? null, lastPushAt: now(),
    };
    all[key] = s;
    save();
    return s;
  }

  // The Hub PRs' "before" stack (lib/prstacks.mjs BASE): wanted while Hub PRs
  // are tested on stacks; never removed by a scan.
  function wantBase() {
    const have = all[BASE.key];
    if (have && have.state !== 'removed') return have;
    all[BASE.key] = { key: BASE.key, repo: 'WPDevelopers/xspeed-hub', number: null, role: 'hub', kind: BASE.kind, name: BASE.name, members: [], permanent: true,
      branches: { ...BASE.branches }, state: 'waiting', why: null, at: now(), head: null, lastPushAt: now() };
    save();
    return all[BASE.key];
  }

  // The head moved: a push. Verdict: Miu's last verdict on this PR and the commit it tested.
  function observe(key, { head, verdictAt, verdictHead } = {}) {
    const s = all[key];
    if (!s) return;
    if (head && head !== s.head) {
      s.head = head; s.lastPushAt = now();
      // An add Sandbox refused is tried again on the next commit.
      if (s.state === 'failed') Object.assign(s, { state: 'waiting', at: now(), why: null });
    }
    if (verdictAt && verdictAt !== s.verdictAt) { s.verdictAt = verdictAt; s.verdictHead = verdictHead ?? null; }
  }

  async function refresh(s, demand) {
    if (s.state !== 'following' || now() - (s.statusAt ?? 0) < STATUS_EVERY_MS) return;
    const r = await run(['status', s.name]);
    s.statusAt = now();
    const v = lastJson(r.out);
    if (r.code !== 0 || !v || v.ok === false) { s.statusError = v?.code ?? (r.err || `exit ${r.code}`); return; }
    Object.assign(s, fromStatus(v, s.role), { statusError: null, stuck: null });
    if (s.paused) await settlePause(s, demand);
  }

  // A paused follow never builds again by itself, so a run would wait on it
  // until its timeout (pr-hub-373, 2026-11-30: 45 minutes). What Miu does per
  // reason is PAUSED (lib/prstacks.mjs). It never takes down a stack that is
  // still there: it rebuilds only one already gone (and the worker's stack
  // down is for owner miu alone).
  // demand() reads the keys in use now (scan's liveKeys).
  async function settlePause(s, demand) {
    const act = PAUSED[s.pauseReason];
    const held = (why) => { s.stuck = pausedNote(s.name, s.pauseReason, why); log(`stack ${s.name}: ${s.stuck}`); };
    if (act === 'rebuild') { Object.assign(s, { state: 'removing', why: s.pauseReason }); return; }
    if (act !== 'check') return held();
    // Miu pauses a follow only while it removes it, and a removing entry is
    // never refreshed: this pause is someone else's, or Sandbox's.
    const p = lastJson((await run(['ports', s.name])).out);
    if (p?.code === 'stack_not_found') {
      // Only the follow is left (a removal by hand that stopped part-way, or a stack down).
      log(`stack ${s.name}: paused (${s.pauseReason}) and its stack is gone; removed, and added again while a pull request wants it`);
      Object.assign(s, { state: 'removing', why: s.pauseReason === 'owner' ? 'part_removed' : s.pauseReason });
      return;
    }
    if (!p?.ok) return held(`Miu could not tell whether its stack is still there (${p?.code ?? 'ports failed'})`);
    // The stack is there. A person may hold the follow on purpose: it is left
    // alone until a pull request needs the stack.
    if (!s.permanent && !inUse(s, demand())) { s.stuck = pausedNote(s.name, s.pauseReason, 'its stack is there; Miu resumes the follow when a pull request needs it'); return; }
    const r = await run(['resume', s.name]);
    const v = lastJson(r.out);
    if (r.code !== 0 || v?.ok === false) return held(`Miu's resume failed (${v?.code ?? (r.err || `exit ${r.code}`)})`);
    log(`stack ${s.name}: was paused (${s.pauseReason}) with its stack there; resumed, since a pull request needs it`);
    Object.assign(s, { paused: false, pauseReason: null, statusAt: 0 });
  }

  // One scan. open: Map key -> head of every open PR, or null when the
  // listing failed. liveKeys: the keys in use (the live run, its pair, and
  // what a person queued), or a function that reads them now; a stack stays
  // while its key or a member is one. A function is read again after every
  // wait on Sandbox, just before planning and before each removal.
  async function scan({ open, liveKeys = new Set() }) {
    const demand = () => (typeof liveKeys === 'function' ? liveKeys() : liveKeys);
    if (busy) return;
    busy = true;
    try {
      const stacks = Object.values(all);
      for (const s of stacks) await refresh(s, demand).catch((e) => log(`stack ${s.name}: status: ${e.message}`));
      // A removal that did not finish is tried again.
      for (const s of stacks.filter((x) => x.state === 'removing')) await removeOne(s, s.why);
      // A partner PR that closed (its branch may be deleted): its role goes back to the default branch.
      for (const s of stacks.filter((x) => x.partners && open && ['waiting', 'following'].includes(x.state))) {
        for (const [role, key] of Object.entries(s.partners)) {
          if (open.has(key)) continue;
          delete s.partners[role];
          s.members = s.members.filter((k) => k !== key);
          if (s.branches) s.branches[role] = DEFAULT_BRANCH[role];
          if (s.state === 'following') s.rebranch = true;
        }
      }
      // New branches for a stack that follows: declare the follow again (Sandbox replaces it in place).
      for (const s of stacks.filter((x) => x.state === 'following' && x.rebranch)) await addOne(s, { again: true });
      // A failed add may still have made the follow: when its PR closes, remove it too.
      for (const s of stacks.filter((x) => x.state === 'failed' && !x.permanent && open && !open.has(x.key))) await removeOne(s, 'closed');
      // A base stack whose add failed is tried again on a later scan.
      for (const s of stacks.filter((x) => x.state === 'failed' && x.permanent && now() - (x.failedAt ?? 0) >= BASE_RETRY_MS)) Object.assign(s, { state: 'waiting', at: now() });
      let mem = null;
      if (stacks.some((s) => s.state === 'waiting')) {
        const r = await run(['mem']);
        mem = r.code === 0 && /^\d+$/.test(r.out) ? Number(r.out) : null;
      }
      const p = plan({ stacks: Object.values(all), open, liveKeys: demand(), memMb: mem, now: now() });
      let roomKept = false;
      for (const { key, why } of p.remove) {
        // A removal for a closed PR stands; an idle or evicted stack someone now uses stays.
        if (all[key] && open?.has(key) && inUse(all[key], demand())) {
          log(`stack ${all[key].name}: kept, it is in use again`);
          if (why === 'evicted') roomKept = true;
          continue;
        }
        await removeOne(all[key], why);
      }
      for (const [key, why] of Object.entries(p.waits)) if (all[key]?.state === 'waiting') all[key].why = why;
      // The add the eviction made room for waits for the next scan.
      if (p.add && !roomKept) await addOne(all[p.add]);
      // A closed PR's waiting or refused entry goes; removed ones are kept a while for the run page.
      for (const s of Object.values(all)) {
        if (!s.permanent && open && !open.has(s.key) && ['waiting', 'refused'].includes(s.state)) delete all[s.key];
        else if (s.state === 'removed' && now() - (s.removedAt ?? 0) > KEEP_REMOVED_MS) delete all[s.key];
      }
      save();
    } finally { busy = false; }
  }

  async function addOne(s, { again = false } = {}) {
    // The Hub authenticator file stays: an add of a stack Sandbox already
    // runs (a retried base, a stack planned again) keeps its Hub and the
    // factor on it, and the file is bound to the stack's incarnation, so a
    // new stack of the same name never uses one kept for an earlier one
    // (lib/hubsignin.mjs readTotp). Only a removed stack's file goes.
    s.state = 'adding';
    save();
    const b = s.branches;
    const r = await run(['add', s.name, s.kind, `free=${b.free}`, `pro=${b.pro}`, ...(b.hub ? [`hub=${b.hub}`] : [])]);
    const v = lastJson(r.out);
    if (r.code === 0 && v?.ok !== false) Object.assign(s, { state: 'following', createdAt: again ? s.createdAt ?? now() : now(), applied: again ? s.applied : false, statusAt: 0, error: null, why: null, rebranch: false });
    else if (again) { Object.assign(s, { state: 'following', error: v?.code ?? (r.err || `exit ${r.code}`) }); log(`stack ${s.name}: new branches refused: ${s.error}; tried again next scan`); }
    else { Object.assign(s, { state: 'failed', failedAt: now(), error: v?.code ?? (r.err || `exit ${r.code}`) }); log(`stack ${s.name}: add failed: ${s.error}`); }
  }

  async function removeOne(s, why) {
    if (!s) return;
    Object.assign(s, { state: 'removing', why });
    save();
    const r = await run(['remove', s.name]);
    if (r.code === 0) {
      Object.assign(s, { state: 'removed', removedAt: now() });
      for (const f of [totpPath(runsDir, s.name), `${totpPath(runsDir, s.name)}.tmp`]) fs.rmSync(f, { force: true });
    }
    else { s.error = lastJson(r.out)?.code ?? (r.err || `exit ${r.code}`); log(`stack ${s.name}: remove: ${s.error}; tried again next scan`); }
  }

  // What the run page shows for a PR.
  function view(key) {
    // A PR's own stack unless it is gone; then the shared one it is a member of.
    const own = all[key];
    const shared = Object.values(all).find((x) => x.key !== key && x.state !== 'removed' && x.members?.includes(key));
    const s = (own && own.state !== 'removed' ? own : shared ?? own) ?? null;
    if (!s) return null;
    const ready = s.state === 'following' && s.applied && !s.paused;
    return {
      name: s.name, kind: s.kind, state: s.state, why: s.why ?? null, text: describe(s),
      urls: ready || s.state === 'following' ? urls(s.name, s.kind) : null,
      ready, appliedHead: s.appliedHead ?? null, head: s.head ?? null, branches: s.branches,
      failedReason: s.failedReason ?? null, attemptJob: s.attemptJob ?? null,
      paused: !!s.paused, pauseReason: s.pauseReason ?? null, stuck: s.stuck ?? null,
    };
  }

  return { want, wantBase, observe, scan, view, list: () => Object.values(all), reload: () => { all = load(); } };
}

export { LIVE };
