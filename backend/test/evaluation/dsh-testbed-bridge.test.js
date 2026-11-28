import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { startDshTestbedBridge } from '../../src/evaluation/dsh-testbed-bridge.js';

test('bridge refuses testbeds without network isolation or an assigned container', async () => {
  await assert.rejects(startDshTestbedBridge({ network: 'bridge' }), /network-none/);
  await assert.rejects(startDshTestbedBridge({ isSweBenchContainer: true, network: 'none' }), /already assigned/);
});

test('Bash bridge forwards to exactly its bound testbed and rejects outside cwd', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'testbed-bridge-fixture-'));
  const calls = [];
  const bridge = await startDshTestbedBridge({
    isSweBenchContainer: true,
    network: 'none',
    containerId: 'fixture-assigned-by-harness',
    mapHostCwdToContainer(cwd) {
      if (cwd !== root) throw new Error('outside');
      return '/testbed';
    },
    async run(command, cwd, options) {
      calls.push({ command, cwd, timeoutMs: options.timeoutMs, enforceContainerTimeout: options.enforceContainerTimeout });
      return { stdout: 'testbed-only\n', exitCode: 0 };
    },
  }, { shimRoot: tmpdir(), timeoutMs: 2500 });
  const bin = join(bridge.shimBinDir, 'bash');
  try {
    const ex = promisify(execFile);
    const r = await ex(bin, ['-c', 'pwd'], { cwd: root });
    assert.equal(r.stdout, 'testbed-only\n');
    await assert.rejects(ex(bin, ['-c', 'pwd'], { cwd: tmpdir() }), /Invalid testbed command or cwd/);
    assert.deepEqual(calls, [{ command: 'pwd', cwd: root, timeoutMs: 2500, enforceContainerTimeout: true }]);
    assert.deepEqual(bridge.snapshot(), { accepted: 1, succeeded: 1, rejected: 1 });
  } finally {
    await bridge.close();
    rmSync(root, { recursive: true, force: true });
  }
});
