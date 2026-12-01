import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const CALLBACK = '/auth/mcp/gmail/callback';
const TOKEN = 'https://oauth2.googleapis.com/token';
const PROFILE = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
const TTL_MS = 10 * 60 * 1000;

// Called only by the admin dashboard. QA agents never receive this client.
export function createGmailConnection({
  file = path.join(os.homedir(), '.config', 'miu', 'mcp', 'gmail.json'),
  env = process.env,
  fetch = globalThis.fetch,
  now = Date.now,
} = {}) {
  const clientId = env.MIU_GMAIL_CLIENT_ID;
  const clientSecret = env.MIU_GMAIL_CLIENT_SECRET;
  const email = env.MIU_GMAIL_QA_EMAIL?.trim().toLowerCase();
  const isolatedAgent = !!env.MIU_AGENT_USER && env.MIU_AGENT_USER !== os.userInfo().username;
  const setup = Boolean(isolatedAgent && clientId && clientSecret && email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  let pending;
  let generation = 0;

  function callback(publicUrl) {
    try {
      const base = new URL(publicUrl);
      if (base.protocol === 'https:' && base.pathname === '/' &&
          !base.username && !base.password && !base.search && !base.hash) {
        return new URL(CALLBACK, base).href;
      }
    } catch { /* Invalid or missing public URL. */ }
    return null;
  }

  function saved() {
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || (st.mode & 0o077) || st.nlink !== 1 || st.size > 16384 ||
            st.uid !== process.getuid?.()) throw new Error('Invalid Gmail credential file');
        return JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error('Miu cannot read its saved Gmail connection.');
    }
  }

  function save(grant) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, randomBytes(16).toString('hex') + '.tmp');
    try {
      fs.writeFileSync(tmp, JSON.stringify(grant), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  const matches = (grant) => !!grant && grant.email === email && grant.clientId === clientId &&
    typeof grant.refreshToken === 'string' && grant.refreshToken.length > 0;

  function status(publicUrl) {
    const redirectUri = callback(publicUrl);
    const grant = saved();
    return {
      configured: setup && !!redirectUri,
      connected: setup && matches(grant),
      saved: !!grant,
      redirectUri,
      isolatedAgent,
      ...(setup && matches(grant) ? { email } : {}),
    };
  }

  function start(publicUrl, sessionId) {
    const redirectUri = callback(publicUrl);
    if (!setup || !redirectUri || !sessionId) throw new Error('Set up Gmail and sign in as a Miu admin first.');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    pending = { state, verifier, sessionId, redirectUri, expiresAt: now() + TTL_MS, generation: ++generation };
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: SCOPE, access_type: 'offline', prompt: 'consent', login_hint: email, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    return { url: url.href };
  }

  async function exchange(fields) {
    const response = await fetch(TOKEN, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ ...fields, client_id: clientId, client_secret: clientSecret }),
    });
    if (!response.ok) throw new Error('Google refused the Gmail authorization.');
    const grant = await response.json();
    if (!grant?.access_token || typeof grant.access_token !== 'string' ||
        (grant.scope != null && grant.scope !== SCOPE)) {
      throw new Error('Google did not grant read-only Gmail access.');
    }
    return grant;
  }

  async function checkMailbox(accessToken) {
    const response = await fetch(PROFILE, {
      redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (!response.ok) throw new Error('Gmail could not verify the QA mailbox.');
    const profile = await response.json();
    if (typeof profile?.emailAddress !== 'string' || profile.emailAddress.toLowerCase() !== email) {
      throw new Error('Choose the designated QA mailbox.');
    }
  }

  async function finish(publicUrl, sessionId, { state, code, error }, stillAdmin) {
    const flow = pending;
    if (!flow || flow.state !== state || flow.sessionId !== sessionId ||
        flow.redirectUri !== callback(publicUrl) || flow.expiresAt <= now()) return 'expired';
    pending = undefined;
    if (error === 'access_denied') return 'denied';
    if (typeof code !== 'string' || !code || code.length > 4096) return 'failed';
    try {
      const grant = await exchange({
        grant_type: 'authorization_code', code, code_verifier: flow.verifier, redirect_uri: flow.redirectUri,
      });
      if (grant.scope !== SCOPE || typeof grant.refresh_token !== 'string' ||
          !grant.refresh_token || grant.refresh_token.length > 4096) return 'failed';
      await checkMailbox(grant.access_token);
      if (flow.generation !== generation || !stillAdmin()) return 'expired';
      save({ clientId, email, refreshToken: grant.refresh_token });
      return 'connected';
    } catch {
      // Provider responses can include tokens or account details.
      return 'failed';
    }
  }

  async function test() {
    const grant = saved();
    if (!setup || !matches(grant)) throw new Error('Authorize the QA mailbox first.');
    const result = await exchange({ grant_type: 'refresh_token', refresh_token: grant.refreshToken });
    await checkMailbox(result.access_token);
    return { ok: true };
  }

  function disconnect() {
    generation++;
    pending = undefined;
    fs.rmSync(file, { force: true });
    return { ok: true };
  }

  return { status, start, finish, test, disconnect };
}
