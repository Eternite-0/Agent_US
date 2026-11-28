import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../../scripts/verify-dsh-paired-evidence.mjs', import.meta.url));
const arms = ['dsh_original', 'dsh_aci'];
const model = 'test-model';
const row = (arm) => ({
  instance_id: 'instance-1', arm, model, status: 'completed', steps: 1,
  runtime: 'deepseek-harness-headless', dshSessionId: arm, aciEnabled: arm === 'dsh_aci',
  inputTokens: 100, outputTokens: 10, providerRequests: 1, aciToolSchemaRequests: arm === 'dsh_aci' ? 1 : 0,
  testbedBridge: { accepted: 1, succeeded: 1, rejected: 0 },
  cacheReadTokens: 0, cacheWriteTokens: 0, cacheReportedRequests: 1,
  cacheEligibleInputTokens: 100, cacheStatus: 'available', cacheHitRate: 0,
  providerUsageEvidence: [{
    statusCode: 200, stream: true, inputTokens: 100, outputTokens: 10,
    cacheReadTokens: 0, cacheWriteTokens: null, cacheEligibleInputTokens: 100,
    rawUsage: { prompt_tokens: 100, completion_tokens: 10 },
  }],
});
function run(rows, expected = '1', ...options) {
  const directory = mkdtempSync(join(tmpdir(), 'paired-evidence-test-'));
  try {
    for (const [i, arm] of arms.entries()) {
      writeFileSync(join(directory, `telemetry.${arm}.jsonl`), rows[i].map(item => JSON.stringify(item)).join('\n'));
    }
    return spawnSync(process.execPath, [script, directory, expected, model, ...options], { encoding: 'utf8' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('accepts independent sessions and distinguishes explicit zero from missing cache usage', () => {
  const [original, aci] = arms.map(row);
  aci.providerUsageEvidence[0].cacheReadTokens = null;
  aci.providerUsageEvidence[0].cacheEligibleInputTokens = null;
  Object.assign(aci, { cacheReportedRequests: 0, cacheEligibleInputTokens: null, cacheStatus: 'missing', cacheHitRate: null });
  const result = run([[original], [aci]]);
  assert.equal(result.status, 0, result.stderr);
});

test('rejects green workflow evidence without sessions, usage, or a matched pair', () => {
  const [original, aci] = arms.map(row);
  Object.assign(aci, { instance_id: 'wrong', dshSessionId: null, providerUsageEvidence: [], status: 'failed' });
  const result = run([[original], [aci]]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing or reused session/);
  assert.match(result.stderr, /no counted successful provider response/);
  assert.match(result.stderr, /missing matching Original row/);
});

test('rejects incorrect cache hit rate or number of samples', () => {
  const [original, aci] = arms.map(row);
  aci.cacheHitRate = 0.8;
  const result = run([[original], [aci]], '5');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unexpected record count/);
  assert.match(result.stderr, /cache denominator\/rate mismatch/);
});

test('rejects a live arm with no verified testbed command', () => {
  const [original, aci] = arms.map(row);
  aci.testbedBridge.succeeded = 0;
  const result = run([[original], [aci]]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no verified successful testbed command/);
});

test('accepts only exact step-budget termination, not a crash or an over-budget run', () => {
  const [original, aci] = arms.map(row);
  Object.assign(aci, { status: 'budget_exhausted', stepBudgetExceeded: true, steps: 60,
    error: 'DSH Headless exceeded maxSteps=60 at step 61' });
  assert.equal(run([[original], [aci]]).status, 0);
  aci.status = 'failed';
  assert.equal(run([[original], [aci]]).status, 1);
  assert.equal(run([[original], [aci]], '1', '60', '--archived-before-termination-schema').status, 0);
  aci.status = 'budget_exhausted';
  aci.error = 'DSH Headless timed out';
  assert.equal(run([[original], [aci]]).status, 1);
  aci.error = 'DSH Headless exceeded maxSteps=60 at step 61';
  aci.steps = 61;
  assert.equal(run([[original], [aci]]).status, 1);
});

test('rejects missing ACI tool exposure or baseline contamination', () => {
  const [original, aci] = arms.map(row);
  aci.aciToolSchemaRequests = 0;
  original.aciToolSchemaRequests = 1;
  const result = run([[original], [aci]]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.match(/ACI tools not isolated/g)?.length, 2);
});
