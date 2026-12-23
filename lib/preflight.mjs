// Before a run starts, and once more right after it has claimed its place: can
// it finish? Only what stopped old runs is looked at: the AI plan's usage limit,
// and the Hub test stacks. A merge conflict, a missing build and a refused
// sign-in have checks of their own.
//
// An entry that is not ready keeps its place in the line with a mark
// (q.notReady), and the others go on. It is tried again after a growing pause;
// after the last one it needs a person. A new push on it or its pair starts
// the count again. runs/.config.json `preflight: false` turns all of it off.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MODES, signInStamp } from './connections.mjs';
import { ENGINES, engineOf } from './engines.mjs';
import { ownError } from './authrefused.mjs';

// An administrator's hold on the server: while this file is there no test or fix
// starts, from the line, by a person or from a terminal. Its first line says why.
// Only root can write there, so nothing Miu runs can lift it.
const HOLD_FILE = process.env.MIU_HOLD_FILE || '/var/lib/miu-hold';
export function adminHold() {
  try { return fs.readFileSync(HOLD_FILE, 'utf8').split('\n')[0].trim().slice(0, 300) || 'held by the server\'s administrator'; }
  catch (e) { return e.code === 'ENOENT' ? null : `${HOLD_FILE} could not be read`; }
}

const MIN = 60 * 1000, HOUR = 60 * MIN;
export const preflightOn = (cfg) => cfg?.preflight !== false;

// ---- what a request runs on
// The engine and account of a request, from its own model: the dashboard asks for
// each entry of the line and starts its run with the answer, and qa-run asks with
// what it was started with. connections: the account of each engine (plan, api or
// off). ready: the engines that are signed in, when known. "auto" is the first one
// that can be used, "auto:codex" one that was picked. engine is null when none can.
export function runsOn(model, connections = {}, ready = null) {
  const auto = /^auto(?::(.+))?$/.exec(model);
  const engine = auto ? auto[1] ?? ['claude', 'codex'].find((e) => connections[e] !== 'off' && (!ready || ready.has(e))) ?? null : engineOf(model);
  return { engine, mode: engine && (connections[engine] ?? DEFAULT_MODES[engine]), model: auto ? `auto:${engine}` : model };
}
// The usage limit of that account now, or null: { why, until (null: a person) }.
export function limitOn(runs, { engine, mode }) {
  const r = engine && usageLimit(runs, engine, mode);
  return r ? { why: limitText(ENGINES[engine].label, r), until: r.until } : null;
}

// ---- the line
export const PAUSES = [2, 4, 8, 16, 30, 30, 30].map((m) => m * MIN);
// Entries Miu queued by itself ask for this many stacks at a time: each is a
// full set of containers. A person's entry always has its stack asked for.
export const ASKED_AT_ONCE = 2;
const moved = (a = {}, b = {}) => Object.keys(a).some((k) => b[k] && a[k] !== b[k]);
// heads: { 'owner/repo#12': sha } of the entry and its pair. asked: its stack
// is asked for now; one that waits for others to be built is not a try.
export function waitMark(prev, { why, heads, asked = true }, now = Date.now()) {
  const before = prev && !moved(prev.heads, heads) ? prev.tries : 0;
  const tries = asked ? before + 1 : before;
  const person = tries > PAUSES.length;
  return { why, heads, tries, asked, person, next: person ? null : now + PAUSES[asked ? tries - 1 : 0] };
}
// headOf(key): that pull request's head now, or undefined.
export const pushed = (mark, headOf) => Object.entries(mark.heads ?? {}).some(([k, sha]) => { const h = headOf(k); return !!h && h !== sha; });
export const mayAsk = (queue, q) => q.by === 'person' || !!q.notReady?.asked
  || queue.filter((x) => x !== q && x.by !== 'person' && x.notReady?.asked && !x.notReady.person).length < ASKED_AT_ONCE;
// A run that found out only after it began: its entry goes back first in line,
// marked. Without found its account is at the usage limit: then it goes to the
// back, and waits there until the limit ends like every entry of that account
// (holdReason's hold).
export function requeueNotReady(queue, entry, found, now = Date.now()) {
  const i = queue.findIndex((q) => q.repo === entry.repo && q.pr === entry.pr);
  const q = i > -1 ? queue.splice(i, 1)[0] : { ...entry };
  if (found) q.notReady = waitMark(entry.notReady, found, now); else delete q.notReady;
  if (found) queue.unshift(q); else queue.push(q);
  return q;
}
// What a run that died said last, on one line: its error, else its last words.
export function lastError(out) {
  const lines = String(out ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/^(at |Node\.js v|[\]})^]+$)/.test(l));
  return (lines.findLast((l) => /^(Uncaught )?\w*(Error|Exception)\b[^:]*: ./.test(l)) ?? lines.at(-1) ?? '').slice(0, 200);
}
// A check that throws or takes too long says "ready": the run starts as it would without it.
export async function checked(what, fn, { log = () => {}, ms = 20 * 1000 } = {}) {
  let timer;
  try {
    return await Promise.race([fn(), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms); })]);
  } catch (e) { log(`${what} could not be checked (${e.message}); starting it`); return null; } finally { clearTimeout(timer); }
}

