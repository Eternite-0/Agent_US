// Offline canary only. Treat the candidate as data; do not execute code from it.
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHardenedGit } from '../tools/benchmark-sandbox.js';

const LIMIT = 1024 * 1024;
const TARGET = 'tracked.txt';
const EXPECTED = Buffer.from('candidate\n');

export async function verifyDshCheckpointFixture({ patchFile, observation, trustedBaseline }) {
  const sha256 = observation?.sha256;
  const result = (state, details = {}) => ({
    schemaVersion: 1, check: 'offline-tracked-fixture-v1', state, ...details,
    ...(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) ? { sha256 } : {}),
  });
  if (observation?.state !== 'saved') return result('unavailable');
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? '') || !Number.isSafeInteger(observation.bytes)
      || observation.bytes < 1 || observation.bytes > LIMIT) return result('invalid_metadata');
  if (!Buffer.isBuffer(trustedBaseline) || trustedBaseline.length > LIMIT) return result('invalid_baseline');
  if (trustedBaseline.equals(EXPECTED)) return result('baseline_already_passes');

  let patch;
  try {
    const handle = await open(patchFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const meta = await handle.stat();
      if (!meta.isFile() || meta.size !== observation.bytes) return result('size_mismatch');
      const buffer = Buffer.alloc(meta.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== meta.size) return result('size_mismatch');
      patch = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return result('unavailable');
  }
  if (createHash('sha256').update(patch).digest('hex') !== sha256) return result('hash_mismatch');

  const root = await mkdtemp(join(tmpdir(), 'dsh-verify-fixture-'));
  try {
    const git = (args) => runHardenedGit(args, { cwd: root, timeoutMs: 2500, maxOutputBytes: 4096 });
    const target = join(root, TARGET);
    await writeFile(target, trustedBaseline, { flag: 'wx' });
    const copy = join(root, 'candidate.diff');
    await writeFile(copy, patch, { flag: 'wx', mode: 0o600 });
    const stat = await git(['apply', '--numstat', '-z', '--', copy]);
    if (stat.timedOut) return result('timeout');
    if (stat.exitCode !== 0 || stat.truncated || !/^\d+\t\d+\ttracked\.txt\0$/.test(stat.stdout)) return result('out_of_scope');
    const baselinePassed = (await readFile(target)).equals(EXPECTED);
    if (baselinePassed) return result('baseline_already_passes');
    const applied = await git(['apply', '--include=tracked.txt', '--', copy]);
    if (applied.timedOut) return result('timeout', { baselinePassed });
    if (applied.exitCode !== 0) return result('apply_failed', { baselinePassed });
    const meta = await lstat(target).catch(() => null);
    if (!meta?.isFile() || meta.size > LIMIT) return result('unexpected_output', { baselinePassed });
    const candidatePassed = (await readFile(target)).equals(EXPECTED);
    return result(candidatePassed ? 'verified' : 'check_failed', { baselinePassed, candidatePassed });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
