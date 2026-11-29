import { StringDecoder } from 'node:string_decoder';
import { performance } from 'node:perf_hooks';

const MAX_LINE = 1 << 20;
const ACTIONS = new Set(['read', 'write', 'edit', 'apply_patch', 'bash', 'glob', 'grep', 'ls', 'aci_history', 'aci_search', 'aci_read', 'aci_context', 'aci_artifact']);
const REASONS = new Set(['completed', 'error', 'aborted', 'cancelled', 'canceled', 'interrupted', 'rejected', 'stopped']);
const publicName = (value, allowed) => allowed.has(value) ? value : 'other';

// Collect only allowlisted event metadata. Never return arguments, output,
// free-text model responses, paths, credentials, or provider bodies.
export function createDshProgressTrace({ now = () => performance.now(), maxLine = MAX_LINE, maxEvents = 2048 } = {}) {
  const decoder = new StringDecoder('utf8');
  const start = now();
  const rows = [];
  const activeCalls = new Map();
  let pending = '';
  let skip = false;
  let currentStep = 0;
  let omittedLines = 0;
  let omittedEvents = 0;
  let steps = 0;
  let toolCalls = 0;
  let sessionId = null;
  let terminal = null;
  const push = (data) => {
    if (rows.length >= maxEvents) {
      omittedEvents++;
      return;
    }
    rows.push({ elapsedMs: Math.max(0, Math.round(now() - start)), ...data });
  };

  const consumeLine = (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { omittedLines++; return; }
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'session' && !sessionId && typeof ev.sessionId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(ev.sessionId)) {
      sessionId = ev.sessionId;
    } else if (ev.type === 'status' && (ev.phase === 'step_start' || ev.phase === 'step_end')) {
      if (ev.phase === 'step_start') currentStep = ++steps;
      push({ event: ev.phase, step: currentStep });
    } else if (ev.type === 'tool_call') {
      toolCalls++;
      const action = publicName(ev.tool ?? ev.name, ACTIONS);
      if (typeof ev.callId === 'string' && ev.callId.length <= 128 && activeCalls.size < maxEvents) {
        activeCalls.set(ev.callId, action);
      }
      push({ event: 'tool_call', step: currentStep, action });
    } else if (ev.type === 'tool_result') {
      const action = activeCalls.get(ev.callId) ?? 'other';
      activeCalls.delete(ev.callId);
      const status = ['completed', 'error', 'failed', 'rejected', 'aborted'].includes(ev.status) ? ev.status : 'other';
      push({ event: 'tool_result', step: currentStep, action, status });
    } else if (ev.type === 'final') {
      const kind = publicName(ev.reason?.kind, REASONS);
      terminal = { kind };
      push({ event: 'final', step: currentStep, kind });
    }
  };

  function accept(text) {
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset);
      const segment = text.slice(offset, newline < 0 ? undefined : newline);
      if (!skip && pending.length + segment.length <= maxLine) pending += segment;
      else if (!skip) {
        omittedLines++;
        skip = true;
        pending = '';
      }
      if (newline < 0) return;
      if (!skip) consumeLine(pending);
      skip = false;
      pending = '';
      offset = newline + 1;
    }
  }

  return {
    write(chunk) { accept(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))); },
    finish() {
      accept(decoder.end());
      if (!skip && pending) consumeLine(pending);
      skip = false;
      pending = '';
      return { sessionId, terminal, steps, toolCalls,
        evidence: { schemaVersion: 1, omittedLines, omittedEvents, events: rows.slice() } };
    },
  };
}
