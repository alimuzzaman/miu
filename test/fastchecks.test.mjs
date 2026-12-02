import assert from 'node:assert/strict';
import test from 'node:test';
import { createFastChecks, runFastCommand } from '../lib/fastchecks.mjs';

test('the command timeout stops the process group and records the deadline', async () => {
  const result = await runFastCommand({
    cmd: 'printf started; sleep 30; printf finished',
    timeout_seconds: 1,
  }, process.cwd(), process.env);
  assert.equal(result.status, 124);
  assert.equal(result.timeoutSeconds, 1);
  assert.equal(result.out, 'started');
});

test('a command exit is distinct from the runner timeout', async () => {
  assert.deepEqual(
    await runFastCommand({ cmd: 'echo test; exit 124' }, process.cwd(), process.env),
    { status: 124, out: 'test\n' },
  );
  for (const timeout_seconds of [0, 3601, '1800', 1.5, null]) {
    const result = await runFastCommand({ cmd: 'exit 1', timeout_seconds }, process.cwd(), process.env);
    assert.match(result.notRun, /integer from 1 to 3600/);
  }
});

test('a PR timeout is reported without starting a base-branch comparison', async () => {
  const logs = [];
  const fast = createFastChecks({
    checks: [{ label: 'PHP tests' }], write: () => {}, log: (line) => logs.push(line),
  });
  await fast.runAll({
    prDir: 'pr',
    devDir: () => assert.fail('a timeout must not start the baseline'),
    run: async () => ({ status: 124, timeoutSeconds: 1800, out: 'PHPUnit started' }),
  });
  assert.match(fast.lines.get('PHP tests'), /timed out after 1800s\. No result\./);
  assert.match(fast.lines.get('PHP tests'), /PHPUnit started/);
  assert.deepEqual(logs, ['check PHP tests: running', 'check PHP tests: timed out after 1800s']);
});

test('a baseline timeout leaves the PR failure without a comparison', async () => {
  const logs = [];
  const fast = createFastChecks({
    checks: [{ label: 'PHP tests' }], write: () => {}, log: (line) => logs.push(line),
  });
  await fast.runAll({
    prDir: 'pr', devDir: () => 'dev',
    run: async (_, dir) => dir === 'pr'
      ? { status: 1, out: 'Assertion failed' }
      : { status: 124, timeoutSeconds: 1800, out: 'PHPUnit started' },
  });
  assert.match(fast.lines.get('PHP tests'), /FAILED \(exit 1\), dev timed out after 1800s\. No comparison\./);
  assert.match(fast.lines.get('PHP tests'), /Assertion failed/);
  assert.equal(logs.at(-1), 'check PHP tests: timed out on dev after 1800s');
});
