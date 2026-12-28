// What may start from the test queue, and in what order.
//
// Two settings decide it, both kept in runs/.config.json so they survive a
// restart. autoTest true is auto mode: Miu starts what it queued by itself.
// autoTest false is manual mode: Miu still queues new pull requests and new
// commits, but only what a person picked starts. paused: nothing new starts in
// either mode; what is running goes on, and resuming takes the line as it was.
//
// A queue entry: { repo, pr, why, by, held, full, force, note, at, label? }.
// by is 'person' (the dashboard or the CLI), 'github' (a team member's /miu
// comment or request label) or 'auto' (Miu's own scan). Manual mode starts
// only what a person picked on the dashboard or the CLI: Miu's own entries and
// GitHub's (a label or a /miu comment) wait for a person too, so one run at a
// time is a person's choice. An entry saved before this field existed starts
// too. held: a person set this one aside; it keeps its place and does not
// start until released.

import fs from 'node:fs';
import { MAX_SLOTS, laneOf } from './slots.mjs';

// A push alone never asks Miu to replace a human approval. Treat old
// entries without a recorded requester like the automatic scan.
export const automatic = (q) => q.by !== 'person' && q.by !== 'github';
export const approved = (labels, humanOk) => labels.some((l) => humanOk.includes(typeof l === 'string' ? l : l.name));

export const modeOf = (cfg) => (cfg.autoTest === false ? 'manual' : 'auto');

// Why an entry does not start now, or null when it may. hold(entry): why the AI
// account it runs on cannot be used now, or null. skips(entry): whether the
// rules in Settings leave its pull request out, when they decide for what
// GitHub asked too (rulesForAll); what a person picked starts all the same.
export function holdReason(q, { mode, paused, hold = null, skips = null, now = Date.now() }) {
  if (paused) return 'paused';
  if (q.held) return 'held';
  if (mode === 'manual' && (q.by === 'auto' || q.by === 'github')) return 'manual';
  if (leftOut(q, skips)) return 'rule';
  // Not ready (lib/preflight.mjs): it needs a person, or is looked at again later.
  if (q.notReady?.person) return 'stuck';
  if (q.notReady?.next > now) return 'notready';
  if (hold?.(q)) return 'account';
  return null;
}

// Whether the rules leave an entry out, whatever else it waits for. Only a
// person's pick is not asked about: an entry that does not say who queued it is.
export const leftOut = (q, skips) => q.by !== 'person' && !!skips?.(q);

export const startable = (q, st) => holdReason(q, st) === null;

// A person took this entry out of the line: what keeps it out at this commit.
// Miu's own entry: its head joins the baseline. A label's entry also: the
// label stays on the PR (Miu takes it off only when a run starts), so the
// label scan skips it at this head. A new commit asks again.
export function dismissal(q, head) {
  if (!head || (q.by !== 'auto' && q.by !== 'github')) return null;
  return { baseline: head, ...(q.by === 'github' ? { label: head } : {}) };
}
export const labelDismissed = (cfg, key, head) => !!head && cfg?.labelDismissed?.[key] === head;

// A label put this entry in the line (q.label, the request label's name), and
// labels can come off while it waits. An entry queued before q.label existed
// says so in its why ("labelled <name>"). null: no label decides (a person's
// pick, a /miu comment, Miu's own scan).
export function labelOf(q) {
  if (q?.label !== undefined) return q.label || null;
  return q?.by === 'github' && typeof q.why === 'string' && q.why.startsWith('labelled ') ? q.why.slice(9) : null;
}

// Why a label's entry should go instead of starting, or null when it may start.
// pr: the pull request as GitHub has it now ({ state, labels: [names] }), or
// null when that could not be read: then it starts as before. asks: the
// request label names.
export function labelGone(q, pr, asks) {
  if (!labelOf(q) || q.by === 'person' || !pr) return null;
  if (pr.state && pr.state !== 'OPEN') return 'closed while queued';
  const names = (pr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name));
  if (!names.some((l) => asks.includes(l))) return 'label removed while queued';
  return null;
}

