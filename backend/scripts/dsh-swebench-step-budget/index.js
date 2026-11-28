import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'dsh-swebench-step-budget';
export const inject = ['agentPresets'];

export function createPresetSelectionListener({ registry, presetId = '' } = {}) {
  return async ({ agent }) => {
    const selected = String(presetId || registry?.defaultId || '').trim();
    if (!selected) return;
    await registry.select(agent, selected);
  };
}

export function createStepBudgetListener({ maxSteps = 60, onExceeded = () => {} } = {}) {
  const requestedLimit = Number(maxSteps);
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 60;
  let marked = false;

  return (payload, next) => {
    const attemptedStep = Number(payload?.step);
    if (Number.isSafeInteger(attemptedStep) && attemptedStep > limit) {
      if (!marked) {
        marked = true;
        onExceeded({
          maxSteps: limit,
          attemptedStep,
          turn: Number.isSafeInteger(Number(payload?.turn)) ? Number(payload.turn) : null,
        });
      }
      return { kind: 'reject' };
    }
    return next();
  };
}

export function apply(ctx) {
  const registry = ctx.get('agentPresets');
  const requestedPreset = String(process.env.SWEBENCH_AGENT_PRESET ?? '').trim();
  ctx.on('agent/created', createPresetSelectionListener({
    registry,
    presetId: requestedPreset || registry?.defaultId || '',
  }));

  const configured = Number(process.env.SWEBENCH_MAX_STEPS ?? 60);
  const maxSteps = Number.isSafeInteger(configured) && configured > 0 ? configured : 60;
  const dshHome = String(process.env.DSH_HOME ?? '').trim();
  const markerPath = dshHome ? join(dshHome, 'swebench-step-budget-exceeded.json') : null;

  const listener = createStepBudgetListener({
    maxSteps,
    onExceeded(record) {
      if (!markerPath) return;
      try {
        writeFileSync(markerPath, JSON.stringify(record) + '\n', {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch (error) {
        process.stderr.write('[swebench-step-budget] could not write budget marker: ' + String(error?.message || error) + '\n');
      }
      process.stderr.write('[swebench-step-budget] exceeded maxSteps=' + record.maxSteps + ' at step=' + record.attemptedStep + '\n');
    },
  });

  ctx.on('agent/pre-step', listener, { prepend: true });
}
