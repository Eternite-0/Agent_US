import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSweBenchDataset } from './benchmark-swebench.mjs';
import { fetchSweBenchVerifiedDataset, selectSweBenchSubset } from '../src/evaluation/swebench-dataset-eval.js';

const expected = ['django__django-12209', 'sphinx-doc__sphinx-8035', 'django__django-12155',
  'sphinx-doc__sphinx-8721', 'django__django-12050'];
const [output, limitArg] = process.argv.slice(2);
const limit = Number(limitArg);
assert.ok(output && (limit === 1 || limit === 5), 'Expected summary path and smoke sample size');
const tmp = mkdtempSync(join(tmpdir(), 'dsh-reference-grade-'));
const source = join(tmp, 'dataset.jsonl');
const gradingDataset = join(tmp, 'grading-dataset.jsonl');
const predictions = join(tmp, 'predictions.reference.jsonl');
const script = fileURLToPath(new URL('./benchmark-swebench.mjs', import.meta.url));
try {
  await fetchSweBenchVerifiedDataset({ outputPath: source, includeGoldPatch: true });
  const selected = selectSweBenchSubset(loadSweBenchDataset(source), { preset: 'smoke-5', seed: 42 }).instances;
  assert.deepEqual(selected.map(x => x.instance_id), expected, 'Smoke-5 dataset changed');
  const cases = selected.slice(0, limit);
  const raw = new Map(readFileSync(source, 'utf8').trim().split(/\r?\n/).map(JSON.parse).map(r => [r.instance_id, r]));
  writeFileSync(gradingDataset, cases.map(r => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(predictions, cases.map(r => {
    const patch = raw.get(r.instance_id)?.patch;
    assert.ok(typeof patch === 'string' && patch.trim(), 'Missing published reference patch');
    return JSON.stringify({ instance_id: r.instance_id, model_name_or_path: 'published-reference-only', model_patch: patch });
  }).join('\n') + '\n', { mode: 0o600 });
  const proc = spawnSync(process.execPath, [script, '--eval-only', '--dataset', gradingDataset,
    '--predictions', predictions, '--docker-preset', 'epoch', '--pull', 'missing',
    '--container-memory', '3g', '--concurrency', '1', '--cleanup-images', '--output-dir', tmp], { stdio: 'inherit' });
  if (proc.error) throw proc.error;
  assert.equal(proc.status, 0, 'Reference evaluator exited abnormally');
  const rows = readFileSync(join(tmp, 'eval.reference.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const evidence = rows.map(({ instance_id, resolved, reason, exitCode, failToPassPassed, failToPassTotal,
    passToPassPassed, passToPassTotal }) => ({ instance_id, resolved, reason, exitCode, failToPassPassed, failToPassTotal,
    passToPassPassed, passToPassTotal }));
  writeFileSync(output, JSON.stringify({ source: 'published-gold-patch-no-model-not-benchmark', evidence }, null, 2));
  assert.deepEqual(rows.map(r => r.instance_id).sort(), expected.slice(0, limit).sort());
  assert.ok(rows.every(r => r.resolved === true && r.exitCode === 0 && r.failToPassTotal > 0),
    'A published reference patch did not pass the same isolated grader. No live run may start.');
} finally {
  // Never expose reference patches to the model or include them in artifacts.
  rmSync(tmp, { recursive: true, force: true });
}