// Take the next entry that may start out of the line (in place). A label's
// entry is checked against GitHub first (readPr(repo, pr)); one whose label
// came off or whose PR closed goes, and the next is tried. state(): the
// queue's mode and pause, read again in the step that takes the entry, after all
// that waited (GitHub, a stack, another account). busy(): a run
// started meanwhile. covered(entry): why the entry was already tested, or
// null (pairCovered). beside(entry): why it cannot run beside what is running
// (besideReason), or null; it then keeps its place and the next is tried.
// waits(entry): why it is not ready to start (lib/preflight.mjs), or null; the same.
// reread(entry): the pull request as readPr gives it, read again last of all when
// the rules decide for every request; an entry that cannot be read keeps its place.
// -> { next: entry | null, dropped: [{ ...entry, dropWhy }] }
export async function takeNext(queue, state, { readPr, asks, humanOk = [], busy = () => false, covered = async () => null, beside = async () => null, waits = async () => null, reread = async () => null, log = () => {} }) {
  const dropped = [], wait = new Set();
  for (;;) {
    const st = state();
    const at = queue.findIndex((q) => !wait.has(q) && startable(q, st));
    if (at < 0 || busy()) return { next: null, dropped };
    const cand = queue[at];
    if (await beside(cand)) { wait.add(cand); continue; }
    let why = null;
    if (labelOf(cand) && cand.by !== 'person') {
      let now = null;
      try { now = await readPr(cand.repo, cand.pr); } catch (e) { log(`queue: labels of ${cand.repo}#${cand.pr} unread (${e.message}); starting it`); }
      why = labelGone(cand, now, asks);
    }
    if (!why) { try { why = await covered(cand); } catch (e) { log(`queue: pair check of ${cand.repo}#${cand.pr} failed (${e.message}); starting it`); } }
    if (!why && await waits(cand)) { wait.add(cand); continue; }
    let last = null;
    if (!why) { try { last = await reread(cand); } catch (e) { log(`queue: ${cand.repo}#${cand.pr} unread (${e.message}); it waits`); wait.add(cand); continue; } }
    if (last) why = last.state && last.state !== 'OPEN' ? 'closed while queued' : labelGone(cand, last, asks);
    if (!why && automatic(cand) && humanOk.length) {
      if (!Array.isArray(last?.labels)) { wait.add(cand); continue; }
      if (approved(last.labels, humanOk)) why = 'approved by human QA';
    }
    if (busy()) return { next: null, dropped };
    // A person may have paused the queue, or held or removed it, meanwhile.
    const i = queue.indexOf(cand);
    if (i < 0 || !startable(cand, state())) continue;
    queue.splice(i, 1);
    if (why) { dropped.push({ ...cand, dropWhy: why }); log(`queue: dropped ${cand.repo}#${cand.pr}: ${why}`); continue; }
    return { next: cand, dropped };
  }
}

// A finished paired run tested every PR of its pair, each at its own head
// (verdict.json members). A queued entry for one of those PRs is covered when
// the run finished after the entry was queued and every member's head is
// still the commit the run tested: one paired run tests them all. A person's
// full or forced re-run, and an entry with a note (a /miu comment's ask the
// run never read), are never covered. runs: [{ name, key, doneAt, members }].
// headOf(key): that PR's head now, or undefined. -> the covering run's name, or null.
const CONCLUSIVE = new Set(['ok', 'partial', 'not_ok']);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export const pairCandidates = (entry, runs) => {
  if (entry.full || entry.force || entry.note) return [];
  const key = `${entry.repo}#${entry.pr}`;
  return runs.filter((r) => !same(r.key, key) && r.doneAt >= (entry.at ?? 0)
    && (r.members ?? []).some((m) => same(m.key, key) && CONCLUSIVE.has(m.verdict)));
};
export function pairCovered(entry, headOf, runs) {
  const hit = pairCandidates(entry, runs).find((r) => r.members.every((m) => { const h = headOf(m.key); return !!h && h === m.sha; }));
  return hit?.name ?? null;
}

