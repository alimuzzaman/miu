// Background WP-CLI jobs for the lane's PR and dev sites. Plugin Check can
// exceed the 180-second limit on RexEnv's site_wp_run tool.
//
//   qasite job start pr|dev plugin-check <plugin> [--flag=value ...]
//   qasite job status <id>          running, passed, failed, timed out or stopped
//   qasite job output <id> [from]   its output from a byte offset (up to 256 KB at a time)
//   qasite job stop <id>
//   qasite job list
//
// Miu supplies the site path and allows the command and flags listed below.
// Each job has its own WP-CLI config, a time limit and capped output.
// The site reset stops its job before changing the site.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const REX_DATA = process.env.QA_REX_DATA ?? path.join(HOME, '.local', 'share', 'rexenv');
const MAX_LIMIT_S = 2 * 3600;
const OUT_CAP = 20 * 1024 * 1024;
const READ_CAP = 256 * 1024;
const ID = /^[0-9a-f]{12}$/;
const VALUE = /^[\w.,:/@+-]{0,200}$/;
const LOCK_BUSY = 75;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Plugin Check's own flags (wp plugin check --help), each with a plain value.
const PLUGIN_CHECK_FLAGS = new Set(['format', 'fields', 'categories', 'checks', 'exclude-checks', 'exclude-directories', 'exclude-files',
  'ignore-warnings', 'ignore-errors', 'include-experimental', 'include-low-severity-errors', 'include-low-severity-warnings',
  'severity', 'error-severity', 'warning-severity', 'mode', 'slug']);

// The commands a job may run: what the agent names, the wp-cli words, and the
// default limit. args: the agent's arguments after the name, checked.
export const COMMANDS = {
  'plugin-check': {
    limitS: 1800,
    argv(args, { pluginsDir }) {
      if (args.length > 40) throw new Error('plugin-check takes up to 40 arguments');
      const [plugin, ...flags] = args;
      if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(plugin ?? '')) throw new Error('plugin-check needs the plugin\'s folder name first (letters, digits, - and _)');
      if (pluginsDir && !fs.existsSync(path.join(pluginsDir, plugin))) throw new Error(`no plugin folder ${plugin} on this site`);
      for (const f of flags) {
        const m = /^--([a-z][a-z-]*)(?:=(.*))?$/s.exec(f);
        if (!m || !PLUGIN_CHECK_FLAGS.has(m[1])) throw new Error(`plugin-check does not take ${String(f).slice(0, 60)}; it takes --${[...PLUGIN_CHECK_FLAGS].join(', --')}`);
        if (m[2] !== undefined && (!VALUE.test(m[2]) || m[2].split(/[,/]/).includes('..') || m[2].startsWith('/'))) throw new Error(`the value of --${m[1]} is not plain`);
      }
      return ['plugin', 'check', plugin, ...flags];
    },
  },
};

export function limitOf(name, project = {}) {
  const set = Number(project?.wp_jobs?.[name]?.limit_s);
  return Number.isFinite(set) && set >= 60 ? Math.min(Math.floor(set), MAX_LIMIT_S) : COMMANDS[name].limitS;
}

// RexEnv keeps its PHP builds and wp-cli in its bin folder.
const newest = (prefix) => {
  const bin = path.join(REX_DATA, 'bin');
  return (fs.existsSync(bin) ? fs.readdirSync(bin) : []).filter((d) => d.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).reverse().map((d) => path.join(bin, d));
};
const isolatedPHP = '/usr/local/lib/miu/miu-isolate-php';
export function phpCommand(php, seconds, isolated = fs.existsSync('/etc/miu/rex-isolated')) {
  return isolated ? ['/usr/bin/sudo', '-n', '--', isolatedPHP, String(seconds), php] : [php];
}

export function phpBin(patch) {
  if (process.env.QA_WPJOB_PHP) return process.env.QA_WPJOB_PHP;
  if (!/^\d+\.\d+\.\d+$/.test(String(patch))) throw new Error('RexEnv did not give the site a PHP build version');
  const dir = path.join(REX_DATA, 'bin', `php-${patch}`);
  for (const f of ['php', 'bin/php']) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
  throw new Error(`RexEnv has no PHP ${patch} command-line binary`);
}
export function wpPhar() {
  if (process.env.QA_WPJOB_WP) return process.env.QA_WPJOB_WP;
  for (const d of newest('wp-cli-')) if (fs.existsSync(path.join(d, 'wp-cli.phar'))) return path.join(d, 'wp-cli.phar');
  throw new Error(`rexenv has no wp-cli in ${path.join(REX_DATA, 'bin')}`);
}