// ---- the Hub test stacks
// Why a Hub pull request's two stacks cannot serve a test yet, or null. list:
// the stack provider's list(). key, sha: the Hub pull request and its head. on:
// whether Miu follows stacks now; when it does not, what it last knew of a
// stack that is up is old, so the run finds out.
export function stackWhy(list, { key, sha, on = true }) {
  const sides = [['pr', list.find((s) => s.key === key), sha], ['dev', list.find((s) => s.permanent), null]];
  for (const [side, s, head] of sides) {
    if (s?.state === 'following' && (!on || (s.applied && (!head || !s.appliedHead || s.appliedHead === head)))) continue;
    const name = s?.name ?? `for ${side === 'pr' ? key : 'dev'}`;
    const why = !on ? 'test stacks are off in Settings, so none is coming'
      : !s || s.state === 'removed' ? 'it is not up yet'
        : s.state !== 'following' ? `it is ${{ waiting: 'waiting for its turn to be built', adding: 'being set up', removing: 'being removed', refused: 'refused for this branch', failed: 'not set up: that failed' }[s.state] ?? s.state}`
          : s.failed ? `its last build failed${s.failedReason ? `: ${s.failedReason}` : ''}`
            : s.applied ? `it is at ${String(s.appliedHead).slice(0, 7)}, not ${String(head).slice(0, 7)}` : 'it is being built';
    return `The ${side} Hub stack ${name} is not ready: ${why}`;
  }
  return null;
}

// ---- the AI plan's usage limit
export const LIMIT = /\busage limit\b|hit your (\w+ )?limit/i;
export const limitIn = (runDir) => ownError(runDir, LIMIT);
// When the message says it ends, or null. It is in the server's own time:
// "try again at Dec 6th, 2026 5:01 AM", "at 5:01 AM", "in 3 hours 20 minutes".
export function limitEnds(message, now = Date.now()) {
  const at = /\bat ([A-Z][a-z]{2,8} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2} [AP]M)/i.exec(message);
  if (at) return Date.parse(`${at[1]}, ${at[2]} ${at[3]}`) || null;
  const clock = /\bat (\d{1,2}):(\d{2}) ([AP])M/i.exec(message);
  if (clock) {
    const d = new Date(now);
    d.setHours((Number(clock[1]) % 12) + (/p/i.test(clock[3]) ? 12 : 0), Number(clock[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const span = /\bin ((?:\d+ (?:day|hour|minute)s?[, ]*)+)/i.exec(message);
  if (!span) return null;
  const unit = { day: 24 * HOUR, hour: HOUR, minute: MIN };
  return now + [...span[1].matchAll(/(\d+) (day|hour|minute)/gi)].reduce((n, m) => n + Number(m[1]) * unit[m[2].toLowerCase()], 0);
}
const limitFile = (runs) => path.join(runs, '.usage-limit.json');
const limits = (runs) => { try { return JSON.parse(fs.readFileSync(limitFile(runs), 'utf8')) ?? {}; } catch { return {}; } };
const saveLimits = (runs, all) => { const f = limitFile(runs), tmp = `${f}.${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(all, null, 2)); fs.renameSync(tmp, f); };
// Without a time in the message: 1, 2, 4 and 8 hours, then a person.
export function recordLimit(runs, engine, mode, message, now = Date.now()) {
  const all = limits(runs), stamp = signInStamp(engine, mode), last = all[engine];
  const tries = last?.stamp === stamp && now - last.at < 24 * HOUR ? last.tries + 1 : 1;
  const ends = limitEnds(message, now);
  all[engine] = { mode, stamp, message, at: now, tries, until: ends > now ? ends : tries > 4 ? null : now + 2 ** (tries - 1) * HOUR };
  saveLimits(runs, all);
}
// The standing limit of this engine, or null once its time has come or the sign-in changed.
export function usageLimit(runs, engine, mode, now = Date.now()) {
  const r = limits(runs)[engine];
  if (!r || r.stamp !== signInStamp(engine, mode)) return null;
  return r.until === null || now < r.until ? r : null;
}
export const clearLimits = (runs) => fs.rmSync(limitFile(runs), { force: true });
export const limitText = (label, r) => `${label}'s usage limit is reached (${r.message}). ${r.until ? `Tests go on ${new Date(r.until).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'Tests wait for a person'}; to try sooner, pause and resume the queue`;
