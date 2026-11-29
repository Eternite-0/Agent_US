import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(new URL('./dsh-paired-50-cases.json', import.meta.url),'utf8'));
const ids = manifest.cases.map(r=>r.instance_id).sort();
assert.equal(ids.length,50);
assert.equal(new Set(ids).size,50);
const seen = new Set();
for (const arm of ['dsh_original','dsh_aci']) {
  const files = ['predictions','telemetry','eval'].map(type => {
    const rows = readFileSync(join(dir,`${type}.${arm}.jsonl`),'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    assert.deepEqual(rows.map(r=>r.instance_id).sort(),ids,`${arm}/${type}: missing, added or duplicated task(s)`);
    return new Map(rows.map(r=>[r.instance_id,r]));
  });
  for (const id of ids) {
    const [patch, tele, grade] = files.map(m=>m.get(id));
    const tag = `${arm}/${id}`;
    assert.ok(tele.dshSessionId && !seen.has(tele.dshSessionId), `${tag}: missing or reused session`);
    seen.add(tele.dshSessionId);
    assert.equal(Buffer.byteLength(patch.model_patch,'utf8'),tele.patchBytes,`${tag}: patch mismatch`);
    assert.ok(typeof grade.resolved==='boolean' && tele.resolved===grade.resolved && tele.evalReason===grade.reason,`${tag}: grade missing/mismatch`);
    assert.ok(['resolved','failed_tests','empty_patch','patch_apply_failed'].includes(grade.reason),`${tag}: invalid grading environment: ${grade.reason}`);
    if (grade.resolved) {
      assert.ok(grade.exitCode === 0 && Number.isSafeInteger(grade.failToPassTotal) && grade.failToPassTotal > 0
        && Number.isSafeInteger(grade.passToPassTotal) && grade.passToPassTotal >= 0
        && grade.failToPassPassed === grade.failToPassTotal && grade.passToPassPassed === grade.passToPassTotal,
      `${tag}: positive verdict without complete declared test passes`);
    }
    assert.ok(tele.providerRequests>0 && tele.providerUsageEvidence?.length===tele.providerRequests
      && tele.providerUsageEvidence.some(r=>r.statusCode>=200&&r.statusCode<300&&r.inputTokens>0),`${tag}: upstream evidence unavailable`);
  }
}
console.log('Verified all 50 paired cases, 100 grading records and unique DSH sessions; runtime acceptance is a separate gate.');
