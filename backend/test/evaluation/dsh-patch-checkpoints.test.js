import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDshPatchCheckpoints } from '../../src/evaluation/dsh-patch-checkpoints.js';

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-checkpoints-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo');
  const artifacts = join(root, 'evidence');
  mkdirSync(workspace); mkdirSync(artifacts);
  const file = join(workspace, 'tracked.txt');
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
  writeFileSync(file, 'baseline\n');
  git('init', '-q');
  git('add', '--', 'tracked.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  return { workspace, artifacts, git, file, baseCommit: git('rev-parse', 'HEAD') };
}

test('retains an immutable previous diff when a later run restores the original working tree', async (t) => {
  const { workspace, artifacts, git, file, baseCommit } = repo(t);
  const rec = await openDshPatchCheckpoints({ workspaceRoot: workspace, artifactRoot: artifacts, baseCommit });
  await rec.capture('before_provider_request', 1);
  writeFileSync(file, 'real candidate\n');
  writeFileSync(join(workspace, 'scratch.txt'), 'untracked, not a saved candidate\n');
  const idx = readFileSync(join(workspace, '.git', 'index'));
  await rec.capture('before_provider_request', 2);
  await rec.capture('before_provider_request', 3);
  assert.deepEqual(idx, readFileSync(join(workspace, '.git', 'index')));
  writeFileSync(file, 'baseline\n');
  await rec.capture('after_runtime');
  const state = await rec.seal();
  assert.deepEqual(state.observations.map(r => r.state), ['clean', 'saved', 'seen', 'clean']);
  const immutable = join(artifacts, state.batchId, state.observations[1].sha256 + '.diff');
  assert.equal(readdirSync(join(artifacts, state.batchId)).length, 1);
  assert.match(readFileSync(immutable, 'utf8'), /^\+real candidate$/m);
  assert.doesNotMatch(readFileSync(immutable, 'utf8'), /scratch.txt/);
  git('apply', '--check', immutable);
  assert.equal(readFileSync(file, 'utf8'), 'baseline\n');
  assert.doesNotMatch(JSON.stringify(state), /scratch.txt|real candidate|tracked.txt|fixture@example/);
  await assert.rejects(rec.capture('after_runtime'), /closed/);
});

test('refuses unsafe references and does not persist an oversized or over-quota diff', async (t) => {
  const { workspace, artifacts, file, baseCommit } = repo(t);
  await assert.rejects(openDshPatchCheckpoints({ workspaceRoot: workspace, artifactRoot: workspace, baseCommit }), /outside/);
  await assert.rejects(openDshPatchCheckpoints({ workspaceRoot: workspace, artifactRoot: artifacts, baseCommit: 'HEAD' }), /pinned/);
  const rec = await openDshPatchCheckpoints({ workspaceRoot: workspace, artifactRoot: artifacts, baseCommit, maxPatches: 1, maxPatchBytes: 400 });
  writeFileSync(file, 'x'.repeat(5000) + '\n');
  await rec.capture('before_provider_request', 1);
  writeFileSync(file, 'small\n');
  await rec.capture('before_provider_request', 2);
  writeFileSync(file, 'small and different\n');
  await rec.capture('before_provider_request', 3);
  const ev = await rec.seal();
  assert.deepEqual(ev.observations.map(r => r.state), ['oversized', 'saved', 'limit']);
  assert.equal(readdirSync(join(artifacts, ev.batchId)).length, 1);
});
