import assert from 'node:assert/strict';
import test from 'node:test';
import { createDshProgressTrace } from '../../src/evaluation/dsh-progress-trace.js';

test('records only allowlisted progress across frame boundaries', () => {
  let current = 0;
  const trace = createDshProgressTrace({ now: () => ++current });
  const rows = [
    {type: 'session', sessionId: 'session-1', cwd: '/tmp/private'},
    {type: 'status', phase: 'step_start', step: 1},
    {type: 'tool_call', callId: 'private-id', tool: 'bash', input: {command: 'secret 命令'}},
    {type: 'tool_result', callId: 'private-id', status: 'completed', result: 'secret'},
    {type: 'status', phase: 'step_end', step: 1},
    {type: 'final', reason: {kind: 'completed'}, text: 'secret'},
  ];
  const bytes = Buffer.from(rows.map((row) => JSON.stringify(row)).join('\r\n'));
  for (let i = 0; i < bytes.length; i += 5) trace.write(bytes.subarray(i, i + 5));
  const r = trace.finish();
  assert.equal(r.sessionId, 'session-1');
  assert.equal(r.steps, 1);
  assert.equal(r.toolCalls, 1);
  assert.equal(r.terminal.kind, 'completed');
  assert.deepEqual(r.evidence.events.map(({ elapsedMs, ...e }) => e), [
    {event: 'step_start', step: 1},
    {event: 'tool_call', step: 1, action: 'bash'},
    {event: 'tool_result', step: 1, action: 'bash', status: 'completed'},
    {event: 'step_end', step: 1},
    {event: 'final', step: 1, kind: 'completed'},
  ]);
  assert.doesNotMatch(JSON.stringify(r), /secret|private|命令/);
});

test('keeps counting and recognizes the terminal frame after malformed, oversized and omitted frames', () => {
  const trace = createDshProgressTrace({maxLine: 128, maxEvents: 1});
  trace.write('x'.repeat(2048));
  trace.write('\nnot-json\n{"type":"status","phase":"step_start"}\n');
  trace.write('{"type":"status","phase":"step_start"}\n{"type":"tool_call","tool":"untrusted"}\n');
  trace.write('{"type":"final","reason":{"kind":"error","message":"do not persist"}}');
  const r = trace.finish();
  assert.equal(r.steps, 2);
  assert.equal(r.toolCalls, 1);
  assert.equal(r.terminal.kind, 'error');
  assert.equal(r.evidence.omittedLines, 2);
  assert.equal(r.evidence.omittedEvents, 3);
  assert.doesNotMatch(JSON.stringify(r), /do not persist|untrusted/);
});

test('never treats an incomplete or user-provided nested result as a terminal frame', () => {
  const trace = createDshProgressTrace();
  trace.write('{"type":"tool_result","result":{"type":"final","reason":{"kind":"completed"}}}\n');
  trace.write('{"type":"final","reason":');
  const r = trace.finish();
  assert.equal(r.terminal, null);
  assert.equal(r.evidence.omittedLines, 1);
});
