import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, expectedArg, model, maxStepsArg, mode] = process.argv.slice(2);
const expected = expectedArg ? Number(expectedArg) : null;
const maxSteps = Number(maxStepsArg ?? 60);
const legacy = mode === '--archived-before-termination-schema';
if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || (mode && !legacy)) throw new Error('Invalid verification parameters');
const arms = ['dsh_original', 'dsh_aci'];
const pair = new Map();
const sessions = new Set();
const failures = [];
const sum = (rows, key) => rows.reduce((n, row) => n + (row[key] ?? 0), 0);
const check = (condition, label) => { if (!condition) failures.push(label); };

for (const arm of arms) {
  const rows = readFileSync(join(dir, `telemetry.${arm}.jsonl`), 'utf8')
    .split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  check(rows.length > 0 && (expected === null || rows.length === expected), `${arm}: unexpected record count`);
  const seen = new Set();
  for (const row of rows) {
    const label = `${arm}/${row.instance_id}`;
    check(typeof row.instance_id === 'string' && row.instance_id.length > 0 && !seen.has(row.instance_id), `${label}: missing or duplicate instance`);
    seen.add(row.instance_id);
    check(row.arm === arm && row.runtime === 'deepseek-harness-headless' && row.aciEnabled === (arm === 'dsh_aci') && row.model === model, `${label}: incorrect arm, runtime, or model`);
    check(typeof row.dshSessionId === 'string' && row.dshSessionId.length > 0 && !sessions.has(row.dshSessionId), `${label}: missing or reused session`);
    sessions.add(row.dshSessionId);
    const clean = row.status === 'completed' && !row.error && row.stepBudgetExceeded !== true;
    const budgetStop = (row.status === 'budget_exhausted' || (legacy && row.status === 'failed'))
      && row.stepBudgetExceeded === true && row.steps === maxSteps
      && row.error === `DSH Headless exceeded maxSteps=${maxSteps} at step ${maxSteps + 1}`;
    check(Number.isSafeInteger(row.steps) && row.steps > 0 && row.steps <= maxSteps && (clean || budgetStop),
      `${label}: headless execution incomplete or invalid budget stop`);
    if (!legacy) check(Number.isSafeInteger(row.aciToolSchemaRequests) && row.aciToolSchemaRequests >= 0
      && row.aciToolSchemaRequests <= row.providerRequests
      && (arm === 'dsh_aci' ? row.aciToolSchemaRequests > 0 : row.aciToolSchemaRequests === 0),
      `${label}: ACI tools not isolated at the provider boundary`);
    check(Number.isSafeInteger(row.testbedBridge?.accepted) && Number.isSafeInteger(row.testbedBridge?.succeeded)
      && row.testbedBridge.succeeded > 0 && row.testbedBridge.accepted >= row.testbedBridge.succeeded,
      `${label}: no verified successful testbed command`);
    const evidence = Array.isArray(row.providerUsageEvidence) ? row.providerUsageEvidence : [];
    const reported = evidence.filter(r => Number.isSafeInteger(r.cacheEligibleInputTokens));
    check(evidence.length > 0 && evidence.length === row.providerRequests && evidence.some(r => r.statusCode >= 200 && r.statusCode < 300 && r.inputTokens > 0 && r.outputTokens > 0 && r.rawUsage && Object.keys(r.rawUsage).length > 0), `${label}: no counted successful provider response with raw usage`);
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
      check(sum(evidence, key) === row[key], `${label}: ${key} cannot be reproduced`);
    }
    check(reported.length === row.cacheReportedRequests, `${label}: cache reporting coverage mismatch`);
    const eligible = reported.length ? sum(reported, 'cacheEligibleInputTokens') : null;
    const read = sum(reported, 'cacheReadTokens');
    const rate = eligible > 0 ? Number(Math.min(1, read / eligible).toFixed(4)) : null;
    check(row.cacheEligibleInputTokens === eligible && row.cacheHitRate === rate && row.cacheStatus === (eligible > 0 ? 'available' : 'missing'), `${label}: cache denominator/rate mismatch`);
    if (arm === 'dsh_original') pair.set(row.instance_id, true);
    else check(pair.delete(row.instance_id), `${label}: missing matching Original row`);
  }
}
check(pair.size === 0, 'Original rows without matching ACI rows');
for (const failure of failures) console.error(failure);
if (failures.length) process.exitCode = 1;
else console.log('Paired runtime evidence passed; task resolution and cache coverage are separate.');
