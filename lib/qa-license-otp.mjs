import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withGmailPlugin } from './gmail-plugin.mjs';

const HELPER = '/usr/local/lib/miu/qa-license';
const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const REFERENCE = /^[a-zA-Z0-9_-]{12,100}$/;
const SUBJECT = 'License Verification Code from xSpeed Cache Pro';
const SENDER = 'info@wpdeveloper.com';
const MAX_MESSAGES = 8;
const lookupMs = 30000;
const helperTransportFailure = Symbol();
const workerDiagnosticCodes = new Set([
  'worker_preflight', 'worker_busy', 'attempt_unavailable', 'wp_plugin_activation',
  'wp_cli', 'wp_preflight', 'wp_activation', 'broker_transport', 'broker_child',
  'outbound_blocked', 'http_transport', 'provider_http', 'provider_rejected',
  'provider_activation_limit', 'provider_response_invalid',
]);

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
      cwd: '/', timeout: 65000, killSignal: 'SIGKILL', maxBuffer: 16384,
      env: { HOME: process.env.HOME, PATH: '/usr/local/bin:/usr/bin:/bin' },
    }, (error, stdout) => {
      if (error) return reject(new Error('License helper failed'));
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

async function requestHelper(helper, input) {
  try { return await helper(input); } catch { return helperTransportFailure; }
}

function helperDiagnostic(reply) {
  // Only these codes and HTTP statuses may reach a QA receipt.
  if (reply === helperTransportFailure) return { code: 'helper_transport' };
  if (reply?.status !== 'unavailable') return { code: 'helper_response' };
  const { code, http_status } = reply.diagnostic ?? {};
  if (!workerDiagnosticCodes.has(code)) return { code: 'helper_unavailable' };
  if ((code === 'wp_activation' || code.startsWith('provider_')) &&
      Number.isInteger(http_status) && http_status >= 100 && http_status <= 599) {
    return { code, http_status };
  }
  return { code };
}

function mimeParts(payload, type) {
  if (Array.isArray(payload?.parts) && payload.parts.length) return payload.parts.flatMap((part) => mimeParts(part, type));
  if ((payload?.mimeType ?? payload?.mime_type) !== type) return [];
  const content = payload.body?.content ?? payload.content;
  if (typeof content === 'string' && content.length <= 32768) return [content];
  const data = payload.body?.data;
  if (typeof data !== 'string' || data.length > 32768) return [];
  return [Buffer.from(data, 'base64url').toString('utf8')];
}

function mailText(html) {
  return html.replace(/<!--[\s\S]*?-->|<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(?:br|p|div|tr)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&');
}

function licenseSiteUrl(input) {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/$/, '');
  } catch { return null; }
}

function findCodes(mail, recipient, siteUrl, since) {
  mail = mail?.email ?? mail;
  if (!mail || typeof mail !== 'object') return [];
  // The search already applies Gmail's server-side time filter.
  const stamp = mail.internalDate ?? mail.internal_date;
  if (stamp != null) {
    const arrived = Number(stamp);
    if (!Number.isSafeInteger(arrived) || arrived < since || arrived > Date.now() + 5000) return [];
  }
  const headers = mail.payload?.headers ?? mail.headers;
  if (!Array.isArray(headers)) return [];
  function header(name) {
    const rows = headers.filter((h) => typeof h?.name === 'string' && h.name.toLowerCase() === name);
    return rows.length === 1 && typeof rows[0].value === 'string' ? rows[0].value.trim() : '';
  }
  const sender = header('from');
  const address = (value) => (/^[^<>]*<([^<>]+)>$/.exec(value)?.[1] ?? value).toLowerCase();
  if (address(sender) !== SENDER || address(header('to')) !== recipient.toLowerCase() || header('subject') !== SUBJECT) return [];
  const text = mail.body_text;
  const mime = mail.payload ?? mail;
  const plain = typeof text === 'string' && text.length <= 32768 ? [text] : mimeParts(mime, 'text/plain');
  const matches = (parts) => parts.flatMap((part) =>
    [...part.matchAll(/^[ \t]*Your\s+license\s+verification\s+code\s+for\s+(https:\/\/\S+)\s+is:\s*(\d{6})[ \t]*\r?$/gim)]
      // The store names the WordPress home URL in the body.
      .filter((match) => licenseSiteUrl(match[1]) === siteUrl)
      .map((match) => match[2]));
  const plainCodes = matches(plain);
  return plainCodes.length ? plainCodes : matches(mimeParts(mime, 'text/html').map(mailText));
}

async function waitForCode(call, recipient, siteUrl, since, sleep, windowMs) {
  const until = Date.now() + windowMs;
  const query = `from:${SENDER} to:${recipient} after:${Math.floor(since / 1000)} subject:"${SUBJECT}"`;
  const checked = new Set();
  while (Date.now() < until) {
    const found = await call('gmail.search_emails', { query, max_results: MAX_MESSAGES });
    const messages = found?.emails;
    if (!Array.isArray(messages) || messages.length > MAX_MESSAGES || found.next_page_token) return null;
    const codes = [];
    for (const message of messages) {
      const id = message?.id ?? message?.message_id;
      if (typeof id !== 'string' || !/^[0-9a-f]{8,64}$/i.test(id)) return null;
      if (checked.has(id)) continue;
      if (checked.size >= MAX_MESSAGES || Date.now() >= until) return null;
      checked.add(id);
      const mail = await call('gmail.read_email', { message_id: id, format: 'full' });
      codes.push(...findCodes(mail, recipient, siteUrl, since));
      if (codes.length > 1) return null;
    }
    if (codes.length === 1) return Date.now() < until ? codes[0] : null;
    await sleep(2500);
  }
  return null;
}

export async function prepareQaLicense({ site, side, bin, env, enabled }, {
  helperReady = () => trustedHelper(HELPER), helper = invokeHelper,
  gmail = withGmailPlugin, sleep = delay, windowMs = lookupMs, requestedAfter = Date.now, onStage = () => {},
  onDiagnostic = () => {},
} = {}) {
  if (!enabled) return 'disabled';
  if (!helperReady() || !bin || !env?.CODEX_HOME) return 'unconfigured';
  const url = licenseSiteUrl(site.url);
  if (!url) return 'unconfigured';
  const target = { id: site.id, domain: site.domain, side, url };
  try {
    const since = requestedAfter();
    onStage('activation_request');
    const challenge = await requestHelper(helper, { action: 'start', target });
    if (challenge?.status === 'active') return 'active';
    if (challenge?.status !== 'otp_required' || typeof challenge.reference !== 'string' ||
        !REFERENCE.test(challenge.reference) || typeof challenge.recipient !== 'string' ||
        !ADDRESS.test(challenge.recipient)) {
      onDiagnostic(helperDiagnostic(challenge));
      return 'unavailable';
    }
    onStage('mailbox_lookup');
    const code = await gmail(bin, env, (call) => waitForCode(call, challenge.recipient, url, since, sleep, windowMs), { timeoutMs: windowMs });
    if (!code) return 'otp_not_available';
    onStage('otp_submission');
    const result = await requestHelper(helper, { action: 'submit', target, reference: challenge.reference, otp: code });
    if (result?.status === 'active') return 'active';
    onDiagnostic(helperDiagnostic(result));
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}