// dir: this lane's jobs folder. rex(args): rexenv's CLI. sites: { pr, dev } domains.
const runnerPath = fileURLToPath(import.meta.url);
function isRunner(pid, dir) {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return args[1] === runnerPath && args[2] === '--run' && args[3] === dir;
  } catch { return false; }
}
function readOutput(file, offset, limit) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = offset ?? Math.max(0, size - limit);
    const buffer = Buffer.alloc(Math.max(0, Math.min(limit, size - start)));
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, start));
  } catch { return Buffer.alloc(0); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
const shown = (b, root) => b.toString('utf8').replaceAll(root, '<docroot>').replaceAll(REX_DATA, '<rexenv>').replaceAll(HOME, '<home>');
export function makeJobs({ dir, rex, sites, project = {}, limitFor = (name) => limitOf(name, project), now = Date.now, run = spawn, alive = isRunner }) {
  const jobDir = (id) => { if (!ID.test(id ?? '')) throw new Error('a job id is 12 hex digits'); return path.join(dir, id); };
  // A malformed id is refused, never read as a path.
  const read = (id) => { const f = path.join(jobDir(id), 'job.json'); try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const write = (j) => { const f = path.join(jobDir(j.id), 'job.json'); fs.writeFileSync(`${f}.tmp`, JSON.stringify(j, null, 2)); fs.renameSync(`${f}.tmp`, f); };
  // A job whose runner died (a reboot) is over, whatever its file says. A
  // runner that has not written its pid yet gets half a minute.
  const settle = (j) => {
    const gone = j?.runner ? !alive(j.runner, jobDir(j.id)) : now() - (j?.startedAt ?? 0) > 30000;
    if (j?.state === 'running' && gone) {
      return { ...j, state: 'stopped', reason: 'its runner is gone (a restart)', endedAt: j.endedAt ?? now() };
    }
    return j;
  };
  const all = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => ID.test(d)).map(read).filter(Boolean).map(settle) : []);
  const view = (j) => {
    const size = (f) => { try { return fs.statSync(path.join(jobDir(j.id), f)).size; } catch { return 0; } };
    const tail = (f) => shown(readOutput(path.join(jobDir(j.id), f), null, 2048), j.root);
    return { id: j.id, site: j.site, command: j.command, args: j.args, state: j.state, exit: j.exit ?? null, reason: j.reason ?? null,
      seconds: Math.round(((j.endedAt ?? now()) - j.startedAt) / 1000), limit_s: j.limitS, output_bytes: size('out'), truncated: !!j.truncated,
      stderr_tail: tail('err'), output_tail: tail('out'),
      ...(j.state === 'running' ? { next: `qasite job status ${j.id}` } : { next: `qasite job output ${j.id}` }) };
  };

  return {
    start(which, name, args = []) {
      const domain = ['pr', 'dev'].includes(which) ? sites[which] : null;
      if (!domain) throw new Error('a job runs on pr or dev');
      const cmd = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
      if (!cmd) throw new Error(`no such job; the jobs are: ${Object.keys(COMMANDS).join(', ')}`);
      const busy = all().find((j) => j.site === which && j.state === 'running');
      if (busy) throw new Error(`job ${busy.id} (${busy.command}) still runs on ${which}; one job per site (qasite job stop ${busy.id})`);
      const info = JSON.parse(rex(['--json', 'site', 'info', domain]));
      const root = info.site?.path;
      if (!root || !path.isAbsolute(root)) throw new Error(`rexenv gave no folder for ${domain}`);
      const argv = cmd.argv(args, { pluginsDir: path.join(root, 'wp-content', 'plugins') });
      const { versions } = JSON.parse(rex(['--json', 'php', 'list']));
      const php = versions?.find((v) => v.minor === info.site.phpVersion)?.patch;
      const id = crypto.randomBytes(6).toString('hex');
      fs.mkdirSync(jobDir(id), { recursive: true, mode: 0o700 });
      // wp-cli without anyone's packages or config: an empty folder and file of the job's own.
      fs.mkdirSync(path.join(jobDir(id), 'packages'), { recursive: true });
      fs.writeFileSync(path.join(jobDir(id), 'wp-cli.yml'), '');
      const j = { id, site: which, domain, command: name, args, argv, root, php, limitS: limitFor(name), state: 'running', startedAt: now() };
      write(j);
      // The runner writes its own pid (runJob): one writer of the file while it runs.
      const child = run(process.execPath, [runnerPath, '--run', jobDir(id)], { detached: true, stdio: 'ignore' });
      child.once?.('error', (e) => write({ ...j, state: 'failed', reason: e.message, endedAt: now() }));
      child.unref?.();
      return view(j);
    },
    status(id) { const j = settle(read(id)); if (!j) throw new Error(`no job ${id}`); return view(j); },
    output(id, from = 0) {
      const j = read(id);
      if (!j) throw new Error(`no job ${id}`);
      const at = Number(from);
      if (!Number.isSafeInteger(at) || at < 0) throw new Error('the output offset must be a nonnegative integer');
      const b = readOutput(path.join(jobDir(id), 'out'), at, READ_CAP);
      return { text: shown(b, j.root), from: at, to: at + b.length };
    },
    async stop(id, reason = 'stopped') {
      let j = settle(read(id));
      if (!j) throw new Error(`no job ${id}`);
      if (j.state === 'running') {
        try { fs.writeFileSync(path.join(jobDir(id), 'stop'), reason, { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const end = Date.now() + 15000;
        while (j.state === 'running') {
          if (Date.now() >= end) throw new Error(`job ${id} has not stopped`);
          await pause(50);
          j = settle(read(id));
        }
      }
      return view(j);
    },
    // A site's reset stops its job: the next combo starts from nothing.
    async stopSite(which, reason = 'the site was reset') {
      const pending = all().filter((j) => j.site === which && j.state === 'running');
      await Promise.all(pending.map((j) => this.stop(j.id, reason)));
      if (fs.existsSync(dir)) {
        const lock = spawnSync('flock', ['-n', path.join(dir, `${which}.lock`), 'true'], { stdio: 'ignore' });
        if (lock.status !== 0) throw new Error(`could not stop all jobs on ${which}`);
      }
      return pending.map((j) => j.id);
    },
    async clearSite(which) {
      await this.stopSite(which, 'a new QA run started');
      for (const j of all().filter((j) => j.site === which && j.state !== 'running')) fs.rmSync(jobDir(j.id), { recursive: true, force: true });
    },
    list() { return all().sort((a, b) => b.startedAt - a.startedAt).slice(0, 20).map(view); },
  };
}

// The job itself, in its own process: wp-cli under the limit, output capped.
async function runJob(dir) {
  const file = path.join(dir, 'job.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stopReason = () => { try { return fs.readFileSync(path.join(dir, 'stop'), 'utf8'); } catch { return null; } };
  const save = () => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(j, null, 2)); fs.renameSync(`${file}.tmp`, file); };
  const finish = (state, props) => { Object.assign(j, { state, endedAt: Date.now(), ...props }); save(); };
  j.runner = process.pid; save();
  const early = stopReason();
  if (early !== null) { finish('stopped', { reason: early }); return; }
  const sink = (name) => {
    const fd = fs.openSync(path.join(dir, name), 'w', 0o600);
    let bytes = 0;
    return {
      write(buffer) {
        const part = buffer.subarray(0, OUT_CAP - bytes);
        if (part.length < buffer.length) j.truncated = true;
        bytes += fs.writeSync(fd, part);
      },
      close: () => fs.closeSync(fd),
    };
  };
  let php, phar;
  try { php = phpBin(j.php); phar = wpPhar(); } catch (e) { finish('failed', { reason: e.message }); return; }
  const out = sink('out'), err = sink('err');
  const env = { HOME: dir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', WP_CLI_PACKAGES_DIR: path.join(dir, 'packages'), WP_CLI_CONFIG_PATH: path.join(dir, 'wp-cli.yml'), WP_CLI_DISABLE_AUTO_CHECK_UPDATE: '1' };
  // flock covers simultaneous starts from separate qasite processes.
  const lock = path.join(path.dirname(dir), `${j.site}.lock`);
  // timeout still limits the command if the Node runner exits unexpectedly.
  const cmd = ['timeout', '--foreground', '--kill-after=2s', `${j.limitS + 3}s`, ...phpCommand(php, j.limitS),
    '-d', 'memory_limit=1024M', '-d', 'display_errors=stderr', phar, ...j.argv, `--path=${j.root}`];
  const child = spawn('flock', ['-n', '-E', String(LOCK_BUSY), lock, ...cmd], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (b) => out.write(b));
  child.stderr.on('data', (b) => err.write(b));
  const signal = (name) => { if (child.pid) { try { process.kill(-child.pid, name); } catch { /* already exited */ } } };
  let stopped = null, killAt = null;
  const deadline = j.startedAt + j.limitS * 1000;
  const timer = setInterval(() => {
    const now = Date.now();
    if (!stopped) {
      const reason = stopReason();
      if (reason !== null) stopped = { state: 'stopped', reason };
      else if (now >= deadline) stopped = { state: 'timed_out', reason: `stopped at its limit of ${j.limitS} seconds` };
      if (stopped) { signal('SIGTERM'); killAt = now + 2000; }
    } else if (killAt !== null && now >= killAt) {
      signal('SIGKILL');
      killAt = null;
    }
  }, 100);
  const code = await new Promise((resolve) => {
    child.on('error', (e) => err.write(Buffer.from(e.message)));
    child.on('close', resolve);
  });
  clearInterval(timer);
  if (stopped) signal('SIGKILL');
  out.close(); err.close();
  if (stopped) finish(stopped.state, { exit: code, reason: stopped.reason });
  else finish(code === 0 ? 'passed' : 'failed', { exit: code, ...(code === LOCK_BUSY ? { reason: 'another job is running on this site' } : {}) });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--run') {
  runJob(process.argv[3]).catch((e) => { try { fs.appendFileSync(path.join(process.argv[3], 'err'), `\nMiu's job runner: ${e.message}\n`); } catch { /* nothing to write to */ } process.exitCode = 1; });
}

// For qasite: the lane's jobs folder and rexenv's CLI.
export const rexCli = (args) => {
  const r = spawnSync(process.env.QA_REX_BIN ?? 'rex', args, { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`rex ${args.join(' ')}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return r.stdout;
};
