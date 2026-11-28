import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPresetSelectionListener,
  createStepBudgetListener,
} from '../../scripts/dsh-swebench-step-budget/index.js';

test('DSH step budget admits the configured limit and rejects only the next step', () => {
  const exceeded = [];
  let nextCalls = 0;
  const listener = createStepBudgetListener({
    maxSteps: 3,
    onExceeded: (record) => exceeded.push(record),
  });
  const next = () => {
    nextCalls += 1;
    return { kind: 'enter', messages: [] };
  };

  assert.deepEqual(listener({ turn: 1, step: 1 }, next), { kind: 'enter', messages: [] });
  assert.deepEqual(listener({ turn: 1, step: 2 }, next), { kind: 'enter', messages: [] });
  assert.deepEqual(listener({ turn: 1, step: 3 }, next), { kind: 'enter', messages: [] });
  assert.deepEqual(listener({ turn: 1, step: 4 }, next), { kind: 'reject' });
  assert.deepEqual(listener({ turn: 1, step: 5 }, next), { kind: 'reject' });

  assert.equal(nextCalls, 3, 'over-budget steps must not reach later pre-step listeners');
  assert.deepEqual(exceeded, [{ maxSteps: 3, attemptedStep: 4, turn: 1 }]);
});

test('DSH step budget normalizes invalid limits to a safe default', () => {
  const exceeded = [];
  const listener = createStepBudgetListener({
    maxSteps: Number.NaN,
    onExceeded: (record) => exceeded.push(record),
  });

  assert.deepEqual(listener({ turn: 2, step: 60 }, () => ({ kind: 'enter', messages: [] })), {
    kind: 'enter',
    messages: [],
  });
  assert.deepEqual(listener({ turn: 2, step: 61 }, () => ({ kind: 'enter', messages: [] })), {
    kind: 'reject',
  });
  assert.deepEqual(exceeded, [{ maxSteps: 60, attemptedStep: 61, turn: 2 }]);
});

test('DSH worker selects its configured preset before the first turn', async () => {
  const selected = [];
  const registry = {
    defaultId: 'standard',
    async select(agent, presetId) {
      selected.push({ agentId: agent.id, presetId });
      return presetId;
    },
  };
  const listener = createPresetSelectionListener({
    registry,
    presetId: 'standard-aci',
  });
  const agent = { id: 'dsh-paired-session' };

  await listener({ agent });

  assert.deepEqual(selected, [{ agentId: 'dsh-paired-session', presetId: 'standard-aci' }]);
});

test('DSH worker falls back to the registry default when no preset override is supplied', async () => {
  let selectedPreset = null;
  const registry = {
    defaultId: 'standard',
    async select(_agent, presetId) {
      selectedPreset = presetId;
      return presetId;
    },
  };

  await createPresetSelectionListener({ registry })({ agent: { id: 'dsh-raw-session' } });

  assert.equal(selectedPreset, 'standard');
});
