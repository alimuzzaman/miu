import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { codexBinary } from './codex.mjs';
import { authFor, applyAuth } from './connections.mjs';
import { prepareQaLicense } from './qa-license-otp.mjs';

const grantFile = (cache) => path.join(cache, 'qa-license-grant.json');

export function qaLicenseMayNeedCleanup(cache) {
  return fs.existsSync(grantFile(cache));
}

export async function withQaLicenseLock(cache, use) {
  const child = spawn('/usr/bin/flock', ['-w', '175', path.join(cache, 'qa-license.lock'),
    '/bin/sh', '-c', 'printf "locked\\n"; exec /bin/cat >/dev/null'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', () => {});
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => reject(new Error('QA license reset is busy')));
      child.stdout.once('data', resolve);
    });
    return await use();
  } finally {
    child.stdin.end();
    await closed;
  }
}

// A PID can be reused after a run crashes. Include its start time from /proc.
function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

export function grantQaLicense(cache, sites) {
  const start = identity(process.pid);
  if (!start) return false;
  const targets = Object.fromEntries(Object.entries(sites).map(([side, { id, domain, url }]) => [side, { id, domain, url }]));
  fs.writeFileSync(grantFile(cache), JSON.stringify({ pid: process.pid, start, sites: targets }), {
    mode: 0o600, flag: 'wx',
  });
  return true;
}

// Keep the marker if cleanup fails or the run dies. The next run cleans
// both sites before mounting another PR's code.
export async function clearQaLicense(cache, reset) {
  if (!qaLicenseMayNeedCleanup(cache)) return;
  fs.truncateSync(grantFile(cache), 0);
  await withQaLicenseLock(cache, async () => {
    await reset('pr');
    await reset('dev');
    fs.unlinkSync(grantFile(cache));
  });
}

function allowed(cache, which, site) {
  try {
    const fd = fs.openSync(grantFile(cache), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.size > 4096) return false;
      const { pid, start, sites } = JSON.parse(fs.readFileSync(fd, 'utf8'));
      return start && identity(pid) === start && Number(fs.readFileSync(path.join(cache, 'run.lock'), 'utf8')) === pid &&
        sites?.[which]?.id === site.id && sites[which].domain === site.domain && sites[which].url === site.url;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

export async function resetLicensedSite(cache, which, reset, {
  permits = allowed, activate = prepareQaLicense,
  connection = () => ({ bin: codexBinary(), env: applyAuth(process.env, authFor('codex', 'plan')) }),
} = {}) {
  const site = await reset(which);
  if (!permits(cache, which, site)) return { ...site, license: 'unconfigured' };
  let license, stage, diagnostic;
  try {
    license = await activate({ site, side: which, ...connection(), enabled: true }, {
      onStage: (current) => { stage = current; },
      onDiagnostic: (current) => { diagnostic = current; },
    });
  } catch { license = 'unavailable'; }
  if (license === 'active' || license === 'unconfigured') return { ...site, license };
  return {
    ...(await reset(which)),
    license,
    ...(stage && { license_stage: stage }),
    ...(license === 'unavailable' && diagnostic && { license_diagnostic: diagnostic }),
  };
}
