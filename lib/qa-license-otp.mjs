import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withGmailPlugin } from './gmail-plugin.mjs';

const HELPER = '/usr/local/lib/miu/qa-license';
const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const REFERENCE = /^[a-zA-Z0-9_-]{12,100}$/;
const lookupMs = 30000;

function trustedHelper(file) {
  try {
    for (let p = file; p !== '/'; p = path.dirname(p)) {
      const st = fs.lstatSync(p);
      if (st.uid !== 0 || (st.mode & 0o022)) return false;
      if (p === file ? !st.isFile() || !(st.mode & 0o111) : !st.isDirectory()) return false;
    }
    return true;
  } catch { return false; }
}

function invokeHelper(input) {
  return new Promise((resolve, reject) => {
    const child = execFile(HELPER, [], {
      cwd: '/', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 16384,
      env: { HOME: process.env.HOME, PATH: '/usr/local/bin:/usr/bin:/bin' },
    }, (error, stdout) => {
      if (error) return reject(new Error('License helper failed'));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid license helper response')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

function plainParts(payload) {
  if (Array.isArray(payload?.parts)) return payload.parts.flatMap(plainParts);
  const data = payload?.body?.data;
  if (payload?.mimeType !== 'text/plain' || typeof data !== 'string' || data.length > 32768) return [];
  return [Buffer.from(data, 'base64url').toString('utf8')];
}

function findCode(mail, challenge, since) {
  mail = mail?.email ?? mail;
  if (!mail || typeof mail !== 'object') return null;
  // The search already applies Gmail's server-side time filter.
  const stamp = mail.internalDate ?? mail.internal_date;
  if (stamp != null) {
    const arrived = Number(stamp);
    if (!Number.isSafeInteger(arrived) || arrived < since || arrived > Date.now() + 5000) return null;
  }
  const headers = mail.payload?.headers ?? mail.headers;
  if (!Array.isArray(headers)) return null;
  function header(name) {
    const rows = headers.filter((h) => typeof h?.name === 'string' && h.name.toLowerCase() === name);
    return rows.length === 1 && typeof rows[0].value === 'string' ? rows[0].value.trim() : '';
  }
  const sender = header('from');
  const recipient = header('to');
  const address = (value) => (/^[^<>]*<([^<>]+)>$/.exec(value)?.[1] ?? value).toLowerCase();
  if (address(sender) !== challenge.sender.toLowerCase() || address(recipient) !== challenge.recipient.toLowerCase()) return null;
  const subject = header('subject');
  if (!subject.includes(challenge.reference)) return null;
  const text = mail.body_text;
  const parts = typeof text === 'string' && text.length <= 32768 ? [text] : plainParts(mail.payload);
  const matches = parts.flatMap((part) =>
    [...part.matchAll(/(?:verification code|activation code|otp)\s*[:=]\s*(\d{6})(?!\d)/gi)].map((m) => m[1]));
  return matches.length === 1 ? matches[0] : null;
}

async function waitForCode(call, challenge, since, sleep) {
  const until = since + lookupMs;
  const query = 'from:' + challenge.sender + ' to:' + challenge.recipient +
    ' after:' + Math.floor(since / 1000) + ' subject:' + challenge.reference;
  while (Date.now() < until) {
    const found = await call('gmail.search_emails', { query, max_results: 2 });
    const messages = found?.emails;
    if (!Array.isArray(messages) || messages.length > 1 || found.next_page_token) return null;
    if (messages.length === 1) {
      const id = messages[0]?.id ?? messages[0]?.message_id;
      if (typeof id !== 'string' || !/^[0-9a-f]{8,64}$/i.test(id)) return null;
      const mail = await call('gmail.read_email', { message_id: id, format: 'full' });
      return Date.now() < until ? findCode(mail, challenge, since) : null;
    }
    await sleep(2500);
  }
  return null;
}

// Results are deliberately fixed. Neither the helper response nor mailbox data
// may reach the QA transcript, report, or agent environment.
export async function prepareQaLicense({ site, side, bin, env, enabled }, {
  helperReady = () => trustedHelper(HELPER), helper = invokeHelper,
  gmail = withGmailPlugin, sleep = delay,
} = {}) {
  if (!enabled) return 'disabled';
  if (!helperReady() || !bin || !env?.CODEX_HOME) return 'unconfigured';
  const target = { id: site.id, domain: site.domain, side };
  try {
    const since = Date.now();
    const challenge = await helper({ action: 'start', target });
    if (challenge?.status === 'active') return 'active';
    if (challenge?.status !== 'otp_required' || typeof challenge.reference !== 'string' ||
        !REFERENCE.test(challenge.reference) || typeof challenge.sender !== 'string' ||
        typeof challenge.recipient !== 'string' || !ADDRESS.test(challenge.sender) || !ADDRESS.test(challenge.recipient)) return 'unavailable';
    const code = await gmail(bin, env, (call) => waitForCode(call, challenge, since, sleep), { timeoutMs: lookupMs });
    if (!code) return 'otp_not_available';
    const result = await helper({ action: 'submit', target, reference: challenge.reference, otp: code });
    return result?.status === 'active' ? 'active' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
