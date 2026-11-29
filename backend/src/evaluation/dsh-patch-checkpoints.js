import { createHash } from 'node:crypto';
import { chmod, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { runHardenedGit } from '../tools/benchmark-sandbox.js';

const MAX_PATCH_BYTES = 1024 * 1024;
const MAX_PATCHES = 16;
const MAX_OBSERVATIONS = 128;

// Observe tracked Git changes only. Never stage, modify an evaluation result,
// run tests or send any benchmark oracle result back to the worker.
export async function openDshPatchCheckpoints({ workspaceRoot, artifactRoot, baseCommit,
  maxPatchBytes = MAX_PATCH_BYTES, maxPatches = MAX_PATCHES } = {}) {
  if (!/^[0-9a-f]{40}$/i.test(baseCommit ?? '')) throw new Error('A pinned Git commit is required for checkpoints');
  if (!Number.isInteger(maxPatchBytes) || maxPatchBytes < 128 || maxPatchBytes > MAX_PATCH_BYTES
      || !Number.isInteger(maxPatches) || maxPatches < 1 || maxPatches > MAX_PATCHES) {
    throw new Error('Invalid patch checkpoint limits');
  }
  const [workspace, root] = await Promise.all([realpath(workspaceRoot), realpath(artifactRoot)]);
  const location = relative(workspace, root);
  if (!location || (!isAbsolute(location) && location !== '..' && !location.startsWith('..' + sep))) {
    throw new Error('Checkpoint storage must be outside the worker workspace');
  }
  const dir = await mkdtemp(join(root, 'dsh-patches-'));
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  const batchId = relative(root, dir);
  const already = new Set();
  const observations = [];
  let omittedObservations = 0;
  let pending = null;
  let sealed = false;
  const record = (event) => {
    const cap = event.boundary === 'after_runtime' ? MAX_OBSERVATIONS : MAX_OBSERVATIONS - 1;
    if (observations.length >= cap) omittedObservations++;
    else observations.push(event);
  };

  async function readTrackedDiff(boundary, request) {
    const scope = { boundary, request };
    try {
      const result = await runHardenedGit([
        '--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--binary',
        '--full-index', '--ignore-submodules=all', baseCommit, '--', '.',
      ], { cwd: workspace, timeoutMs: 1500, maxOutputBytes: maxPatchBytes + 1 });
      if (result.exitCode !== 0) return record({ ...scope, state: result.timedOut ? 'timeout' : 'git_error' });
      const patch = Buffer.from(result.stdout, 'utf8');
      if (result.truncated || patch.length > maxPatchBytes) return record({ ...scope, state: 'oversized' });
      if (!patch.length) return record({ ...scope, state: 'clean' });
      const sha256 = createHash('sha256').update(patch).digest('hex');
      if (already.has(sha256)) return record({ ...scope, state: 'seen', sha256, bytes: patch.length });
      if (already.size >= maxPatches) return record({ ...scope, state: 'limit', sha256, bytes: patch.length });
      await writeFile(join(dir, sha256 + '.diff'), patch, { flag: 'wx', mode: 0o600 });
      already.add(sha256);
      return record({ ...scope, state: 'saved', sha256, bytes: patch.length });
    } catch {
      return record({ ...scope, state: 'capture_error' });
    }
  }
  return {
    async capture(boundary, request = null) {
      if (!['before_provider_request', 'after_runtime'].includes(boundary)
          || (boundary === 'before_provider_request' && !(Number.isSafeInteger(request) && request > 0))
          || (boundary === 'after_runtime' && request !== null)) throw new Error('Invalid checkpoint boundary');
      if (sealed) throw new Error('Checkpoint recorder is closed');
      if (pending) {
        if (boundary !== 'after_runtime') return record({ boundary, request, state: 'overlapping_request' });
        await pending;
      }
      if (observations.length >= MAX_OBSERVATIONS - 1 && boundary !== 'after_runtime') {
        omittedObservations++;
        return;
      }
      pending = readTrackedDiff(boundary, request);
      try { await pending; } finally { pending = null; }
    },
    async seal() {
      sealed = true;
      if (pending) await pending;
      const ordered = [...observations].sort((a, b) => (a.request ?? Infinity) - (b.request ?? Infinity));
      return { schemaVersion: 1, scope: 'tracked_diff', batchId, omittedObservations, observations: ordered };
    },
  };
}