// How many tests may run at once: one, unless a person set two or three. Each
// one after the first runs in a lane of its own (lib/lane.mjs), with its own
// worktrees and sites. An isolated RexEnv server has only two lanes.
// testParallel: what the setting was called before.
export const MAX_PARALLEL = fs.existsSync('/etc/miu/rex-isolated') ? 2 : MAX_SLOTS;
export const parallelOf = (cfg) => { const n = cfg?.parallel ?? cfg?.testParallel; return Number.isInteger(n) ? Math.min(MAX_PARALLEL, Math.max(1, n)) : 1; };
// The free lane, given the lanes of what is running, or null.
export const freeLane = (used, max = MAX_PARALLEL) => Array.from({ length: max }, (_, i) => laneOf(i + 1)).find((l) => !used.includes(l)) ?? null;
// Why a test cannot run beside the ones going on, or null. keys: the pull
// request and its pair, as owner/repo#12; null when its pair could not be
// read. lives: [{ name, keys }]. isApp(key): a pull request of an app or a Hub.
// Such a test builds and starts the app twice, which takes gigabytes; on the
// Hub stacks every one compares with the one base stack and signs in to it as
// the same person, so two of them would change each other's "before".
export function besideReason(keys, lives, isApp = () => false) {
  if (!lives.length) return null;
  if (!keys) return 'its pair could not be read';
  for (const r of lives) {
    const shared = keys.find((k) => r.keys.some((x) => same(x, k)));
    if (shared) return `${r.name} is testing ${shared}`;
    if (keys.some(isApp) && r.keys.some(isApp)) return `${r.name} is testing an app, and only one app test runs at a time`;
  }
  return null;
}

// The first entry that may start, or -1.
export const nextIndex = (queue, st) => queue.findIndex((q) => startable(q, st));

// Put the picked pull requests at the front of the line, in the order given,
// as a person's pick: they start in either mode. Changes queue in place.
export function pick(queue, picks, { full = false, now = Date.now() } = {}) {
  const front = [];
  for (const { repo, pr } of picks) {
    if (front.some((q) => q.repo === repo && q.pr === pr)) continue;
    const i = queue.findIndex((q) => q.repo === repo && q.pr === pr);
    const q = i > -1 ? queue.splice(i, 1)[0] : { repo, pr, why: 'started from the dashboard', full: false, force: false, note: '', at: now };
    q.by = 'person';
    q.held = false;
    delete q.notReady; // a person tries it again
    if (full) q.full = true;
    front.push(q);
  }
  queue.unshift(...front);
  return front;
}

// The pull requests that get a test stack: the live run and the members of
// its pair, and entries a person started or queued (the dashboard, the
// terminal or a pick: by 'person'). Entries the scan queued by itself
// (auto, a label, a /miu comment) wait without one: in manual mode the scan
// queues every pull request with new commits, and each stack is a full set
// of containers on the server.
export function stackKeys(queue, liveKeys = []) {
  // An entry keeping its turn for its stack (stackWait) wants that stack too.
  // So does one that is not ready without it (lib/preflight.mjs). One that needs a person asks for none.
  return new Set([...liveKeys, ...queue.filter((q) => !q.notReady?.person && (q.by === 'person' || q.stackWait || q.notReady?.asked)).map((q) => `${q.repo}#${q.pr}`)]);
}

