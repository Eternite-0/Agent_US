import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { verifyDshCheckpointFixture } from '../src/evaluation/dsh-checkpoint-fixture-verifier.js';
import { SweBenchDockerAdapter } from '../src/evaluation/swebench-docker.js';
import { runExternalSweBenchArm } from '../src/evaluation/swebench-external-agents.js';

const [evidencePath, mode] = process.argv.slice(2);
const checkpointFixture = mode === '--checkpoint-docker' || mode === '--checkpoint';
const withDocker = mode === '--docker' || mode === '--checkpoint-docker';
const budgetFixture = mode === '--budget';
const maxSteps = budgetFixture ? 1 : 3;
if (!evidencePath) throw new Error('Expected evidence file path');
const model = process.env.INPUT_MODEL || 'deepseek-v4.1-flash';
const observations = [];
const issues = [];
const marker = 'dsh-offline-shell-canary';
let sent = 0;
let toolSent = false;
let fixtureEdits = 0;
let exchange = [];
let toolResultObserved = false;
let provenDockerCwd = false;
const fixture = createServer(async (req, res) => {
  try {
    let text = '';
    for await (const chunk of req) text += chunk.toString('utf8');
    const body = JSON.parse(text);
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || body.model !== model) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'unexpected fixture route or model' } }));
      return;
    }
    sent++;
    const aciTools = ['aci_status', 'aci_expand'].every(name => (body.tools ?? []).some(item => item.function?.name === name));
    const hasBash = (body.tools ?? []).some(item => item.function?.name === 'bash');
    const tool = hasBash && (checkpointFixture ? fixtureEdits < 2 : !toolSent);
    const editRound = fixtureEdits;
    if (tool && checkpointFixture) fixtureEdits++;
    toolSent ||= tool;
    const tools = (body.messages ?? []).filter(m => m.role === 'tool');
    toolResultObserved ||= tools.some(m => JSON.stringify(m.content).includes(marker));
    provenDockerCwd ||= tools.some(m => JSON.stringify(m.content).includes('/testbed'));
    exchange.push({ hasBash, aciTools, toolDispatched: tool, toolResponses: tools.map(m => JSON.stringify(m.content).slice(0, 600)) });
    const head = { id: `chatcmpl-offline-${sent}`, created: 1, model };
    const shellCanary = withDocker
      ? `test ! -S /var/run/docker.sock && pwd && printf '%s\\n' '${marker}'`
      : `printf '%s\\n' '${marker}'`;
    const command = checkpointFixture && tool
      ? `printf '%s\\n' '${editRound === 0 ? 'candidate' : 'baseline'}' > tracked.txt && ${shellCanary}`
      : shellCanary;
    const call = { id: `call_offline_${sent}`, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ description: 'Run the deterministic offline canary', command }) } };
    const message = tool ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'Offline preflight completed.' };
    const finishReason = tool ? 'tool_calls' : 'stop';
    const usage = { prompt_tokens: 24, completion_tokens: 5, total_tokens: 29, prompt_tokens_details: { cached_tokens: 0 } };
    if (body.stream === true) {
      const event = (choices, extra = {}) => ({ ...head, object: 'chat.completion.chunk', choices, ...extra });
      const events = [
        event([{ index: 0, delta: tool ? { role: 'assistant', tool_calls: [{ index: 0, ...call }] } : message, finish_reason: null }]),
        event([{ index: 0, delta: {}, finish_reason: finishReason }]),
        event([], { usage }),
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ...head, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finishReason }], usage,
      }));
    }
  } catch {
    res.writeHead(400).end();
  }
});

