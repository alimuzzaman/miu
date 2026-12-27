// Long wp-cli commands as background jobs (lib/wpjob.mjs): `qasite job`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { phpCommand, makeJobs, limitOf, COMMANDS } from '../lib/wpjob.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-wpjob-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const root = path.join(tmp, 'Sites', 'qa-pr-1.rex');
fs.mkdirSync(path.join(root, 'wp-content', 'plugins', 'xspeed'), { recursive: true });
// rexenv's PHP as the job sees it: prints what it was given and its wp-cli
// environment, sleeps when the plugin is "slow", fails when it is "broken".
const php = path.join(tmp, 'php');
fs.writeFileSync(php, `#!/usr/bin/env bash
echo "args: $*"
echo "packages: $WP_CLI_PACKAGES_DIR config: $WP_CLI_CONFIG_PATH"
case "$*" in *" slow "*) sleep 30 ;; *" broken "*) echo "Error: no such plugin" >&2; exit 1 ;; esac
echo '[{"file":"x.php","type":"ERROR"}]'
`, { mode: 0o755 });
process.env.QA_WPJOB_PHP = php;
process.env.QA_WPJOB_WP = '/fake/wp-cli.phar';
for (const p of ['slow', 'broken']) fs.mkdirSync(path.join(root, 'wp-content', 'plugins', p), { recursive: true });

const rex = (args) => {
  const a = args.filter((x) => x !== '--json');
  if (a[0] === 'site' && a[1] === 'info') return JSON.stringify({ site: { domain: a[2], path: root, phpVersion: '8.3' } });
  if (a[0] === 'php' && a[1] === 'list') return JSON.stringify({ versions: [{ minor: '8.3', patch: '8.3.36' }] });
  throw new Error(`unexpected rex ${a.join(' ')}`);
};
const jobs = (opts = {}) => makeJobs({ dir: path.join(tmp, `jobs-${Math.random().toString(16).slice(2)}`), rex, sites: { pr: 'qa-pr-1.rex', dev: 'qa-dev-1.rex' }, ...opts });
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 100)); } };

test('Plugin Check starts in the background and can be polled with a 30-minute limit', async () => {
  const j = jobs();
  const s = j.start('pr', 'plugin-check', ['xspeed', '--format=json', '--exclude-directories=tests,docs']);
  assert.match(s.id, /^[0-9a-f]{12}$/);
  assert.deepEqual([s.state, s.site, s.command, s.limit_s], ['running', 'pr', 'plugin-check', 1800]);
  const done = await until(() => { const v = j.status(s.id); return v.state !== 'running' && v; });
  assert.equal(done.state, 'passed', JSON.stringify(done));
  assert.equal(done.exit, 0);
  const out = j.output(s.id).text;
  assert.match(out, new RegExp(`^args: -d memory_limit=1024M -d display_errors=stderr /fake/wp-cli\\.phar plugin check xspeed --format=json --exclude-directories=tests,docs --path=<docroot>$`, 'm'), 'the site is Miu\'s, given last; the agent\'s words only before it');
  assert.match(out, /packages: \S+\/packages config: \S+\/wp-cli\.yml/, 'no one\'s wp-cli packages or config');
  assert.equal(j.output(s.id, done.output_bytes - 10).text, out.slice(-10), 'read on from a byte offset');
  assert.equal(j.list()[0].id, s.id);
});

test('a failing command is "failed" with its error; one past its limit is stopped and says so', async () => {
  const j = jobs({ limitFor: () => 1 });
  const bad = j.start('pr', 'plugin-check', ['broken']);
  const b = await until(() => { const v = j.status(bad.id); return v.state !== 'running' && v; });
  assert.deepEqual([b.state, b.exit], ['failed', 1]);
  assert.match(b.stderr_tail, /no such plugin/);
  const slow = j.start('pr', 'plugin-check', ['slow']);
  const t = await until(() => { const v = j.status(slow.id); return v.state !== 'running' && v; });
  assert.equal(t.state, 'timed_out');
  assert.match(t.reason, /limit of 1 seconds/);
});

