import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

test('a later passing candidate at storage quota is identified, never marked recoverable', async (t) => {
  const r = repo(t);
  const rec = await openDshPatchCheckpoints({ workspaceRoot: r.workspace, artifactRoot: r.artifacts,
    baseCommit: r.baseCommit, maxPatches: 1 });
  const check = (cwd) => spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {readFileSync} from 'node:fs'; process.exit(readFileSync('tracked.txt','utf8') === 'passing\\n' ? 0 : 1);"],
  { cwd, timeout: 5000 }).status;
  assert.equal(check(r.workspace), 1);
  writeFileSync(r.file, 'first failing candidate\n');
  await rec.capture('before_provider_request', 1);
  assert.equal(check(r.workspace), 1);
  writeFileSync(r.file, 'passing\n');
  // Use a separate fixture checkout for the public check, without the recorder
  // gaining access to any test result or supplying candidate-selection advice.
  const verification = repo(t);
  const exactDiff = execFileSync('git', ['diff', '--binary', '--full-index', r.baseCommit, '--', '.'], { cwd: r.workspace });
  const verificationPatch = join(verification.artifacts, 'candidate.diff');
  writeFileSync(verificationPatch, exactDiff);
  assert.equal(check(verification.workspace), 1);
  verification.git('apply', '--check', verificationPatch);
  verification.git('apply', verificationPatch);
  assert.equal(check(verification.workspace), 0);
  const sha = createHash('sha256').update(exactDiff).digest('hex');
  await rec.capture('before_provider_request', 2);
  writeFileSync(r.file, 'baseline\n');
  await rec.capture('after_runtime');
  const ev = await rec.seal();
  assert.deepEqual(ev.observations.map(x => x.state), ['saved', 'limit', 'clean']);
  assert.equal(ev.observations[1].sha256, sha);
  assert.equal(ev.observations[1].bytes, exactDiff.length);
  assert.ok(!readdirSync(join(r.artifacts, ev.batchId)).includes(sha + '.diff'));
});

test('a saturated observation log still reports the final runtime boundary', async (t) => {
  const r = repo(t);
  const rec = await openDshPatchCheckpoints({ workspaceRoot: r.workspace, artifactRoot: r.artifacts,
    baseCommit: r.baseCommit, maxPatches: 1 });
  for (let i = 1; i <= 130; i++) await rec.capture('before_provider_request', i);
  writeFileSync(r.file, 'changed at final boundary\n');
  await rec.capture('after_runtime');
  const ev = await rec.seal();
  assert.equal(ev.omittedObservations, 3);
  assert.equal(ev.observations.length, 128);
  assert.equal(ev.observations.at(-1).boundary, 'after_runtime');
  assert.equal(ev.observations.at(-1).state, 'saved');
});

test('offline verifier checks on an independent tree and rejects bad evidence', async (t) => {
  const { verifyDshCheckpointFixture } = await import('../../src/evaluation/dsh-checkpoint-fixture-verifier.js');
  const r = repo(t);
  const trustedBaseline = Buffer.from('baseline\n');
  const patchFile = join(r.artifacts, 'candidate.diff');
  const mkObservation = () => {
    const diff = execFileSync('git', ['diff', '--binary', '--full-index', r.baseCommit, '--', '.'], { cwd: r.workspace });
    writeFileSync(patchFile, diff);
    return { state: 'saved', bytes: diff.length, sha256: createHash('sha256').update(diff).digest('hex') };
  };
  writeFileSync(r.file, 'candidate\n');
  const observation = mkObservation();
  let input = { patchFile, observation, trustedBaseline };
  // Reset the worker. The verifier may only use the separately supplied base.
  writeFileSync(r.file, trustedBaseline);
  const good = await verifyDshCheckpointFixture(input);
  assert.deepEqual(good, { schemaVersion: 1, check: 'offline-tracked-fixture-v1', state: 'verified',
    sha256: observation.sha256, baselinePassed: false, candidatePassed: true });
  assert.deepEqual(readFileSync(r.file), trustedBaseline);
  for (const [override, state] of [
    [{ trustedBaseline: Buffer.from('candidate\n') }, 'baseline_already_passes'],
    [{ trustedBaseline: Buffer.from('unrelated\n') }, 'apply_failed'],
    [{ patchFile: patchFile + '-missing' }, 'unavailable'],
    [{ observation: { ...observation, state: 'limit' } }, 'unavailable'],
    [{ observation: { ...observation, bytes: 2 ** 21 } }, 'invalid_metadata'],
    [{ observation: { ...observation, bytes: observation.bytes + 1 } }, 'size_mismatch'],
    [{ observation: { ...observation, sha256: 'a'.repeat(64) } }, 'hash_mismatch'],
  ]) {
    assert.equal((await verifyDshCheckpointFixture({ ...input, ...override })).state, state);
  }
  writeFileSync(r.file, 'different\n');
  assert.equal((await verifyDshCheckpointFixture({ ...input, observation: mkObservation() })).state, 'check_failed');
  writeFileSync(join(r.workspace, 'other.txt'), 'additional change\n');
  r.git('add', '--', 'other.txt');
  assert.equal((await verifyDshCheckpointFixture({ ...input, observation: mkObservation() })).state, 'out_of_scope');
});