try {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const endpoint = `http://127.0.0.1:${fixture.address().port}/v1`;
  for (const arm of ['dsh_original', 'dsh_aci']) {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'dsh-paired-offline-'));
    const checkpointRoot = checkpointFixture ? mkdtempSync(join(tmpdir(), 'dsh-checkpoint-evidence-')) : null;
    const git = (...args) => execFileSync('git', args, { cwd: workspaceRoot, encoding: 'utf8' }).trim();
    let adapter;
    try {
      const before = sent;
      toolSent = false;
      fixtureEdits = 0;
      exchange = [];
      toolResultObserved = false;
      provenDockerCwd = false;
      let effectiveBaseCommit;
      let trustedBaseline;
      if (checkpointFixture) {
        writeFileSync(join(workspaceRoot, 'tracked.txt'), 'baseline\n');
        git('init', '-q');
        git('add', '--', 'tracked.txt');
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial state');
        effectiveBaseCommit = git('rev-parse', 'HEAD');
        trustedBaseline = execFileSync('git', ['show', effectiveBaseCommit + ':tracked.txt'], { cwd: workspaceRoot });
      }
      if (withDocker) {
        adapter = new SweBenchDockerAdapter({ workspaceRoot, image: 'ubuntu:24.04', network: 'none', timeoutMs: 20_000 });
        await adapter.start();
      }
      const result = await runExternalSweBenchArm({
        arm, workspaceRoot, containerMode: withDocker, sessionSandbox: adapter,
        effectiveBaseCommit,
        instance: { instance_id: 'synthetic-offline-only', repo: 'offline/fixture', base_commit: effectiveBaseCommit ?? 'HEAD',
          problem_statement: checkpointFixture
            ? 'Run the offline fixture sequence for the tracked text file.'
            : 'Run the read-only shell canary and report the result. Do not modify files.' },
        opts: { model, maxSteps, turnTimeoutMs: 90_000 },
        liveConfig: { model, protocol: 'openai', endpoint, apiKey: 'offline-fixture-no-secret' },
        ...(checkpointRoot ? { runtimeDeps: { dshCheckpointRoot: checkpointRoot } } : {}),
      });
      const { runtime, sessionId, status, error, aciEnabled, stepBudgetExceeded, toolCallsCount, testbedBridge, metrics, dshProgressTrace, dshPatchCheckpoints } = result;
      const observation = { arm, runtime, sessionId, status, error, aciEnabled, stepBudgetExceeded, metrics, fixtureRequests: sent - before,
        toolCallsCount, toolResultObserved, provenDockerCwd, testbedBridge, exchange, dshProgressTrace, dshPatchCheckpoints };
      observations.push(observation);
      assert.equal(status, budgetFixture ? 'budget_exhausted' : 'completed', error ?? `${arm}: incomplete session`);
      if (budgetFixture) assert.equal(error, 'DSH Headless exceeded maxSteps=1 at step 2');
      assert.equal(runtime, 'deepseek-harness-headless');
      assert.equal(aciEnabled, arm === 'dsh_aci');
      assert.ok(sessionId && metrics.steps > 0, `${arm}: missing run evidence`);
      assert.equal(dshProgressTrace?.schemaVersion, 1);
      assert.equal(dshProgressTrace?.events.filter(row => row.event === 'step_start').length, metrics.steps);
      assert.equal(dshProgressTrace?.events.filter(row => row.event === 'tool_call').length, toolCallsCount);
      if (!budgetFixture) assert.ok(dshProgressTrace?.events.some(row => row.event === 'final' && row.kind === 'completed'));
      assert.equal(stepBudgetExceeded, budgetFixture);
      if (budgetFixture) assert.equal(metrics.steps, 1);
      assert.ok(sent - before >= 2, `${arm}: missing fixture exchanges`);
      assert.equal(metrics.providerRequests, sent - before, `${arm}: request counts differ`);
      assert.ok(toolCallsCount > 0 && (budgetFixture || toolResultObserved), `${arm}: native shell tool loop did not return the canary`);
      if (withDocker) {
        assert.ok(provenDockerCwd, `${arm}: tool response did not prove /testbed cwd`);
        assert.ok(testbedBridge?.succeeded > 0, `${arm}: tool call did not traverse the bridge`);
      }
      assert.ok(metrics.requests.some(r => r.statusCode === 200 && r.rawUsage?.prompt_tokens === 24));
      assert.equal(metrics.inputTokens, 24 * metrics.providerRequests);
      assert.equal(metrics.outputTokens, 5 * metrics.providerRequests);
      assert.equal(metrics.cacheReportedRequests, metrics.providerRequests);
      assert.equal(metrics.cacheHitRate, 0);
      assert.equal(metrics.aciToolSchemaRequests, exchange.filter(request => request.aciTools).length);
      assert.equal(metrics.aciToolSchemaRequests > 0, arm === 'dsh_aci', `${arm}: wrong ACI tool exposure`);
      if (checkpointFixture) {
        assert.equal(dshPatchCheckpoints?.scope, 'tracked_diff');
        const saved = dshPatchCheckpoints?.observations.find(row => row.state === 'saved');
        assert.ok(saved, `${arm}: no durable candidate recorded`);
        assert.equal(dshPatchCheckpoints.observations.at(-1)?.state, 'clean');
        assert.equal(readFileSync(join(workspaceRoot, 'tracked.txt'), 'utf8'), 'baseline\n');
        const patch = join(checkpointRoot, dshPatchCheckpoints.batchId, saved.sha256 + '.diff');
        const verified = await verifyDshCheckpointFixture({ patchFile: patch, observation: saved, trustedBaseline });
        observation.checkpointVerification = verified;
        assert.equal(verified.state, 'verified', `${arm}: independent check returned ${verified.state}`);
        assert.equal(verified.baselinePassed, false);
        assert.equal(verified.candidatePassed, true);
        assert.equal(readFileSync(join(workspaceRoot, 'tracked.txt'), 'utf8'), 'baseline\n');
        observation.checkpointRecoveredAfterRevert = true;
      } else {
        assert.equal(dshPatchCheckpoints, undefined);
      }
    } catch (error) {
      issues.push({ arm, message: error.message });
    } finally {
      await adapter?.destroy();
      if (checkpointRoot) rmSync(checkpointRoot, { recursive: true, force: true });
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }
  assert.equal(issues.length, 0, JSON.stringify(issues));
  assert.notEqual(observations[0].sessionId, observations[1].sessionId, 'arms reused a session');
  console.log('Both real DSH profiles completed against the local fixture; no provider account was used.');
} finally {
  writeFileSync(evidencePath, JSON.stringify({ source: 'synthetic-loopback-not-benchmark', withDocker, budgetFixture, observations, issues }, null, 2));
  fixture.closeAllConnections();
  if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
}
