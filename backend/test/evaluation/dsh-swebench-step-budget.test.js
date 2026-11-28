import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStepBudgetListener } from '../../scripts/dsh-swebench-step-budget/index.js';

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


test('DSH bundle patch inserts the hard budget plugin into each profile', () => {
  const patch = readFileSync(new URL('../../scripts/dsh-swebench-step-budget/cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patch, /^- insert:/m);
  assert.match(patch, /id: swebench-step-budget/);
  assert.match(patch, /name: 'dsh-swebench-step-budget'/);
});