// A run that stopped to wait for its test stack keeps its turn (owner,
// 2026-11-22): its entry goes back to the front of the line, and nothing
// else starts while that stack is still on its way. Without this, the
// waiting run's exit freed the slot and the next entry started in its place
// (#696 waited at 09:25, and #276 started at 09:25:29).
export const STACK_HOLD_MS = 60 * 60 * 1000;
// The stacks a waiting run waited for, from its waiting.json reasons
// (the stack provider's prepareRun): both the pr and the dev stack can be
// named. Empty when it waited for something else.
export function stackWaited(reasons = []) {
  const names = [];
  for (const r of reasons) {
    const m = /^The (?:pr|dev) Hub stack ([a-z0-9-]+) is not ready/.exec(typeof r === 'string' ? r : '');
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}
const namesOf = (w) => w?.names ?? (w?.name ? [w.name] : []);
// Whether a stack is still on its way: added or adding, or following but not
// yet at the head it was asked for (a PR stack's appliedHead from an older
// commit is not ready). A failed, refused, removed or missing stack is not.
export function stackComing(s) {
  if (!s) return false;
  if (['waiting', 'adding'].includes(s.state)) return true;
  if (s.state !== 'following' || s.failed) return false;
  return !s.applied || (!!s.head && !!s.appliedHead && s.appliedHead !== s.head);
}
// Put the waited run's entry back first in line, marked with the stacks it
// waits for, unless it cannot be helped by waiting: none of its stacks is
// coming (stackOf: name -> the dashboard's entry, or null), or it has kept its
// turn for STACK_HOLD_MS already, counted from its first wait across retries
// (waitedSince). Then it goes to the back of the line, so the next PR starts.
// entry: what the run was started from. Changes queue in place.
// Returns { entry, deferred }.
export function requeueWaited(queue, entry, names, now = Date.now(), stackOf = null) {
  const list = Array.isArray(names) ? names : [names];
  const i = queue.findIndex((q) => q.repo === entry.repo && q.pr === entry.pr);
  const q = i > -1 ? queue.splice(i, 1)[0] : { ...entry };
  const since = entry.waitedSince ?? q.waitedSince ?? now;
  const coming = !stackOf || list.some((n) => stackComing(stackOf(n)));
  q.held = false;
  if (!coming || now - since >= STACK_HOLD_MS) {
    delete q.stackWait; delete q.waitedSince;
    queue.push(q);
    return { entry: q, deferred: true };
  }
  q.waitedSince = since;
  q.stackWait = { names: list, until: since + STACK_HOLD_MS };
  queue.unshift(q);
  return { entry: q, deferred: false };
}
// A run that found another test using what it needs (lib/claims.mjs) changed
// nothing and goes back first in line, three times at most; then to the back.
export function requeueBeside(queue, entry) {
  const i = queue.findIndex((q) => q.repo === entry.repo && q.pr === entry.pr);
  const q = i > -1 ? queue.splice(i, 1)[0] : { ...entry };
  q.besideTries = (entry.besideTries ?? 0) + 1;
  if (q.besideTries > 3) { delete q.besideTries; queue.push(q); } else queue.unshift(q);
  return q;
}
// Why nothing may start yet, or null. stackOf(name): the dashboard's entry for
// that stack (the stack provider), or null. A hold lasts while any stack the
// entry waits for is coming (stackComing), and ends (its mark goes, in place)
// when none is or STACK_HOLD_MS from the first wait has passed; the entry then
// starts first as usual, and a further wait sends it to the back (requeueWaited).
export function stackHold(queue, stackOf, now = Date.now()) {
  for (const q of queue) {
    if (!q.stackWait) continue;
    const names = namesOf(q.stackWait);
    const waiting = names.filter((n) => stackComing(stackOf(n)));
    if (!waiting.length || now >= q.stackWait.until) { delete q.stackWait; continue; }
    return `${q.repo}#${q.pr} keeps its turn until its test stack ${waiting.join(' and ')} is ready`;
  }
  return null;
}

// The run `miu-queue post` means, or why it cannot be posted (it throws).
// target: a run's name, or owner/repo#12 for the newest run that tested it.
// rows: every run as { name, started (ISO), live, done (it has a verdict),
// members: [{ repo, pr, sha, readOnly }] }. A run that was stopped without a
// verdict tested nothing, so it neither answers for a pull request nor makes
// an older result old. force: post it although a newer run exists. members:
// the ones a newer run would make old, when some of the pair are done already.
export function pickPost(target, rows, { force = false, members = null } = {}) {
  // GitHub takes a repo name in any case, and a run keeps the one it was started with.
  const tests = (r, m) => (r.live || r.done) && r.members.some((x) => !x.readOnly && same(x.repo, m.repo) && x.pr === m.pr);
  const byAge = [...rows].sort((a, b) => (a.started < b.started ? 1 : a.started > b.started ? -1 : 0));
  const key = String(target ?? '').match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  const run = key ? byAge.find((r) => tests(r, { repo: key[1], pr: Number(key[2]) })) : rows.find((r) => r.name === target);
  if (!run) throw new Error(key ? `No run tested ${target}` : `No run is named ${String(target).slice(0, 100)}`);
  if (run.live) throw new Error(`${run.name} is still going`);
  if (!run.done) throw new Error(`${run.name} ended without a verdict`);
  if (!force) {
    for (const m of (members ?? run.members).filter((x) => !x.readOnly)) {
      const newer = byAge.find((r) => r.started > run.started && tests(r, m));
      if (newer) throw new Error(`Not posted: a newer run tested ${m.repo}#${m.pr}: ${newer.name}${newer.live ? ' (still going)' : ''}. --force posts ${run.name} anyway`);
    }
  }
  return run;
}
