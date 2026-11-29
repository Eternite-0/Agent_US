import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSweBenchCliArgs, runSweBenchBenchmark, sliceInstancesForShard } from './benchmark-swebench.mjs';
import { redactSecrets } from '../src/envelope.js';
import { evaluateSweBenchPredictions, fetchSweBenchVerifiedDataset, SWEBENCH_HF_FULL_DATASET_ID } from '../src/evaluation/swebench-dataset-eval.js';

const manifest = JSON.parse(readFileSync(new URL('./dsh-paired-50-cases.json', import.meta.url), 'utf8'));
const expected = manifest.cases;
assert.equal(manifest.source, SWEBENCH_HF_FULL_DATASET_ID);
assert.equal(expected.length, 50);
assert.equal(new Set(expected.map(x => x.instance_id)).size, 50);
const [datasetOut, mode, shard, gradeOut] = process.argv.slice(2);
const timing = mode === '--timing-reference';
assert.ok(datasetOut && (mode === '--dataset-only' || ((mode === '--reference' || timing) && /^[1-5]\/5$/.test(shard) && gradeOut)));
const gradeMode = mode === '--reference' || timing;
const tmp = mkdtempSync(join(tmpdir(), 'dsh-functional-50-'));
const rawFile = join(tmp, 'raw.jsonl');
const jsonl = (rows) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const sha = s => createHash('sha256').update(s).digest('hex');
try {
  await fetchSweBenchVerifiedDataset({ outputPath: rawFile, datasetId: manifest.source, includeGoldPatch: gradeMode });
  const all = new Map(readFileSync(rawFile, 'utf8').trim().split(/\r?\n/).map(JSON.parse).map(row => [row.instance_id, row]));
  const clean = expected.map(entry => {
    const r = all.get(entry.instance_id);
    assert.ok(r && r.base_commit === entry.base_commit && sha(r.problem_statement) === entry.prompt_sha256
      && sha(r.test_patch) === entry.test_patch_sha256, `Frozen data mismatch: ${entry.instance_id}`);
    const { patch, ...runtime } = r;
    return runtime;
  });
  writeFileSync(datasetOut, jsonl(clean), { mode: 0o600 });
  if (gradeMode) {
    let cases = sliceInstancesForShard(clean, shard);
    assert.equal(cases.length, 10);
    if (timing) {
      cases = cases.filter(r => r.instance_id === 'matplotlib__matplotlib-20859');
      assert.equal(cases.length, 1);
    }
    const ds = join(tmp, 'grader.jsonl');
    const pred = join(tmp, 'predictions.reference.jsonl');
    writeFileSync(ds, jsonl(cases));
    writeFileSync(pred, jsonl(cases.map(({ instance_id }) => {
      const model_patch = all.get(instance_id).patch;
      assert.ok(typeof model_patch === 'string' && model_patch.trim(), `Missing reference: ${instance_id}`);
      return { instance_id, model_name_or_path: 'published-reference-only', model_patch };
    })), { mode: 0o600 });
    const diag = new Map();
    const run = () => runSweBenchBenchmark(parseSweBenchCliArgs(['--eval-only','--dataset',ds,'--predictions',pred,
      '--docker-preset','epoch','--pull','missing','--container-memory','3g','--concurrency','1',
      '--output-dir',tmp, ...(!timing ? ['--cleanup-images'] : [])]), {
      evaluateSweBenchPredictions: opts => evaluateSweBenchPredictions({ ...opts, strictTestCoverage: true,
        onFailedTestOutput(id, output) {
          const s = redactSecrets(String(output));
          const relevant = s.split(/\r?\n/).filter(line => /not found:|no match in any|no tests ran|ModuleNotFoundError|ERROR(?:[:\s])|ImportError|^FAILED |^SKIPPED /i.test(line));
          const assertion = s.split(/\r?\n/).filter(line => /DID NOT WARN|Failed:|AssertionError|test_warn_big_data_best_loc/.test(line)).slice(-30);
          relevant.unshift(...assertion);
          const sample = s.length <= 6800 ? s : s.slice(0, 4000) + '\n[truncated]\n' + s.slice(-2800);
          diag.set(id, { relevant: [...new Set(relevant)].slice(0, 40).map(line => line.slice(0, 500)), sample });
        },
      }),
    });
    const attempts = [];
    for (let i = 0; i < (timing ? 3 : 1); i++) {
      diag.clear();
      await run();
      const rows = readFileSync(join(tmp,'eval.reference.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse);
      attempts.push(rows.map(r => ({...r, failureOutput:diag.get(r.instance_id) ?? null})));
    }
    const grades = attempts.at(-1);
    const evidence = grades.map(r => ({
      instance_id:r.instance_id, resolved:r.resolved, reason:r.reason, exitCode:r.exitCode,
      failToPassPassed:r.failToPassPassed, failToPassTotal:r.failToPassTotal,
      passToPassPassed:r.passToPassPassed, passToPassTotal:r.passToPassTotal, passToPassFailed:r.passToPassFailed,
      ...(r.gradingCpuQuota ? { gradingCpuQuota:r.gradingCpuQuota } : {}),
      ...(r.referenceTestPlan ? { referenceTestPlan:r.referenceTestPlan } : {}),
      ...(!r.resolved || r.exitCode !== 0 || r.passToPassPassed !== r.passToPassTotal
        ? { failedTests:r.failedTests, error:r.error ? redactSecrets(String(r.error)) : null,
          failureOutput:r.failureOutput } : {}),
    }));
    writeFileSync(gradeOut, JSON.stringify({ source:'published-reference-only-no-model', cohort:manifest.cohort, shard, evidence,
      ...(timing ? { timingAttempts: attempts.map(items => items.map(({ commands, passedTests, failedTests, ...row }) => row)) } : {}),
    },null,2)+'\n');
    assert.deepEqual(grades.map(r=>r.instance_id).sort(),cases.map(r=>r.instance_id).sort());
    if (timing) assert.ok(attempts.every(rows => rows.length === 1
      && rows[0].instance_id === cases[0].instance_id && rows[0].gradingCpuQuota === '0.25'),
      'Missing grading CPU quota evidence');
    assert.ok(attempts.flat().every(r=>r.resolved===true && r.exitCode===0 && r.failToPassTotal>0
      && r.failToPassPassed===r.failToPassTotal && r.passToPassPassed===r.passToPassTotal),
      'At least one frozen-case reference or declared regression did not pass; paid stage blocked.');
    // Freeze these exact test IDs before any model call. Keep the full ordered
    // dataset for deterministic sharding; only the assigned shard gets graded here.
    const plans = new Map(grades.filter(r => r.referenceTestPlan).map(r => [r.instance_id, r.referenceTestPlan]));
    writeFileSync(datasetOut, jsonl(clean.map(c => {
      const plan = plans.get(c.instance_id);
      return plan ? { ...c, FAIL_TO_PASS:plan.failToPassTargets, PASS_TO_PASS:plan.passToPassTargets } : c;
    })), { mode: 0o600 });
  }
} finally { rmSync(tmp,{recursive:true,force:true}); }