test('one job per site; stop and a site\'s reset end it', async () => {
  const j = jobs();
  const a = j.start('pr', 'plugin-check', ['slow']);
  assert.throws(() => j.start('pr', 'plugin-check', ['xspeed']), new RegExp(`job ${a.id} \\(plugin-check\\) still runs on pr`));
  // Its runner has started wp-cli: a stop ends that process too.
  await until(() => j.output(a.id).text.includes('args:'));
  const stopped = await j.stop(a.id);
  assert.equal(stopped.state, 'stopped');
  const b = j.start('pr', 'plugin-check', ['slow']);
  assert.deepEqual(await j.stopSite('pr'), [b.id]);
  assert.equal(j.status(b.id).reason, 'the site was reset');
  assert.deepEqual(await j.stopSite('pr'), []);
  await j.clearSite('pr');
  assert.deepEqual(j.list(), []);
});

test('only the named commands, on pr or dev, with Plugin Check\'s own flags and plain values', () => {
  const j = jobs();
  const refused = (which, name, args, why) => assert.throws(() => j.start(which, name, args), why, `${which} ${name} ${args.join(' ')}`);
  refused('pr', 'eval', ['phpinfo();'], /no such job; the jobs are: plugin-check/);
  refused('fix', 'plugin-check', ['xspeed'], /pr or dev/);
  refused('pr', 'plugin-check', [], /plugin's folder name first/);
  refused('pr', 'plugin-check', ['../xspeed'], /plugin's folder name first/);
  refused('pr', 'plugin-check', ['nothere'], /no plugin folder nothere/);
  for (const f of ['--path=/etc', '--require=/tmp/x.php', '--exec=phpinfo();', '--url=evil.test', '--ssh=host', '--http=x', 'xspeed2', '-v']) refused('pr', 'plugin-check', ['xspeed', f], /does not take/);
  for (const f of ['--exclude-directories=/etc', '--exclude-directories=../..', '--format=json;id', '--checks=a b']) refused('pr', 'plugin-check', ['xspeed', f], /is not plain/);
  assert.throws(() => j.status('../../etc'), /12 hex digits/);
  assert.throws(() => j.status('0123456789ab'), /no job/);
});

test('a limit is the table\'s or project.json\'s, between a minute and two hours; never the agent\'s', () => {
  assert.equal(COMMANDS['plugin-check'].limitS, 1800);
  assert.equal(limitOf('plugin-check', {}), 1800);
  assert.equal(limitOf('plugin-check', { wp_jobs: { 'plugin-check': { limit_s: 2400 } } }), 2400);
  assert.equal(limitOf('plugin-check', { wp_jobs: { 'plugin-check': { limit_s: 99999 } } }), 7200);
  assert.equal(limitOf('plugin-check', { wp_jobs: { 'plugin-check': { limit_s: 5 } } }), 1800);
  assert.equal(limitOf('plugin-check', { wp_jobs: { 'plugin-check': { limit_s: 'lots' } } }), 1800);
});

test('a job whose runner is gone is over, not "running" forever', () => {
  let t = 1_000_000;
  const j = jobs({ now: () => t, run: () => ({ pid: 0, unref() {} }) });
  const s = j.start('pr', 'plugin-check', ['xspeed']);
  assert.equal(j.status(s.id).state, 'running', 'its runner gets half a minute to write its pid');
  t += 31_000;
  assert.deepEqual([j.status(s.id).state, j.status(s.id).reason], ['stopped', 'its runner is gone (a restart)']);
});

test('isolated PHP always goes through the privileged launcher without a shell', () => {
  const php = '/path with spaces/php';
  assert.deepEqual(phpCommand(php, 60, true), ['/usr/bin/sudo', '-n', '--', '/usr/local/lib/miu/miu-isolate-php', '60', php]);
  assert.deepEqual(phpCommand(php, 60, false), [php]);
});
