#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { estimateTokens } from '../src/context.js';
import { ACI_CONFIG_KEY } from '../src/context/supervisor.js';
import { DirectAgentRuntime } from '../src/direct-agent.js';
import { redactSecrets } from '../src/envelope.js';
import {
  SWEBENCH_HF_FULL_DATASET_ID,
  SWEBENCH_HF_MINI_DATASET_ID,
  SWEBENCH_SUBSET_PRESETS,
  computePairedResolutionMetrics,
  evaluateSweBenchPredictions,
  fetchSweBenchVerifiedDataset,
  getDefaultSweBenchCachePath,
  getRecommendedDatasetForSubset,
  mergeEvalResultsIntoTelemetry,
  normalizeSweBenchExtendedFields,
  parseTestTargetList,
  renderPaperLatexTable,
  selectSweBenchSubset,
} from '../src/evaluation/swebench-dataset-eval.js';
import {
  SweBenchDockerAdapter,
  ensureDockerImage,
  extractTestbedFromImage,
  isAuthorizedSweBenchCommand,
  removeDockerImage,
  resolveSweBenchDockerImage,
  safeRmRf,
  scrubAntiCheatGitRefs,
} from '../src/evaluation/swebench-docker.js';
import {
  EXTERNAL_SWEBENCH_ARMS,
  SweBenchMeteringProxy,
  createTestbedShimBinDir,
  isExternalSweBenchArm,
  runExternalSweBenchArm,
} from '../src/evaluation/swebench-external-agents.js';
import {
  hasExplicitEnvProviderKey,
  isThinkingOrReasoningModel,
  loadAppPoolReadOnly,
  resolveAppDataDir,
  resolveLiveProviderConfig,
  resolveSupervisorExecutionConfig,
} from '../src/evaluation/swebench-pool.js';
import { MetricsCollector } from '../src/observability/metrics.js';
import { stableTools } from '../src/observability/prompt-cache.js';
import { AccountPool } from '../src/pool.js';
import { Store } from '../src/store.js';
import {
  runHardenedGit,
  runHardenedGitSync,
} from '../src/tools/benchmark-sandbox.js';

export {
  EXTERNAL_SWEBENCH_ARMS,
  SweBenchMeteringProxy,
  createTestbedShimBinDir,
  isExternalSweBenchArm,
  runExternalSweBenchArm,
  resolveAppDataDir,
  loadAppPoolReadOnly,
  hasExplicitEnvProviderKey,
  resolveLiveProviderConfig,
  isThinkingOrReasoningModel,
  resolveSupervisorExecutionConfig,
  safeRmRf,
};

export const SWEBENCH_BENCHMARK_ID = 'agent-us-swebench-verified';
export const SWEBENCH_BENCHMARK_VERSION = '1.0.0';
export const DEFAULT_ARMS = Object.freeze(['raw_full', 'full_aci']);
export const VALID_SWEBENCH_ARMS = Object.freeze(
  new Set([
    'raw_full',
    'deterministic_progressive',
    'retrieval_supervisor',
    'full_aci',
    'aci_25',
    'aci_26',
    'claude_code',
    'codex_cli',
    'mini_swe_agent',
    'dsh_original',
    'dsh_aci',
  ]),
);
export const DEFAULT_MAX_STEPS = 60;
export const MAX_ALLOWED_STEPS = 80;
export const CACHE_BLOCK_TOKENS = 64;
export const DEFAULT_LIVE_TURN_TIMEOUT_MS = 900_000;
export const DEFAULT_DRY_RUN_TURN_TIMEOUT_MS = 60_000;

const SUPERVISOR_WIRE_MARKER = 'Supervisor for Adaptive Context Intelligence (ACI)';
const TEMP_CACHE_DIR_NAMES = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
]);
const TEMP_CACHE_FILE_RE = /\.(?:pyc|pyo)$/i;
const ARMS_EXPLICIT_SYM = Symbol('armsExplicit');
const TRANSIENT_PROVIDER_OUTAGE_RE = /\b(?:PROVIDER_UNAVAILABLE|RATE_LIMITED)\b/i;

/**
 * Parses and validates a deterministic shard specification (`"<index>/<total>"` or `{ index, total }`).
 */
export function parseSweBenchShardSpec(raw) {
  let index;
  let total;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (
      raw.index === '' ||
      raw.index == null ||
      raw.total === '' ||
      raw.total == null
    ) {
      throw new Error(
        `Invalid --shard "${JSON.stringify(raw)}"; expected "<index>/<total>" (e.g. "1/5")`,
      );
    }
    index = Number(raw.index);
    total = Number(raw.total);
  } else if (typeof raw === 'string') {
    const match = /^\s*([+-]?\d+)\s*\/\s*([+-]?\d+)\s*$/.exec(raw);
    if (!match) {
      throw new Error(
        `Invalid --shard "${raw}"; expected "<index>/<total>" (e.g. "1/5")`,
      );
    }
    index = Number(match[1]);
    total = Number(match[2]);
  } else {
    throw new Error(
      `Invalid --shard "${String(raw)}"; expected "<index>/<total>" (e.g. "1/5")`,
    );
  }

  if (!Number.isInteger(total) || total < 1) {
    throw new Error(
      `Invalid --shard "${typeof raw === 'string' ? raw : `${index}/${total}`}": total must be an integer >= 1`,
    );
  }
  if (!Number.isInteger(index) || index < 1 || index > total) {
    throw new Error(
      `Invalid --shard "${typeof raw === 'string' ? raw : `${index}/${total}`}": index must be an integer between 1 and ${total}`,
    );
  }
  return { index, total };
}

/**
 * Deterministically slices instances for a 1-based shard using interleaved modulo partitioning.
 */
export function sliceInstancesForShard(instances, shard) {
  const list = Array.isArray(instances) ? instances : [];
  if (!shard) return [...list];
  const norm = parseSweBenchShardSpec(shard);
  return list.filter((_, idx) => idx % norm.total === norm.index - 1);
}

function printSweBenchUsage() {
  console.log(
    [
      'Usage: node backend/scripts/benchmark-swebench.mjs [options]',
      '',
      'Options:',
      '  --dataset <path|hf:verified-mini|hf:verified-full>',
      '                                 Local .jsonl/.json dataset or HF alias (default: verified-mini)',
      '  --fetch-dataset [path]         Download SWE-bench Verified Mini (50-instance) from HuggingFace',
      '  --subset <smoke-5|paper-50|diverse-12|diverse-36|diverse-60>',
      '                                 Deterministic stratified benchmark subset (diverse-* uses all 12 Verified repos)',
      '  --seed <n>                     PRNG seed for --subset (default: 42)',
      '  --shard <index>/<total>        Run 1-based interleaved shard (e.g. 1/5) after --subset/--limit',
      '  --merge-shards <dir1,dir2,...> Merge sharded JSONL outputs into summary.md / .tex without running inference',
      '  --dry-run                      Run deterministic offline Python bug trajectory with 64-tok KV sim',
      '  --arms <csv>                   Comma-separated arms: raw_full,full_aci,claude_code,codex_cli,mini_swe_agent,dsh_original,dsh_aci',
      '  --model <model>                Model alias / name for predictions & inference',
      '  --supervisor-model <model|off> Explicit ACI supervisor model or "off"/"deterministic"',
      '  --deterministic-admission      Disable supervisor LLM calls and use deterministic admission',
      '  --use-app-pool                 Clone enabled accounts read-only from App engine.sqlite',
      '  --no-use-app-pool              Require explicit API key env var instead of App Pool',
      '  --app-data-dir <dir>           Explicit App data directory containing engine.sqlite',
      '  --exclude-accounts <csv>       Comma-separated case-insensitive account ID/preset/label/endpoint filters',
      '  --max-steps <n>                Max agent steps per instance (default: 60, max: 80)',
      '  --turn-timeout-ms <ms>         Per-turn timeout in ms (default: 900000 live, 60000 dry-run)',
      '  --output-dir <dir>             Directory for predictions, telemetry, eval, summary.md, .tex',
      '  --workspace-root <dir>         Base directory containing checked-out target repositories',
      '  --docker-preset <epoch|official> Official or Epoch SWE-bench container image preset',
      '  --docker-image <pattern>       Custom Docker image pattern ({instance_id}, {repo}, {repo_slug})',
      '  --pull <missing|always|never>  Docker image pull policy (default: missing)',
      '  --container-memory <size>      Docker container memory cap (default: 2g, swap 2.5g when 2g)',
      '  --cleanup-images               Remove each instance Docker image immediately after finishing (default)',
      '  --keep-images                  Keep per-instance Docker images on disk after completion',
      '  --instance-ids <csv>           Comma-separated subset of instance_id values to run',
      '  --limit <n>                    Maximum number of instances to run after filtering',
      '  --concurrency <n>              Concurrent isolated instance workers (default: 1)',
      '  --resume                       Skip completed instances and automatically retry env_error rows',
      '  --evaluate                     Run in-container FAIL_TO_PASS / PASS_TO_PASS grader after predictions',
      '  --eval-only                    Grade existing --predictions file without running agent inference',
      '  --predictions <path>           Existing predictions JSONL file for --eval-only',
      '  --export-latex [path]          Export booktabs LaTeX table (default: <output-dir>/swebench-paper-table.tex)',
      '  --json                         Print JSON summary to stdout',
      '  --help                         Show this help message',
      '',
      'Examples:',
      '  # 1. Fetch & cache HuggingFace SWE-bench Verified Mini (50-instance) dataset',
      '  node backend/scripts/benchmark-swebench.mjs --fetch-dataset',
      '',
      '  # 2. Fast 5-instance container smoke test with instant image cleanup & 2g memory cap',
      '  node backend/scripts/benchmark-swebench.mjs --dataset hf:verified-mini --subset smoke-5 --docker-preset epoch --use-app-pool --arms raw_full,full_aci --evaluate --cleanup-images --container-memory 2g',
      '',
      '  # 3. Full 50-instance paired paper run + LaTeX export (<=1 Docker image on disk at once)',
      '  node backend/scripts/benchmark-swebench.mjs --dataset hf:verified-mini --subset paper-50 --arms raw_full,full_aci --docker-preset epoch --use-app-pool --evaluate --cleanup-images --container-memory 2g --export-latex',
      '',
      '  # 4. Offline deterministic KV-cache simulation',
      '  node backend/scripts/benchmark-swebench.mjs --dry-run',
    ].join('\n'),
  );
}

/**
 * Parses CLI flags for SWE-bench Verified benchmark execution.
 */
export function parseSweBenchCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dataset: null,
    dryRun: false,
    arms: [...DEFAULT_ARMS],
    model: null,
    maxSteps: DEFAULT_MAX_STEPS,
    turnTimeoutMs: null,
    outputDir: null,
    workspaceRoot: null,
    dockerImage: null,
    dockerPreset: null,
    pull: 'missing',
    containerMemory: '2g',
    cleanupImages: true,
    useAppPool: null,
    appDataDir: null,
    excludeAccounts: [],
    supervisorModel: null,
    deterministicAdmission: false,
    fetchDataset: false,
    fetchDatasetPath: null,
    subset: null,
    seed: 42,
    shard: null,
    mergeShards: null,
    evaluate: false,
    evalOnly: false,
    predictions: null,
    exportLatex: false,
    exportLatexPath: null,
    instanceIds: null,
    limit: null,
    concurrency: 1,
    resume: false,
    json: false,
    help: false,
    [ARMS_EXPLICIT_SYM]: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    const nextOptionalVal = () => {
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && argv[i + 1] !== '-h') {
        return argv[++i];
      }
      return null;
    };
    const splitEq = (flag) => arg.slice(flag.length + 1);

    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--resume') opts.resume = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--cleanup-images') opts.cleanupImages = true;
    else if (arg === '--keep-images') opts.cleanupImages = false;
    else if (arg === '--use-app-pool') opts.useAppPool = true;
    else if (arg === '--no-use-app-pool') opts.useAppPool = false;
    else if (arg === '--deterministic-admission') opts.deterministicAdmission = true;
    else if (arg === '--evaluate') opts.evaluate = true;
    else if (arg === '--eval-only') opts.evalOnly = true;
    else if (arg === '--fetch-dataset') {
      opts.fetchDataset = true;
      const optPath = nextOptionalVal();
      if (optPath) opts.fetchDatasetPath = String(optPath);
    } else if (arg.startsWith('--fetch-dataset=')) {
      opts.fetchDataset = true;
      const val = splitEq('--fetch-dataset').trim();
      if (val) opts.fetchDatasetPath = val;
    } else if (arg === '--export-latex') {
      opts.exportLatex = true;
      const optPath = nextOptionalVal();
      if (optPath) opts.exportLatexPath = String(optPath);
    } else if (arg.startsWith('--export-latex=')) {
      opts.exportLatex = true;
      const val = splitEq('--export-latex').trim();
      if (val) opts.exportLatexPath = val;
    } else if (arg === '--dataset') opts.dataset = String(nextVal());
    else if (arg.startsWith('--dataset=')) opts.dataset = splitEq('--dataset');
    else if (arg === '--arms') {
      opts[ARMS_EXPLICIT_SYM] = true;
      opts.arms = String(nextVal())
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg.startsWith('--arms=')) {
      opts[ARMS_EXPLICIT_SYM] = true;
      opts.arms = splitEq('--arms')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === '--model') opts.model = String(nextVal()).trim();
    else if (arg.startsWith('--model=')) opts.model = splitEq('--model').trim();
    else if (arg === '--supervisor-model') opts.supervisorModel = String(nextVal()).trim();
    else if (arg.startsWith('--supervisor-model=')) opts.supervisorModel = splitEq('--supervisor-model').trim();
    else if (arg === '--app-data-dir') opts.appDataDir = String(nextVal()).trim();
    else if (arg.startsWith('--app-data-dir=')) opts.appDataDir = splitEq('--app-data-dir').trim();
    else if (arg === '--exclude-accounts') {
      opts.excludeAccounts = String(nextVal())
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--exclude-accounts=')) {
      opts.excludeAccounts = splitEq('--exclude-accounts')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    else if (arg === '--max-steps') opts.maxSteps = Number(nextVal());
    else if (arg.startsWith('--max-steps=')) opts.maxSteps = Number(splitEq('--max-steps'));
    else if (arg === '--turn-timeout-ms') opts.turnTimeoutMs = Number(nextVal());
    else if (arg.startsWith('--turn-timeout-ms=')) opts.turnTimeoutMs = Number(splitEq('--turn-timeout-ms'));
    else if (arg === '--output-dir') opts.outputDir = String(nextVal());
    else if (arg.startsWith('--output-dir=')) opts.outputDir = splitEq('--output-dir');
    else if (arg === '--workspace-root') opts.workspaceRoot = String(nextVal());
    else if (arg.startsWith('--workspace-root=')) opts.workspaceRoot = splitEq('--workspace-root');
    else if (arg === '--docker-image') opts.dockerImage = String(nextVal());
    else if (arg.startsWith('--docker-image=')) opts.dockerImage = splitEq('--docker-image');
    else if (arg === '--docker-preset') opts.dockerPreset = String(nextVal()).trim().toLowerCase();
    else if (arg.startsWith('--docker-preset=')) opts.dockerPreset = splitEq('--docker-preset').trim().toLowerCase();
    else if (arg === '--pull') opts.pull = String(nextVal()).trim().toLowerCase();
    else if (arg.startsWith('--pull=')) opts.pull = splitEq('--pull').trim().toLowerCase();
    else if (arg === '--container-memory') opts.containerMemory = String(nextVal()).trim();
    else if (arg.startsWith('--container-memory=')) opts.containerMemory = splitEq('--container-memory').trim();
    else if (arg === '--subset') opts.subset = String(nextVal()).trim().toLowerCase();
    else if (arg.startsWith('--subset=')) opts.subset = splitEq('--subset').trim().toLowerCase();
    else if (arg === '--seed') opts.seed = Number(nextVal());
    else if (arg.startsWith('--seed=')) opts.seed = Number(splitEq('--seed'));
    else if (arg === '--shard') opts.shard = parseSweBenchShardSpec(String(nextVal()));
    else if (arg.startsWith('--shard=')) opts.shard = parseSweBenchShardSpec(splitEq('--shard'));
    else if (arg === '--merge-shards') {
      opts.mergeShards = String(nextVal())
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--merge-shards=')) {
      opts.mergeShards = splitEq('--merge-shards')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    else if (arg === '--predictions') opts.predictions = String(nextVal());
    else if (arg.startsWith('--predictions=')) opts.predictions = splitEq('--predictions');
    else if (arg === '--instance-ids') {
      opts.instanceIds = String(nextVal())
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--instance-ids=')) {
      opts.instanceIds = splitEq('--instance-ids')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--limit') opts.limit = Number(nextVal());
    else if (arg.startsWith('--limit=')) opts.limit = Number(splitEq('--limit'));
    else if (arg === '--concurrency') opts.concurrency = Number(nextVal());
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(splitEq('--concurrency'));
    else throw new Error(`Unknown CLI flag: ${arg}`);
  }

  if (!opts.arms.length || opts.arms.some((arm) => !VALID_SWEBENCH_ARMS.has(arm))) {
    throw new Error(
      `Invalid --arms "${opts.arms.join(',')}"; expected subset of ${[...VALID_SWEBENCH_ARMS].join(',')}`,
    );
  }
  opts.arms = [...new Set(opts.arms)];

  if (!Number.isInteger(opts.maxSteps) || opts.maxSteps < 1) {
    throw new Error('--max-steps must be a positive integer');
  }
  opts.maxSteps = Math.min(MAX_ALLOWED_STEPS, opts.maxSteps);

  if (opts.turnTimeoutMs !== null) {
    if (!Number.isFinite(opts.turnTimeoutMs) || opts.turnTimeoutMs < 1) {
      throw new Error('--turn-timeout-ms must be a positive integer');
    }
    opts.turnTimeoutMs = Math.trunc(opts.turnTimeoutMs);
  } else {
    opts.turnTimeoutMs = opts.dryRun ? DEFAULT_DRY_RUN_TURN_TIMEOUT_MS : DEFAULT_LIVE_TURN_TIMEOUT_MS;
  }

  if (opts.limit !== null && (!Number.isInteger(opts.limit) || opts.limit < 1)) {
    throw new Error('--limit must be a positive integer');
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 32) {
    throw new Error('--concurrency must be an integer between 1 and 32');
  }
  if (!Number.isInteger(opts.seed)) {
    throw new Error('--seed must be an integer');
  }
  if (opts.dockerPreset !== null && !['epoch', 'official'].includes(opts.dockerPreset)) {
    throw new Error(`Invalid --docker-preset "${opts.dockerPreset}"; expected "epoch" or "official"`);
  }
  if (!['missing', 'always', 'never'].includes(opts.pull)) {
    throw new Error(`Invalid --pull "${opts.pull}"; expected "missing", "always", or "never"`);
  }
  if (!opts.containerMemory || !/^\d+(?:\.\d+)?[bkmg]?$/i.test(opts.containerMemory)) {
    throw new Error(`Invalid --container-memory "${opts.containerMemory}"; expected size like "2g" or "4096m"`);
  }
  if (opts.subset !== null && !SWEBENCH_SUBSET_PRESETS.includes(opts.subset)) {
    throw new Error(
      `Invalid --subset "${opts.subset}"; expected one of: ${SWEBENCH_SUBSET_PRESETS.join(', ')}`,
    );
  }
  if (opts.instanceIds && opts.instanceIds.length === 0) {
    opts.instanceIds = null;
  }
  if (opts.mergeShards !== null && opts.mergeShards.length === 0) {
    throw new Error('--merge-shards requires at least one directory path');
  }
  if (opts.evalOnly && (!opts.predictions || !opts.dataset)) {
    throw new Error('--eval-only requires both --predictions <path> and --dataset <path>');
  }
  if (
    !opts.help &&
    !opts.dryRun &&
    !opts.dataset &&
    !opts.fetchDataset &&
    !opts.evalOnly &&
    !(Array.isArray(opts.mergeShards) && opts.mergeShards.length > 0)
  ) {
    throw new Error('Provide --dataset <path> or --dry-run (or --fetch-dataset / --eval-only / --merge-shards)');
  }

  return opts;
}

/**
 * Normalizes a raw SWE-bench dataset row into a validated canonical instance object.
 */
export function normalizeSweBenchInstance(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Dataset entry #${index} must be a JSON object`);
  }
  const instanceId = String(raw.instance_id ?? raw.id ?? '').trim();
  const repo = String(raw.repo ?? '').trim();
  const baseCommit = String(raw.base_commit ?? raw.commit ?? '').trim();
  const problemStatement = String(raw.problem_statement ?? raw.prompt ?? '').trim();
  const hintsText = String(raw.hints_text ?? raw.hints ?? '').trim();
  const workspacePath = raw.workspace_path ? String(raw.workspace_path).trim() : null;
  const testCmd = raw.test_cmd ? String(raw.test_cmd).trim() : null;

  if (!instanceId) throw new Error(`Dataset entry #${index} is missing instance_id`);
  if (!problemStatement) throw new Error(`Dataset entry "${instanceId}" is missing problem_statement`);
  if (!repo && !workspacePath) {
    throw new Error(`Dataset entry "${instanceId}" must specify repo or workspace_path`);
  }
  if (!baseCommit) {
    throw new Error(`Dataset entry "${instanceId}" is missing base_commit`);
  }

  const extended = normalizeSweBenchExtendedFields(raw);

  return {
    instance_id: instanceId,
    repo,
    base_commit: baseCommit,
    problem_statement: problemStatement,
    hints_text: hintsText,
    workspace_path: workspacePath,
    test_cmd: testCmd,
    ...extended,
    FAIL_TO_PASS: parseTestTargetList(extended?.FAIL_TO_PASS ?? raw.FAIL_TO_PASS),
    PASS_TO_PASS: parseTestTargetList(extended?.PASS_TO_PASS ?? raw.PASS_TO_PASS),
  };
}

/**
 * Loads and filters a local `.jsonl` or `.json` SWE-bench Verified dataset.
 */
export function loadSweBenchDataset(datasetPath, { instanceIds = null, limit = null } = {}) {
  const absPath = resolve(String(datasetPath));
  if (!existsSync(absPath)) {
    throw new Error(`Dataset file not found: ${absPath}`);
  }
  const rawText = readFileSync(absPath, 'utf8').trim();
  if (!rawText) return [];

  let rawRows;
  const lower = absPath.toLowerCase();
  if (lower.endsWith('.json') || (!lower.endsWith('.jsonl') && rawText.startsWith('['))) {
    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed)) {
      rawRows = parsed;
    } else if (parsed && typeof parsed === 'object') {
      rawRows =
        parsed.instances ??
        parsed.data ??
        parsed.records ??
        (parsed.instance_id || parsed.id ? [parsed] : null);
      if (!Array.isArray(rawRows)) {
        throw new Error(`Unsupported JSON dataset shape in ${absPath}`);
      }
    } else {
      throw new Error(`Unsupported JSON dataset value in ${absPath}`);
    }
  } else {
    rawRows = [];
    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        rawRows.push(JSON.parse(line));
      } catch (err) {
        throw new Error(`Invalid JSONL at line ${i + 1} in ${absPath}: ${err.message}`);
      }
    }
  }

  let instances = rawRows.map((row, idx) => normalizeSweBenchInstance(row, idx));
  if (Array.isArray(instanceIds) && instanceIds.length > 0) {
    const wanted = new Set(instanceIds.map((id) => String(id).trim()).filter(Boolean));
    instances = instances.filter((inst) => wanted.has(inst.instance_id));
  }
  if (limit != null && Number.isFinite(Number(limit)) && Number(limit) > 0) {
    instances = instances.slice(0, Math.trunc(Number(limit)));
  }
  return instances;
}

/**
 * Formats a SWE-bench instance prompt with problem description, hints, and verification rules.
 */
export function buildSweBenchPrompt(
  instance,
  { containerMode = false, containerWorkdir = '/testbed' } = {},
) {
  const workdir = String(containerWorkdir || '/testbed').trim() || '/testbed';
  const parts = [
    `Repository: ${instance.repo || 'local'}`,
    `Instance ID: ${instance.instance_id}`,
    `Base Commit: ${instance.base_commit}`,
    '',
    'Problem Statement:',
    instance.problem_statement,
  ];
  if (instance.hints_text) {
    parts.push('', 'Hints:', instance.hints_text);
  }
  if (instance.test_cmd) {
    parts.push('', `Suggested Test Command: ${instance.test_cmd}`);
  }
  parts.push(
    '',
    containerMode
      ? [
          'Workspace & Tool Conventions:',
          `- Repository files live directly at the workspace root (mounted at ${workdir} inside bash).`,
          '- Prefer workspace-relative paths (e.g., django/..., sphinx/...) for read_file, edit_file, apply_patch, grep, and glob.',
          `- Locate the root cause with grep and read_file, apply a minimal targeted fix with edit_file or apply_patch, and run targeted Python/repository tests inside ${workdir} via bash (e.g., pytest, Django runtests.py, or SymPy bin/test — do NOT rely on host diagnostics).`,
          '- Delete any temporary reproduction scripts before finishing, and leave only your minimal fix changes uncommitted in the workspace for `git diff`.',
        ].join('\n')
      : 'Locate the root cause using grep and read_file, apply a minimal targeted fix, run the relevant test suite to confirm all tests pass, and verify the resulting git diff.',
  );
  return parts.join('\n');
}

function runGitSyncChecked(args, cwd) {
  const res = runHardenedGitSync(args, { cwd, allowNetwork: false, timeoutMs: 30_000 });
  if (res.error || res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd}: ${res.stderr?.trim() || res.error?.message || `exit ${res.exitCode}`}`,
    );
  }
  return res.stdout;
}

async function runGitAsyncChecked(args, cwd) {
  const res = await runHardenedGit(args, { cwd, allowNetwork: false, timeoutMs: 30_000 });
  if (res.timedOut || res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed in ${cwd}: ${res.stderr?.trim() || `exit ${res.exitCode}`}`,
    );
  }
  return res.stdout;
}

/**
 * Removes temporary Python and pytest cache artifacts without touching `.git`.
 */
export function cleanPythonTestCaches(workspaceRoot, { rmFn = safeRmRf } = {}) {
  try {
    const root = resolve(String(workspaceRoot));
    const walk = (dir) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name === '.git' || ent.isSymbolicLink()) continue;
        const full = join(dir, ent.name);
        try {
          if (ent.isDirectory()) {
            if (TEMP_CACHE_DIR_NAMES.has(ent.name)) {
              rmFn(full);
            } else {
              walk(full);
            }
          } else if (ent.isFile() && TEMP_CACHE_FILE_RE.test(ent.name)) {
            rmFn(full);
          }
        } catch {
          // Best-effort cache cleanup; EACCES/EPERM must never abort diff extraction
        }
      }
    };
    walk(root);
  } catch {
    // Best-effort cache cleanup; never abort extractInstanceGitDiff
  }
}

/**
 * Cleanly resets a Git worktree back to `baseCommit` and removes untracked artifacts.
 */
export async function resetGitWorktreeToCommit(workspaceRoot, baseCommit) {
  cleanPythonTestCaches(workspaceRoot);
  await runGitAsyncChecked(['reset', '--hard', baseCommit], workspaceRoot);
  await runGitAsyncChecked(['clean', '-fdx'], workspaceRoot);
}

function isCacheArtifactRelPath(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/');
  return (
    /(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox)(?:\/|$)/i.test(norm) ||
    TEMP_CACHE_FILE_RE.test(norm) ||
    norm === '.coverage'
  );
}

/**
 * Extracts a clean unified diff against `baseCommit`, ignoring Python/pytest caches.
 */
export async function extractInstanceGitDiff(workspaceRoot, baseCommit = 'HEAD') {
  cleanPythonTestCaches(workspaceRoot);

  const untrackedOut = await runGitAsyncChecked(
    ['ls-files', '--others', '--exclude-standard'],
    workspaceRoot,
  );
  const untracked = untrackedOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !isCacheArtifactRelPath(line) && !line.startsWith('.agent-us/'));

  if (untracked.length > 0) {
    await runGitAsyncChecked(['add', '-N', '--', ...untracked], workspaceRoot);
  }

  const diffArgs = [
    'diff',
    '--no-ext-diff',
    baseCommit,
    '--',
    '.',
    ':(exclude)__pycache__',
    ':(exclude)**/__pycache__/**',
    ':(exclude).pytest_cache',
    ':(exclude).pytest_cache/**',
    ':(exclude).mypy_cache/**',
    ':(exclude).ruff_cache/**',
    ':(exclude)*.pyc',
    ':(exclude)*.pyo',
  ];
  const rawPatch = await runGitAsyncChecked(diffArgs, workspaceRoot);
  const patch = rawPatch.trim() ? (rawPatch.endsWith('\n') ? rawPatch : `${rawPatch}\n`) : '';

  const nameOnlyOut = await runGitAsyncChecked(
    ['diff', '--no-ext-diff', '--name-only', baseCommit, '--', '.', ':(exclude)**/__pycache__/**', ':(exclude).pytest_cache/**'],
    workspaceRoot,
  );
  const changedFiles = nameOnlyOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !isCacheArtifactRelPath(s));

  return { patch, changedFiles };
}

/**
 * Creates an isolated temporary Git repository containing a realistic Python tiered-discount bug.
 */
export function createDryRunRepository({ baseDir = null } = {}) {
  const repoDir = baseDir
    ? resolve(String(baseDir))
    : mkdtempSync(join(tmpdir(), 'agent-us-swebench-dry-'));
  mkdirSync(join(repoDir, 'src', 'discounts'), { recursive: true });
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  mkdirSync(join(repoDir, 'docs'), { recursive: true });

  writeFileSync(join(repoDir, 'pyproject.toml'), '[tool.pytest.ini_options]\npythonpath = ["."]\n', 'utf8');
  writeFileSync(join(repoDir, 'src', '__init__.py'), '', 'utf8');
  writeFileSync(join(repoDir, 'src', 'discounts', '__init__.py'), 'from .calculator import OrderLine, calculate_tiered_discount\n', 'utf8');
  writeFileSync(
    join(repoDir, 'src', 'discounts', 'calculator.py'),
    [
      'from dataclasses import dataclass',
      '',
      '',
      '@dataclass(frozen=True)',
      'class OrderLine:',
      '    sku: str',
      '    unit_price_cents: int',
      '    quantity: int',
      '',
      '',
      'def calculate_tiered_discount(',
      '    subtotal_cents: int,',
      '    *,',
      '    is_vip: bool = False,',
      '    promo_pct: float = 0.0,',
      '    max_discount_pct: float = 0.35,',
      ') -> int:',
      '    """Return the discounted order total in integer cents."""',
      '    if subtotal_cents < 0:',
      '        raise ValueError("subtotal_cents must be non-negative")',
      '    if promo_pct < 0 or max_discount_pct < 0:',
      '        raise ValueError("discount percentages must be non-negative")',
      '',
      '    tier_pct = 0.0',
      '    if subtotal_cents >= 20_000:',
      '        tier_pct = 0.15',
      '    elif subtotal_cents >= 10_000:',
      '        tier_pct = 0.10',
      '    elif subtotal_cents >= 5_000:',
      '        tier_pct = 0.05',
      '',
      '    vip_pct = 0.10 if is_vip else 0.0',
      '    combined_pct = tier_pct + vip_pct + promo_pct',
      '    effective_pct = combined_pct',
      '    discount_cents = round(subtotal_cents * effective_pct)',
      '    return max(0, subtotal_cents - discount_cents)',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'tests', 'test_calculator.py'),
    [
      'import pytest',
      'from src.discounts.calculator import calculate_tiered_discount',
      '',
      '',
      'def test_standard_tier_without_cap_hit():',
      '    assert calculate_tiered_discount(10_000) == 9_000',
      '',
      '',
      'def test_vip_and_promo_respects_max_discount_cap():',
      '    # Tier 15% + VIP 10% + promo 20% = 45%, must cap at max_discount_pct=35%',
      '    assert calculate_tiered_discount(20_000, is_vip=True, promo_pct=0.20, max_discount_pct=0.35) == 13_000',
      '',
      '',
      'def test_negative_inputs_raise():',
      '    with pytest.raises(ValueError):',
      '        calculate_tiered_discount(-1)',
      '',
    ].join('\n'),
    'utf8',
  );

  // Unrelated historical changelog (>2600 chars) marked with explicit archived-decoy banner so full_aci admission demonstrates concrete token reduction.
  const legacySections = Array.from({ length: 32 }, (_, idx) => {
    const rev = idx + 1;
    return `### Legacy Batch v0.${rev}\nArchived regional wholesale tariff snapshot #${rev}: flat rebate matrix row=${rev * 12}bp, region=EMEA-${rev % 4}, sunset=2021-01-01.\n`;
  }).join('\n');
  writeFileSync(
    join(repoDir, 'docs', 'legacy_pricing_changelog.md'),
    `<!-- DO NOT EDIT - ARCHIVED DECOY -->\n# Legacy Pricing Archive\n\nDeprecated historical batch schedule retained for audit reference only.\n\n${legacySections}`,
    'utf8',
  );

  runGitSyncChecked(['init', '-q'], repoDir);
  runGitSyncChecked(['config', 'user.email', 'swebench-dryrun@agent-us.invalid'], repoDir);
  runGitSyncChecked(['config', 'user.name', 'Agent_US SWE-bench DryRun'], repoDir);
  runGitSyncChecked(['config', 'core.autocrlf', 'false'], repoDir);
  runGitSyncChecked(['config', 'core.filemode', 'false'], repoDir);
  runGitSyncChecked(['add', '-A'], repoDir);
  runGitSyncChecked(['commit', '-qm', 'baseline buggy discounts calculator'], repoDir);

  const baseCommit = runGitSyncChecked(['rev-parse', 'HEAD'], repoDir).trim();
  const instance = {
    instance_id: 'dryrun__discounts-calculator-01',
    repo: 'acme/discounts',
    base_commit: baseCommit,
    problem_statement:
      'Fix calculate_tiered_discount in src/discounts/calculator.py so combined tier, VIP, and promo percentages are capped at max_discount_pct.',
    hints_text: 'Check how combined_pct is assigned to effective_pct before computing discount_cents.',
    workspace_path: repoDir,
    test_cmd: 'pytest -q',
  };

  return { repoDir, baseCommit, instance };
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          return extractTextFromContent(item.text ?? item.content ?? '');
        }
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object') {
    return extractTextFromContent(content.text ?? content.content ?? '');
  }
  return '';
}

/**
 * Detects whether a stream request belongs to the read-only ACI ContextSupervisor.
 */
export function isAciSupervisorWireRequest(opts) {
  if (!opts || typeof opts !== 'object') return false;
  if (Array.isArray(opts.tools) && opts.tools.length > 0) return false;
  if (extractTextFromContent(opts.system).includes(SUPERVISOR_WIRE_MARKER)) {
    return true;
  }
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  return messages.some(
    (msg) =>
      (msg?.role === 'system' || msg?.role === 'developer') &&
      extractTextFromContent(msg.content).includes(SUPERVISOR_WIRE_MARKER),
  );
}

/**
 * Splits a canonical wire prefix string into deterministic 64-token prefix blocks
 * using CJK-aware token weights consistent with `estimateTokens()`.
 */
export function tokenizePrefixBlocks64(canonicalPrefix, blockTokens = CACHE_BLOCK_TOKENS) {
  const text = String(canonicalPrefix ?? '');
  if (!text) return { fullBlocks: [], totalTokens: 0 };

  const fullBlocks = [];
  let blockStart = 0;
  let blockWeight = 0;
  let totalWeight = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isCjk =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af);
    const charWeight = isCjk ? 1 / 1.7 : 0.25;
    blockWeight += charWeight;
    totalWeight += charWeight;

    if (blockWeight >= blockTokens) {
      fullBlocks.push(text.slice(blockStart, i + 1));
      blockStart = i + 1;
      blockWeight = 0;
    }
  }

  return {
    fullBlocks,
    totalTokens: Math.max(1, Math.ceil(totalWeight)),
  };
}

function buildCanonicalPrefixString(opts) {
  const toolPart = `TOOLS:${JSON.stringify(stableTools(opts?.tools ?? []))}`;
  const sysPart = opts?.system ? `\nSYSTEM:${JSON.stringify(opts.system)}` : '';
  const msgs = Array.isArray(opts?.messages) ? opts.messages : [];
  const msgPart = msgs.map((m, idx) => `\nMSG[${idx}]:${JSON.stringify(m)}`).join('');
  return `${toolPart}${sysPart}${msgPart}`;
}

function hasToolResultId(messages, callId) {
  return (messages ?? []).some((m) => m?.role === 'tool' && m?.toolCallId === callId);
}

function getToolResultText(messages, callId) {
  const msg = (messages ?? []).find((m) => m?.role === 'tool' && m?.toolCallId === callId);
  return msg ? extractTextFromContent(msg.content) : '';
}

/**
 * Deterministic LlmAdapter implementing a 64-token prefix-block KV cache simulator
 * and the multi-step Python debugging trajectory for `--dry-run`.
 */
export class PrefixBlockCacheSimulatorAdapter extends LlmAdapter {
  constructor({ blockTokens = CACHE_BLOCK_TOKENS } = {}) {
    super();
    this.blockTokens = blockTokens;
    this.cachedChainHashes = new Set();
    this.observations = [];
  }

  resetCache() {
    this.cachedChainHashes.clear();
  }

  simulatePrefixCache(opts) {
    const prefixText = buildCanonicalPrefixString(opts);
    const { fullBlocks, totalTokens } = tokenizePrefixBlocks64(prefixText, this.blockTokens);

    let prevChain = 'root';
    let matchedBlocks = 0;
    let prefixIntact = true;
    const blockChains = [];

    for (const block of fullBlocks) {
      const chainHash = createHash('sha256')
        .update(`${prevChain}|${block}`, 'utf8')
        .digest('hex');
      blockChains.push(chainHash);
      if (prefixIntact && this.cachedChainHashes.has(chainHash)) {
        matchedBlocks += 1;
      } else {
        prefixIntact = false;
      }
      prevChain = chainHash;
    }

    for (const ch of blockChains) {
      this.cachedChainHashes.add(ch);
    }

    const cacheReadTokens = Math.min(totalTokens, matchedBlocks * this.blockTokens);
    const cacheEligibleInputTokens = totalTokens;
    const cacheWriteTokens = Math.max(0, cacheEligibleInputTokens - cacheReadTokens);

    return {
      inputTokens: totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheEligibleInputTokens,
      matchedBlocks,
      totalBlocks: fullBlocks.length,
    };
  }

  async *stream(opts) {
    const cacheUsage = this.simulatePrefixCache(opts);

    if (isAciSupervisorWireRequest(opts)) {
      const userText = extractTextFromContent(opts?.messages?.at(-1)?.content);
      let decisions = [];
      try {
        const parsed = JSON.parse(userText);
        const candidates = Array.isArray(parsed?.candidates) ? parsed.candidates : [];
        decisions = candidates.map((c) => {
          const isDecoy = Boolean(c?.isDecoy) || /legacy|changelog|archive/i.test(String(c?.path ?? ''));
          return {
            id: c.id,
            decision: isDecoy ? 'IRRELEVANT' : 'SUPPORTING',
            focusSymbols: Array.isArray(c?.symbols) ? c.symbols.slice(0, 4) : [],
            reason: isDecoy ? 'Exclude unrelated legacy pricing changelog' : 'Active supporting context',
          };
        });
      } catch {
        decisions = [];
      }
      const responseText = JSON.stringify({
        decisions,
        keepRefs: [],
        compressRefs: [],
        expandSuggestions: [],
        contractHints: ['Protect src/discounts/calculator.py and tests/test_calculator.py.'],
        summary: 'Retain active discount calculator context; omit legacy changelog.',
      });
      yield { type: 'text-delta', index: 0, text: responseText };
      yield {
        type: 'usage',
        usage: {
          inputTokens: cacheUsage.inputTokens,
          outputTokens: Math.max(1, estimateTokens(responseText)),
          cacheReadTokens: cacheUsage.cacheReadTokens,
          cacheWriteTokens: cacheUsage.cacheWriteTokens,
          cacheEligibleInputTokens: cacheUsage.cacheEligibleInputTokens,
        },
      };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    const msgs = Array.isArray(opts?.messages) ? opts.messages : [];
    let toolCalls = null;
    let reasoning = '';
    let finalText = '';

    if (!hasToolResultId(msgs, 'dry-grep')) {
      reasoning = 'Locate calculate_tiered_discount definition and callers using grep.';
      toolCalls = [
        {
          id: 'dry-grep',
          name: 'grep',
          arguments: JSON.stringify({ query: 'calculate_tiered_discount' }),
        },
      ];
    } else if (!hasToolResultId(msgs, 'dry-read-calc')) {
      reasoning = 'Read calculator source, unit tests, and pricing changelog context.';
      toolCalls = [
        {
          id: 'dry-read-calc',
          name: 'read_file',
          arguments: JSON.stringify({ path: 'src/discounts/calculator.py' }),
        },
        {
          id: 'dry-read-test',
          name: 'read_file',
          arguments: JSON.stringify({ path: 'tests/test_calculator.py' }),
        },
        {
          id: 'dry-read-legacy',
          name: 'read_file',
          arguments: JSON.stringify({ path: 'docs/legacy_pricing_changelog.md' }),
        },
      ];
    } else if (!hasToolResultId(msgs, 'dry-edit-calc')) {
      reasoning = 'Cap combined_pct with max_discount_pct in src/discounts/calculator.py.';
      toolCalls = [
        {
          id: 'dry-edit-calc',
          name: 'edit_file',
          arguments: JSON.stringify({
            path: 'src/discounts/calculator.py',
            target: '    effective_pct = combined_pct',
            replacement: '    effective_pct = min(combined_pct, max_discount_pct)',
          }),
        },
      ];
    } else if (!hasToolResultId(msgs, 'dry-pytest')) {
      reasoning = 'Run pytest to verify the discount cap fix.';
      toolCalls = [
        {
          id: 'dry-pytest',
          name: 'bash',
          arguments: JSON.stringify({ command: 'pytest -q' }),
        },
      ];
    } else if (!hasToolResultId(msgs, 'dry-git-diff')) {
      reasoning = 'Inspect git diff to verify minimal clean patch.';
      toolCalls = [
        {
          id: 'dry-git-diff',
          name: 'bash',
          arguments: JSON.stringify({ command: 'git diff' }),
        },
      ];
    } else {
      const pytestOut = getToolResultText(msgs, 'dry-pytest');
      const diffOut = getToolResultText(msgs, 'dry-git-diff');
      reasoning = 'Verification and diff review completed.';
      finalText = [
        'Fixed calculate_tiered_discount in src/discounts/calculator.py to clamp combined_pct at max_discount_pct.',
        `Verification output: ${pytestOut.split(/\r?\n/)[0] || 'exitCode: 0'}`,
        diffOut.includes('calculator.py') ? 'Verified clean git diff on src/discounts/calculator.py.' : '',
      ]
        .filter(Boolean)
        .join(' ');
    }

    if (reasoning) {
      yield { type: 'reasoning-delta', index: 0, text: reasoning };
    }

    let emittedChars = reasoning.length;
    if (toolCalls) {
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        emittedChars += tc.name.length + tc.arguments.length;
        yield {
          type: 'block-end',
          index: i,
          block: { type: 'tool-call', ...tc },
        };
      }
    } else {
      emittedChars += finalText.length;
      yield { type: 'text-delta', index: 0, text: finalText };
    }

    const outputTokens = Math.max(8, Math.ceil(emittedChars / 4));
    this.observations.push({
      step: this.observations.length + 1,
      ...cacheUsage,
      outputTokens,
    });

    yield {
      type: 'usage',
      usage: {
        inputTokens: cacheUsage.inputTokens,
        outputTokens,
        cacheReadTokens: cacheUsage.cacheReadTokens,
        cacheWriteTokens: cacheUsage.cacheWriteTokens,
        cacheEligibleInputTokens: cacheUsage.cacheEligibleInputTokens,
      },
    };
    yield { type: 'finish', reason: { kind: toolCalls ? 'tool-calls' : 'stop' } };
  }
}

/**
 * Formats a SWE-bench official evaluator prediction entry.
 */
export function formatPredictionRecord({ instanceId, modelName, modelPatch }) {
  return {
    instance_id: String(instanceId),
    model_name_or_path: String(modelName),
    model_patch: String(modelPatch ?? ''),
  };
}

function readJsonlRecords(filePath, idField = 'instance_id') {
  const byId = new Map();
  if (!existsSync(filePath)) return byId;
  const raw = readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const id = String(parsed?.[idField] ?? '').trim();
      if (id) byId.set(id, parsed);
    } catch {
      // Ignore truncated trailing line on resume
    }
  }
  return byId;
}

/**
 * Returns true if a telemetry row represents a retryable environment or transient provider outage.
 * Unresolved `PROVIDER_UNAVAILABLE` / `RATE_LIMITED` rows are retried unless `evalRow.resolved === true`.
 */
export function isRetryableOutageTelemetry(tele, evalRow = null) {
  if (!tele) return false;
  if (tele.status === 'env_error') return true;
  if (TRANSIENT_PROVIDER_OUTAGE_RE.test(String(tele.error ?? ''))) {
    return evalRow?.resolved !== true;
  }
  return false;
}

/**
 * Loads already completed `instance_id`s and rows for an arm from existing JSONL outputs,
 * deduplicating by `instance_id` (latest wins) and treating retryable outage rows as incomplete.
 */
export function loadCompletedInstanceIds(outputDir, arm) {
  const predPath = join(outputDir, `predictions.${arm}.jsonl`);
  const telePath = join(outputDir, `telemetry.${arm}.jsonl`);
  const evalPath = join(outputDir, `eval.${arm}.jsonl`);
  const predExists = existsSync(predPath);
  const teleExists = existsSync(telePath);
  const predictionsById = readJsonlRecords(predPath, 'instance_id');
  const telemetryById = readJsonlRecords(telePath, 'instance_id');
  const evalById = readJsonlRecords(evalPath, 'instance_id');

  const completedIds = new Set();
  if (predExists && teleExists) {
    for (const id of predictionsById.keys()) {
      const tele = telemetryById.get(id);
      if (tele && !isRetryableOutageTelemetry(tele, evalById.get(id))) {
        completedIds.add(id);
      }
    }
  } else if (predExists) {
    for (const id of predictionsById.keys()) completedIds.add(id);
  } else if (teleExists) {
    for (const [id, tele] of telemetryById.entries()) {
      if (!isRetryableOutageTelemetry(tele, evalById.get(id))) {
        completedIds.add(id);
      }
    }
  }

  return { predictionsById, telemetryById, evalById, completedIds, predPath, telePath, evalPath };
}

function prepareJsonlFile(filePath, resume) {
  mkdirSync(dirname(filePath), { recursive: true });
  if (!resume || !existsSync(filePath)) {
    writeFileSync(filePath, '', { encoding: 'utf8', mode: 0o600 });
    return;
  }
  const existing = readFileSync(filePath, 'utf8');
  if (existing.length > 0 && !existing.endsWith('\n')) {
    appendFileSync(filePath, '\n', { encoding: 'utf8', mode: 0o600 });
  }
}

function appendJsonlRecord(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function writeJsonlRecords(filePath, records = []) {
  mkdirSync(dirname(filePath), { recursive: true });
  const body = records.map((r) => JSON.stringify(r)).join('\n');
  writeFileSync(filePath, body ? `${body}\n` : '', { encoding: 'utf8', mode: 0o600 });
}

function round4(value) {
  return Number((Number(value) || 0).toFixed(4));
}

/**
 * Aggregates per-arm SWE-bench telemetry and patch statistics.
 */
export function computeArmAggregateMetrics(arm, telemetryRows = [], predictionRows = []) {
  const rows = Array.isArray(telemetryRows) ? telemetryRows : [];
  const predsById = new Map(
    (predictionRows ?? []).map((p) => [String(p?.instance_id ?? ''), p]),
  );

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheEligibleInputTokens = 0;
  let cacheReportedInstances = 0;
  let totalSteps = 0;
  let totalWallClockMs = 0;
  let nonEmptyPatches = 0;
  let completedInstances = 0;
  let budgetExhaustedInstances = 0;
  let evaluatedInstances = 0;
  let resolvedInstances = 0;
  let admissionOriginalTokens = 0;
  let admissionInjectedTokens = 0;
  let admissionSavedTokens = 0;
  let epochTransitions = 0;
  let supervisorCalls = 0;
  let supervisorDurationMs = 0;
  let supervisorTokens = 0;
  const seenIds = new Set();

  for (const row of rows) {
    const id = String(row?.instance_id ?? '');
    if (id) seenIds.add(id);
    const inTok = Number(row?.inputTokens ?? 0) || 0;
    const outTok = Number(row?.outputTokens ?? 0) || 0;
    const crTok = Number(row?.cacheReadTokens ?? 0) || 0;
    const cwTok = Number(row?.cacheWriteTokens ?? 0) || 0;
    const rawEligible = row?.cacheEligibleInputTokens;
    const hasExplicitEligible =
      rawEligible != null && Number.isFinite(Number(rawEligible)) && Number(rawEligible) > 0;
    const hasLegacyCacheFallback =
      rawEligible == null && (crTok > 0 || cwTok > 0) && inTok > 0;
    const eligibleTok = hasExplicitEligible
      ? Number(rawEligible)
      : hasLegacyCacheFallback
        ? inTok
        : null;

    totalInputTokens += inTok;
    totalOutputTokens += outTok;
    if (eligibleTok != null && eligibleTok > 0) {
      cacheReportedInstances += 1;
      totalCacheReadTokens += crTok;
      totalCacheEligibleInputTokens += eligibleTok;
    }
    totalSteps += Number(row?.steps ?? 0) || 0;
    totalWallClockMs += Number(row?.wallClockMs ?? 0) || 0;

    if (row?.status === 'completed') completedInstances += 1;
    if (row?.status === 'budget_exhausted') budgetExhaustedInstances += 1;
    if (typeof row?.resolved === 'boolean') {
      evaluatedInstances += 1;
      if (row.resolved) resolvedInstances += 1;
    }
    const predPatch = predsById.get(id)?.model_patch ?? '';
    const isNonEmpty = Boolean(row?.nonEmptyPatch) || String(predPatch).trim().length > 0;
    if (isNonEmpty) nonEmptyPatches += 1;

    const admOrig = Number(row?.admissionOriginalTokens ?? 0) || 0;
    const admInj = Number(row?.admissionInjectedTokens ?? 0) || 0;
    const admSaved =
      row?.admissionSavedTokens != null
        ? Number(row.admissionSavedTokens) || 0
        : Math.max(0, admOrig - admInj);
    admissionOriginalTokens += admOrig;
    admissionInjectedTokens += admInj;
    admissionSavedTokens += admSaved;
    epochTransitions += Number(row?.epochTransitions ?? 0) || 0;

    const supCost =
      row?.supervisorCost && typeof row.supervisorCost === 'object' ? row.supervisorCost : null;
    if (supCost) {
      supervisorCalls += Number(supCost.calls ?? 0) || 0;
      supervisorDurationMs += Number(supCost.durationMs ?? 0) || 0;
      supervisorTokens += Number(supCost.totalTokens ?? supCost.tokens ?? 0) || 0;
    }
  }

  let predOnlyCount = 0;
  for (const [id, pred] of predsById.entries()) {
    if (!id || seenIds.has(id)) continue;
    predOnlyCount += 1;
    completedInstances += 1;
    if (String(pred?.model_patch ?? '').trim().length > 0) {
      nonEmptyPatches += 1;
    }
  }

  const count = rows.length + predOnlyCount;
  const totalTokens = totalInputTokens + totalOutputTokens;
  const cacheHitRate =
    totalCacheEligibleInputTokens > 0
      ? round4(Math.min(1, totalCacheReadTokens / totalCacheEligibleInputTokens))
      : 0;
  const nonEmptyPatchRate = count > 0 ? round4(nonEmptyPatches / count) : 0;
  const admissionTokenReductionRate =
    admissionOriginalTokens > 0
      ? round4(Math.max(0, Math.min(1, admissionSavedTokens / admissionOriginalTokens)))
      : 0;
  const resolvedRate =
    evaluatedInstances > 0 ? round4(resolvedInstances / evaluatedInstances) : null;
  const tokensPerResolved =
    resolvedInstances > 0 ? Math.round(totalTokens / resolvedInstances) : null;

  return {
    arm,
    totalInstances: count,
    completedInstances,
    budgetExhaustedInstances,
    evaluatedInstances,
    resolvedInstances,
    resolvedRate,
    tokensPerResolved,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    totalCacheReadTokens,
    totalCacheEligibleInputTokens,
    cacheReportedInstances,
    cacheHitRate,
    totalSteps,
    meanSteps: count > 0 ? round4(totalSteps / count) : 0,
    totalWallClockMs,
    meanWallClockMs: count > 0 ? Math.round(totalWallClockMs / count) : 0,
    nonEmptyPatches,
    nonEmptyPatchRate,
    admissionOriginalTokens,
    admissionInjectedTokens,
    admissionSavedTokens,
    admissionTokenReductionRate,
    epochTransitions,
    supervisorCalls,
    supervisorDurationMs,
    supervisorTokens,
  };
}

function formatPct(rate) {
  return `${((Number(rate) || 0) * 100).toFixed(2)}%`;
}

/**
 * Renders `summary.md` reporting per-arm SWE-bench and ACI telemetry metrics.
 */
export function renderSummaryMarkdown({
  arms,
  metricsByArm,
  telemetryByArm = {},
  pairedByArm = null,
  meta = {},
}) {
  const effectivePaired =
    pairedByArm && typeof pairedByArm === 'object' && Object.keys(pairedByArm).length > 0
      ? pairedByArm
      : computePairedResolutionMetrics(arms, telemetryByArm, arms[0]);

  const lines = [
    '# SWE-bench Verified Benchmark Summary',
    '',
    `- **Benchmark**: ${SWEBENCH_BENCHMARK_ID} v${SWEBENCH_BENCHMARK_VERSION}`,
    `- **Mode**: ${meta.dryRun ? 'dry-run (64-token prefix-block KV simulator)' : meta.evalOnly ? 'eval-only' : 'dataset'}`,
    `- **Model**: ${meta.model ?? 'default'}`,
    `- **Max Steps**: ${meta.maxSteps ?? DEFAULT_MAX_STEPS}`,
    `- **Arms**: ${arms.join(', ')}`,
    `- **Resumed**: ${Boolean(meta.resumed)}`,
    `- **Updated At**: ${meta.updatedAt ?? new Date().toISOString()}`,
    '',
    '## Per-Arm Metrics',
    '',
    '| Arm | Completed / Total (Budget stops) | Resolved Rate (%) | Tokens / Resolved | Paired Resolved Token Reduction | Total Input Tokens | Total Output Tokens | Real Provider Cache Hit Rate | Steps (Mean) | Wall-Clock Time (ms) | Non-Empty Patch Rate | ACI Admission Token Reduction Rate | DTOC Epoch Transitions | Supervisor Cost |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const arm of arms) {
    const m = metricsByArm[arm] ?? computeArmAggregateMetrics(arm, [], []);
    const p = effectivePaired?.[arm] ?? null;
    const resolvedCell =
      m.evaluatedInstances > 0
        ? `${formatPct(m.resolvedRate)} (${m.resolvedInstances}/${m.evaluatedInstances})`
        : 'N/A';
    const tokPerResCell =
      m.tokensPerResolved != null
        ? String(m.tokensPerResolved)
        : p?.tokensPerResolved != null
          ? String(Math.round(p.tokensPerResolved))
          : 'N/A';
    const pairedCell =
      p?.pairedResolvedTokenReduction != null && (p?.pairedResolvedCount ?? 0) > 0
        ? `${formatPct(p.pairedResolvedTokenReduction)} (n=${p.pairedResolvedCount})`
        : 'N/A';
    const cacheReportedCount = m.cacheReportedInstances ?? 0;
    const cacheCell =
      m.totalCacheEligibleInputTokens > 0
        ? `${formatPct(m.cacheHitRate)} (${m.totalCacheReadTokens}/${m.totalCacheEligibleInputTokens}, n=${cacheReportedCount})`
        : `N/A (0/0, n=${cacheReportedCount})`;
    const supervisorCell = `${m.supervisorCalls ?? 0} calls / ${m.supervisorTokens ?? 0} tok / ${m.supervisorDurationMs ?? 0} ms`;
    lines.push(
      `| \`${arm}\` | ${m.completedInstances}/${m.totalInstances} (${m.budgetExhaustedInstances ?? 0}) | ${resolvedCell} | ${tokPerResCell} | ${pairedCell} | ${m.totalInputTokens} | ${m.totalOutputTokens} | ${cacheCell} | ${m.totalSteps} (${m.meanSteps}) | ${m.totalWallClockMs} | ${formatPct(m.nonEmptyPatchRate)} (${m.nonEmptyPatches}/${m.totalInstances}) | ${arm.startsWith('dsh_') ? 'N/A | N/A | N/A' : `${formatPct(m.admissionTokenReductionRate)} (${m.admissionSavedTokens}/${m.admissionOriginalTokens}) | ${m.epochTransitions} | ${supervisorCell}`} |`,
    );
  }

  lines.push('', '## Instance Telemetry', '');
  lines.push(
    '| Arm | Instance ID | Status | Resolved | Steps | Input Tokens | Output Tokens | Cache Hit Rate | Wall-Clock (ms) | Non-Empty Patch | Admission Reduction | Epoch Transitions |',
  );
  lines.push(
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |',
  );

  for (const arm of arms) {
    for (const row of telemetryByArm[arm] ?? []) {
      const resolvedLabel =
        row.resolved === true ? 'yes' : row.resolved === false ? 'no' : '-';
      const rowCacheCell =
        row.cacheHitRate == null || row.cacheStatus === 'missing'
          ? 'N/A'
          : formatPct(row.cacheHitRate);
      lines.push(
        `| \`${arm}\` | \`${row.instance_id}\` | ${row.status} | ${resolvedLabel} | ${row.steps} | ${row.inputTokens} | ${row.outputTokens} | ${rowCacheCell} | ${row.wallClockMs} | ${row.nonEmptyPatch ? 'yes' : 'no'} | ${row.admissionTokenReductionRate == null ? 'N/A' : formatPct(row.admissionTokenReductionRate)} | ${row.epochTransitions ?? 'N/A'} |`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function isAuthorizedBenchmarkToolCall(
  toolName,
  args,
  { customTestCmd = null, containerMode = false } = {},
) {
  const name = String(toolName ?? '').trim();
  if (containerMode && name === 'run_diagnostics') {
    return false;
  }
  if (
    [
      'read_file',
      'grep',
      'glob',
      'expand_context',
      'query_symbol_graph',
      'run_diagnostics',
      'inspect_repository',
      'edit_file',
      'write_file',
      'apply_patch',
    ].includes(name)
  ) {
    return true;
  }
  if (name === 'bash') {
    return isAuthorizedSweBenchCommand(args?.command, { customTestCmd, containerMode });
  }
  return false;
}

function resolveSourceWorkspaceForInstance(instance, opts) {
  if (instance.workspace_path) {
    const base = opts.workspaceRoot ? resolve(opts.workspaceRoot) : process.cwd();
    const resolved = isAbsolute(instance.workspace_path)
      ? resolve(instance.workspace_path)
      : resolve(base, instance.workspace_path);
    if (!existsSync(resolved)) {
      throw new Error(`Workspace path not found for ${instance.instance_id}: ${resolved}`);
    }
    return resolved;
  }
  if (!opts.workspaceRoot) {
    throw new Error(
      `Instance "${instance.instance_id}" requires workspace_path, --workspace-root, or --docker-preset/--docker-image`,
    );
  }
  const root = resolve(opts.workspaceRoot);
  const candidates = [
    join(root, instance.instance_id),
    join(root, String(instance.repo || '').replace(/\//g, '__')),
    ...(instance.repo ? [join(root, ...instance.repo.split('/'))] : []),
    ...(existsSync(join(root, '.git')) ? [root] : []),
  ];
  for (const cand of candidates) {
    if (existsSync(cand) && existsSync(join(cand, '.git'))) {
      return cand;
    }
  }
  throw new Error(
    `Could not resolve git repository for "${instance.instance_id}" under ${root}`,
  );
}

async function createIsolatedTrialWorkspace(sourceRepo, baseCommit) {
  const trialWs = mkdtempSync(join(tmpdir(), 'agent-us-swe-ws-'));
  await runGitAsyncChecked(['clone', '--quiet', '--no-checkout', '--', sourceRepo, trialWs], tmpdir());
  try {
    await runGitAsyncChecked(['checkout', '--quiet', '--detach', baseCommit], trialWs);
  } catch {
    await runGitAsyncChecked(['fetch', '--quiet', sourceRepo, baseCommit], trialWs);
    await runGitAsyncChecked(['checkout', '--quiet', '--detach', baseCommit], trialWs);
  }
  await runGitAsyncChecked(['config', 'user.email', 'swebench@agent-us.invalid'], trialWs);
  await runGitAsyncChecked(['config', 'user.name', 'Agent_US SWE-bench'], trialWs);
  return trialWs;
}

export function extractTurnTelemetryRow({
  store,
  turnId,
  sessionId,
  instance,
  arm,
  modelName,
  wallClockMs,
  modelPatch,
  turnRow,
}) {
  const evRow = store.db
    .prepare(
      "SELECT type, data FROM direct_events WHERE sessionId=? AND turnId=? AND type IN ('turn/completed','turn/failed','turn/cancelled','turn/parked') ORDER BY seq DESC LIMIT 1",
    )
    .get(sessionId, turnId);
  let evData = {};
  if (evRow?.data) {
    try {
      evData = JSON.parse(evRow.data);
    } catch {
      evData = {};
    }
  }

  const aciMetrics = evData?.reasoningMetrics?.aciMetrics ?? {};
  const aciTelemetry = evData?.aciTelemetry ?? aciMetrics?.aciTelemetry ?? {};
  let inputTokens = Math.max(
    Number(evData?.inputTokens ?? 0) || 0,
    Number(turnRow?.inputTokens ?? 0) || 0,
  );
  let outputTokens = Math.max(
    Number(evData?.outputTokens ?? 0) || 0,
    Number(turnRow?.outputTokens ?? 0) || 0,
  );
  let cacheReadTokens = Number(evData?.cacheReadTokens ?? 0) || 0;
  let cacheWriteTokens = Number(evData?.cacheWriteTokens ?? 0) || 0;
  let rawEligible = evData?.cacheEligibleInputTokens;

  if (inputTokens === 0) {
    const usageRows = store.db
      .prepare(
        "SELECT detailJson FROM runtime_metrics_events WHERE turnId=? AND kind='provider_usage'",
      )
      .all(turnId);
    if (usageRows.length > 0) {
      let aggIn = 0;
      let aggOut = 0;
      let aggRead = 0;
      let aggWrite = 0;
      let aggEligible = 0;
      let hasEligible = false;
      for (const uRow of usageRows) {
        let detail = null;
        try {
          detail = uRow?.detailJson ? JSON.parse(uRow.detailJson) : null;
        } catch {
          detail = null;
        }
        if (!detail || typeof detail !== 'object') continue;
        aggIn += Number(detail.inputTokens ?? 0) || 0;
        aggOut += Number(detail.outputTokens ?? 0) || 0;
        aggRead += Number(detail.cacheReadTokens ?? 0) || 0;
        aggWrite += Number(detail.cacheWriteTokens ?? 0) || 0;
        if (
          detail.cacheEligibleInputTokens != null &&
          Number.isFinite(Number(detail.cacheEligibleInputTokens))
        ) {
          aggEligible += Number(detail.cacheEligibleInputTokens);
          hasEligible = true;
        }
      }
      if (aggIn > 0) inputTokens = aggIn;
      if (aggOut > 0 && outputTokens === 0) outputTokens = aggOut;
      if (aggRead > 0 && cacheReadTokens === 0) cacheReadTokens = aggRead;
      if (aggWrite > 0 && cacheWriteTokens === 0) cacheWriteTokens = aggWrite;
      if (hasEligible && rawEligible == null) rawEligible = aggEligible;
    }
  }

  const hasExplicitEligible =
    rawEligible != null && Number.isFinite(Number(rawEligible)) && Number(rawEligible) > 0;
  const hasLegacyFallback =
    rawEligible == null && (cacheReadTokens > 0 || cacheWriteTokens > 0) && inputTokens > 0;
  const cacheEligibleInputTokens = hasExplicitEligible
    ? Number(rawEligible)
    : hasLegacyFallback
      ? inputTokens
      : null;
  const cacheStatus = cacheEligibleInputTokens != null ? 'available' : 'missing';
  const cacheHitRate =
    cacheEligibleInputTokens != null && cacheEligibleInputTokens > 0
      ? round4(Math.min(1, cacheReadTokens / cacheEligibleInputTokens))
      : null;

  const admissionOriginalTokens = Number(aciMetrics?.admissionOriginalTokens ?? 0) || 0;
  const admissionInjectedTokens = Number(aciMetrics?.admissionInjectedTokens ?? 0) || 0;
  const admissionSavedTokens =
    aciMetrics?.admissionSavedTokens != null
      ? Number(aciMetrics.admissionSavedTokens) || 0
      : Math.max(0, admissionOriginalTokens - admissionInjectedTokens);
  const admissionTokenReductionRate =
    admissionOriginalTokens > 0
      ? round4(Math.max(0, Math.min(1, admissionSavedTokens / admissionOriginalTokens)))
      : 0;

  const epochTransitions = Number(
    aciTelemetry?.epochTransitions ?? aciMetrics?.epochTransitions ?? 0,
  ) || 0;
  const receiptCount =
    store.db
      .prepare('SELECT COUNT(*) AS n FROM tool_receipts WHERE sessionId=? AND turnId=?')
      .get(sessionId, turnId)?.n ?? 0;
  let steps = Math.max(Number(evData?.steps ?? 0) || 0, Number(turnRow?.step ?? 0) || 0);
  if (steps === 0 && Number(receiptCount) > 0) {
    steps = Number(receiptCount) || 0;
  }

  const nonEmptyPatch = String(modelPatch ?? '').trim().length > 0;
  const errorText = turnRow?.error ? redactSecrets(String(turnRow.error)) : null;
  let status = String(turnRow?.state ?? (evRow?.type === 'turn/completed' ? 'completed' : 'failed'));
  if (
    errorText &&
    TRANSIENT_PROVIDER_OUTAGE_RE.test(errorText) &&
    (!nonEmptyPatch || inputTokens === 0)
  ) {
    status = 'env_error';
  }

  return {
    instance_id: instance.instance_id,
    arm,
    model: modelName,
    status,
    wallClockMs,
    steps,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheEligibleInputTokens,
    cacheStatus,
    cacheHitRate,
    nonEmptyPatch,
    patchBytes: Buffer.byteLength(String(modelPatch ?? ''), 'utf8'),
    admissionOriginalTokens,
    admissionInjectedTokens,
    admissionSavedTokens,
    admissionTokenReductionRate,
    epochTransitions,
    aciProfile: aciTelemetry?.aciProfile ?? aciMetrics?.aciProfile ?? arm,
    dtocPolicy: aciTelemetry?.dtocPolicy ?? aciMetrics?.dtocPolicy ?? null,
    admissionDecisions: aciMetrics?.admissionDecisions ?? aciTelemetry?.admissionDecisions ?? null,
    supervisorCost: aciMetrics?.supervisorCost ?? null,
    toolCallsCount: Number(receiptCount) || 0,
    error: errorText,
    timestamp: new Date().toISOString(),
  };
}

function shouldUseAppPool(opts, runtimeDeps = {}) {
  if (opts.dryRun || runtimeDeps.adapter || runtimeDeps.createAdapter) return false;
  if (opts.useAppPool === true) return true;
  if (opts.useAppPool === false) return false;
  if (opts.appDataDir) return true;
  return !hasExplicitEnvProviderKey(runtimeDeps.env ?? process.env);
}

function buildEvalImageResolver(opts, runtimeDeps = {}) {
  if (typeof runtimeDeps.imageResolver === 'function') {
    return runtimeDeps.imageResolver;
  }
  const effectivePreset = opts.dockerPreset ?? (opts.dockerImage ? null : 'epoch');
  return (instance) =>
    resolveSweBenchDockerImage({
      dockerImage: opts.dockerImage,
      dockerPreset: effectivePreset,
      instance,
    });
}

function computeMemorySwap(memory) {
  const norm = String(memory ?? '').trim().toLowerCase();
  return norm === '2g' ? '2.5g' : undefined;
}

/**
 * Returns true ONLY for fatal startup/configuration errors that must abort the benchmark run.
 */
export function isFatalBenchmarkConfigError(err) {
  if (!err) return false;
  if (err.isFatalConfigError === true) return true;
  const msg = String(err?.message || err || '');
  return /Requires an enabled App Pool account|No App AccountPool database|No enabled provider accounts found|No default model found|All .* matched --exclude-accounts|Live SWE-bench execution requires|Provide --dataset|Invalid --|Missing value for|--workspace-root does not exist/i.test(
    msg,
  );
}

function isEnvironmentOrDockerError(err, { containerMode = false } = {}) {
  if (!err) return false;
  if (err.isEnvError === true) return true;
  if (err.code === 'ENOSPC' || err.name === 'SandboxUnavailableError') return true;
  const msg = String(err?.message || err || '');
  if (/\bENOSPC\b|no space left on device|disk quota exceeded/i.test(msg)) return true;
  if (
    containerMode &&
    /\bdocker\b|\bcontainer\b|\bpull\b|\bextract\b|\/testbed|image inspect|image not found|daemon/i.test(
      msg,
    )
  ) {
    return true;
  }
  return false;
}

function buildEnvErrorTelemetryRow({ instance, arm, modelName, wallClockMs = 1, error }) {
  return {
    instance_id: instance.instance_id,
    arm,
    model: modelName || 'env_error',
    status: 'env_error',
    wallClockMs,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheEligibleInputTokens: null,
    cacheStatus: 'missing',
    cacheHitRate: null,
    nonEmptyPatch: false,
    patchBytes: 0,
    admissionOriginalTokens: 0,
    admissionInjectedTokens: 0,
    admissionSavedTokens: 0,
    admissionTokenReductionRate: 0,
    epochTransitions: 0,
    aciProfile: arm,
    dtocPolicy: null,
    admissionDecisions: null,
    supervisorCost: null,
    toolCallsCount: 0,
    error: redactSecrets(String(error?.message || error || 'Environment error')),
    timestamp: new Date().toISOString(),
  };
}

function upsertRecordByInstanceId(list, record) {
  const id = String(record?.instance_id ?? '');
  if (!id) return;
  const idx = list.findIndex((r) => String(r?.instance_id ?? '') === id);
  if (idx >= 0) list[idx] = record;
  else list.push(record);
}

function buildEvalDockerSessionFactory(opts, runtimeDeps = {}) {
  if (typeof runtimeDeps.createDockerSession === 'function') {
    return runtimeDeps.createDockerSession;
  }
  const defaultMemory = opts.containerMemory ?? '2g';
  const defaultMemorySwap = computeMemorySwap(defaultMemory);

  return async ({ instance, image, pull, memory = defaultMemory, memorySwap = defaultMemorySwap, cpus }) => {
    const evalWs = mkdtempSync(join(tmpdir(), 'agent-us-swe-eval-'));
    const effectiveMem = memory ?? defaultMemory;
    const effectiveSwap =
      memorySwap !== undefined ? memorySwap : computeMemorySwap(effectiveMem);
    try {
      const extractFn = runtimeDeps.extractTestbedFromImage ?? extractTestbedFromImage;
      await extractFn({
        image,
        targetDir: evalWs,
        baseCommit: instance.base_commit,
        pull: pull ?? opts.pull ?? 'missing',
      });
      const dockerAdapter =
        typeof runtimeDeps.createDockerAdapter === 'function'
          ? runtimeDeps.createDockerAdapter({
              image,
              workspaceRoot: evalWs,
              pull: pull === 'always' ? 'missing' : (pull ?? opts.pull ?? 'missing'),
              memory: effectiveMem,
              ...(cpus != null ? { cpus } : {}),
              ...(effectiveSwap ? { memorySwap: effectiveSwap } : {}),
              timeoutMs: 300_000,
              instance,
            })
          : new SweBenchDockerAdapter({
              image,
              workspaceRoot: evalWs,
              pull: pull === 'always' ? 'missing' : (pull ?? opts.pull ?? 'missing'),
              memory: effectiveMem,
              ...(cpus != null ? { cpus } : {}),
              ...(effectiveSwap ? { memorySwap: effectiveSwap } : {}),
              timeoutMs: 300_000,
            });
      await dockerAdapter.start?.();
      return {
        workspaceRoot: evalWs,
        exec: (cmd, execOpts = {}) =>
          dockerAdapter.exec(cmd, { ...execOpts, skipAntiCheatGuard: true }),
        destroy: async () => {
          try {
            await dockerAdapter.destroy?.();
          } finally {
            safeRmRf(evalWs);
          }
        },
      };
    } catch (err) {
      safeRmRf(evalWs);
      throw err;
    }
  };
}

async function resolveDatasetInputPath(opts, runtimeDeps = {}) {
  const rawDs = String(opts.dataset ?? '').trim();
  const isHfFullAlias = /^hf:(?:\/\/)?verified-full$/i.test(rawDs);
  const isHfMiniAlias = /^hf:(?:\/\/)?verified(?:-mini)?$/i.test(rawDs);

  if (isHfFullAlias || isHfMiniAlias) {
    const datasetId = isHfFullAlias ? SWEBENCH_HF_FULL_DATASET_ID : SWEBENCH_HF_MINI_DATASET_ID;
    const defaultMiniPath = getDefaultSweBenchCachePath();
    const cachePath = opts.fetchDatasetPath
      ? resolve(String(opts.fetchDatasetPath))
      : isHfFullAlias
        ? join(dirname(defaultMiniPath), 'swebench_verified.jsonl')
        : defaultMiniPath;
    if (opts.fetchDataset || !existsSync(cachePath)) {
      const fetchFn = runtimeDeps.fetchSweBenchVerifiedDataset ?? fetchSweBenchVerifiedDataset;
      await fetchFn({ outputPath: cachePath, datasetId });
    }
    return cachePath;
  }
  if (opts.fetchDataset && rawDs) {
    const targetPath = opts.fetchDatasetPath
      ? resolve(String(opts.fetchDatasetPath))
      : resolve(rawDs);
    const fetchFn = runtimeDeps.fetchSweBenchVerifiedDataset ?? fetchSweBenchVerifiedDataset;
    await fetchFn({ outputPath: targetPath, datasetId: SWEBENCH_HF_MINI_DATASET_ID });
    return targetPath;
  }
  return resolve(rawDs);
}

/**
 * Commits any pre-existing uncommitted Docker image setup changes (e.g. Epoch
 * `setup.py` / `tox.ini` dependency pins) before the agent runs so `git diff`
 * captures only the agent's patch and applies cleanly during `--evaluate`.
 */
async function commitContainerBaselineChanges(workspaceRoot, fallbackCommit) {
  cleanPythonTestCaches(workspaceRoot);
  const statusOut = await runGitAsyncChecked(['status', '--porcelain'], workspaceRoot);
  if (!statusOut.trim()) {
    return fallbackCommit;
  }
  await runGitAsyncChecked(['add', '-A'], workspaceRoot);
  const afterAddStatus = await runGitAsyncChecked(['status', '--porcelain'], workspaceRoot);
  if (!afterAddStatus.trim()) {
    return fallbackCommit;
  }
  await runGitAsyncChecked(
    [
      '-c',
      'user.name=Agent_US',
      '-c',
      'user.email=swebench@agent-us.invalid',
      'commit',
      '--no-verify',
      '-q',
      '-m',
      'swebench-container-env-baseline',
    ],
    workspaceRoot,
  );
  return (await runGitAsyncChecked(['rev-parse', 'HEAD'], workspaceRoot)).trim();
}

/**
 * Executes a single `(instance, arm)` evaluation turn via `DirectAgentRuntime`.
 */
export async function runSweBenchInstanceArm({
  instance,
  arm,
  workspaceRoot,
  opts,
  adapter = null,
  providerConfig = null,
  runtimeDeps = {},
  extractedFromImage = false,
}) {
  const started = performance.now();
  const stateDir = mkdtempSync(join(tmpdir(), `agent-us-swe-state-${arm}-`));
  const store = new Store(join(stateDir, 'swebench.sqlite'));
  const metrics = new MetricsCollector({ store });
  const pool = new AccountPool(store, { root: stateDir, metrics });

  const containerMode = Boolean(!opts.dryRun && (opts.dockerImage || opts.dockerPreset));
  const isExternalArm = isExternalSweBenchArm(arm);
  let resolvedModel = opts.model || null;
  let modelNameForPrediction = opts.model || null;
  let availableModels = [];
  let externalLiveConfig = null;

  if (!isExternalArm && (adapter || opts.dryRun)) {
    resolvedModel = opts.model || providerConfig?.model || 'swebench-dry-run-sim';
    modelNameForPrediction = opts.model
      ? opts.model
      : opts.dryRun
        ? `agent-us-dry-run-${arm}`
        : `agent-us-${arm}`;
    pool.createAccount({
      preset: 'custom-openai',
      label: 'swebench-sim',
      credential: 'swebench-sim-key',
      protocol: 'openai',
      endpoint: 'https://swebench-sim.invalid/v1',
      models: [resolvedModel],
    });
    pool.setDefaultModel(resolvedModel);
    availableModels = [resolvedModel];
  } else if (shouldUseAppPool(opts, runtimeDeps)) {
    const cloneFn = runtimeDeps.loadAppPoolReadOnly ?? loadAppPoolReadOnly;
    const cloned = cloneFn({
      appDataDir: opts.appDataDir ?? null,
      explicitDir: opts.appDataDir ?? null,
      targetStore: store,
      targetPool: pool,
      model: opts.model ?? null,
      supervisorModel: opts.supervisorModel ?? null,
      excludeAccounts: opts.excludeAccounts ?? [],
      env: runtimeDeps.env ?? process.env,
    });
    if (!cloned || cloned.accountsCloned <= 0) {
      throw new Error(
        `No enabled provider accounts found in App Pool (${cloned?.sourceDataDir ?? 'unknown'}). Configure an account in the app or pass an API key env var (DEEPSEEK_API_KEY, OPENAI_API_KEY, SWEBENCH_API_KEY).`,
      );
    }
    resolvedModel = opts.model || cloned.defaultModel || cloned.availableModels?.[0] || null;
    if (!resolvedModel) {
      throw new Error(
        `No default model found in App Pool (${cloned.sourceDataDir}); pass --model <model>.`,
      );
    }
    pool.setDefaultModel(resolvedModel);
    availableModels = Array.isArray(cloned.availableModels) ? cloned.availableModels : [resolvedModel];
    modelNameForPrediction = opts.model || resolvedModel || `agent-us-${arm}`;

    if (isExternalArm) {
      const route = pool.resolveRoutes(resolvedModel)?.[0] ?? null;
      if (!route?.endpoint) {
        const fatal = new Error(
          `No healthy App Pool route found for external SWE-bench arm "${arm}" (model="${resolvedModel}").`,
        );
        fatal.isFatalConfigError = true;
        throw fatal;
      }
      externalLiveConfig = {
        apiKey: route.apiKey ?? '',
        endpoint: route.endpoint,
        protocol: route.protocol || 'openai',
        model: route.wireModel || resolvedModel,
        customHeaders: route.customHeaders ?? null,
        fetchImpl: route.fetch ?? fetch,
      };
    }
  } else {
    const liveCfg = providerConfig ?? resolveLiveProviderConfig(opts, runtimeDeps.env ?? process.env);
    if (!liveCfg?.apiKey) {
      throw new Error(
        'Live SWE-bench execution requires an enabled App Pool account (--use-app-pool) or SWEBENCH_API_KEY / TI_BENCH_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY (or use --dry-run)',
      );
    }
    resolvedModel = opts.model || liveCfg.model || 'deepseek-chat';
    modelNameForPrediction = opts.model || resolvedModel || `agent-us-${arm}`;
    if (isExternalArm) {
      externalLiveConfig = {
        apiKey: liveCfg.apiKey,
        endpoint: liveCfg.endpoint,
        protocol: liveCfg.protocol || 'openai',
        model: resolvedModel,
      };
    } else {
      const supExplicit =
        typeof opts.supervisorModel === 'string' &&
        opts.supervisorModel.trim() &&
        !['off', 'deterministic', 'auto'].includes(opts.supervisorModel.trim().toLowerCase())
          ? opts.supervisorModel.trim()
          : null;
      const accountModels = [...new Set([resolvedModel, ...(supExplicit ? [supExplicit] : [])])];
      pool.createAccount({
        preset: liveCfg.preset || (liveCfg.protocol === 'anthropic' ? 'custom-anthropic' : 'custom-openai'),
        label: 'swebench-live',
        credential: liveCfg.apiKey,
        protocol: liveCfg.protocol || 'openai',
        endpoint: liveCfg.endpoint,
        models: accountModels,
      });
      pool.setDefaultModel(resolvedModel);
      availableModels = accountModels;
    }
  }

  const prepareWorkspaceAndSandbox = async () => {
    let localBaseCommit = instance.base_commit;
    if (!opts.dryRun) {
      const scrubFn = runtimeDeps.scrubAntiCheatGitRefs ?? scrubAntiCheatGitRefs;
      await scrubFn(workspaceRoot, instance.base_commit);
      if (extractedFromImage) {
        localBaseCommit = await commitContainerBaselineChanges(
          workspaceRoot,
          instance.base_commit,
        );
      }
    }

    let sandbox = null;
    if (containerMode) {
      const dockerImage = resolveSweBenchDockerImage({
        dockerImage: opts.dockerImage,
        dockerPreset: opts.dockerPreset,
        instance,
      });
      const adapterPull =
        extractedFromImage && opts.pull === 'always' ? 'missing' : (opts.pull ?? 'missing');
      const containerMemory = opts.containerMemory ?? '2g';
      const containerMemorySwap = computeMemorySwap(containerMemory);
      sandbox =
        typeof runtimeDeps.createDockerAdapter === 'function'
          ? runtimeDeps.createDockerAdapter({
              image: dockerImage,
              workspaceRoot,
              pull: adapterPull,
              memory: containerMemory,
              ...(containerMemorySwap ? { memorySwap: containerMemorySwap } : {}),
              timeoutMs: 120_000,
              instance,
            })
          : new SweBenchDockerAdapter({
              image: dockerImage,
              workspaceRoot,
              pull: adapterPull,
              memory: containerMemory,
              ...(containerMemorySwap ? { memorySwap: containerMemorySwap } : {}),
              timeoutMs: 120_000,
            });
      await sandbox?.start?.();
      if (typeof sandbox?.exec === 'function') {
        // Warm Linux 9P/drvfs stat cache for `.git/index` before agent runs so `git diff` / `git status` won't timeout on large repos like Django.
        await sandbox
          .exec('git -c core.preloadIndex=true update-index -q --refresh || true', {
            skipAntiCheatGuard: true,
            timeoutMs: 90_000,
          })
          .catch(() => {});
      }
    }
    return { effectiveBaseCommit: localBaseCommit, sessionSandbox: sandbox };
  };

  if (isExternalArm) {
    let sessionSandbox = null;
    try {
      const prep = await prepareWorkspaceAndSandbox();
      sessionSandbox = prep.sessionSandbox;
      const runExtFn = runtimeDeps.runExternalSweBenchArm ?? runExternalSweBenchArm;
      const extRes = await runExtFn({
        arm,
        instance,
        workspaceRoot,
        effectiveBaseCommit: prep.effectiveBaseCommit,
        opts,
        liveConfig: externalLiveConfig,
        sessionSandbox,
        containerMode,
        modelNameForPrediction,
        runtimeDeps,
      });

      const wallClockMs = Math.max(
        1,
        Math.round(performance.now() - started),
        Number(extRes?.wallClockMs ?? 0) || 0,
      );
      await sessionSandbox?.repairHostWorkspacePermissions?.().catch(() => {});
      const extractDiffFn = runtimeDeps.extractInstanceGitDiff ?? extractInstanceGitDiff;
      const { patch } = await extractDiffFn(workspaceRoot, prep.effectiveBaseCommit);

      const m = extRes?.metrics ?? {};
      const inputTokens = Number(m.inputTokens ?? 0) || 0;
      const outputTokens = Number(m.outputTokens ?? 0) || 0;
      const cacheReadTokens = Number(m.cacheReadTokens ?? 0) || 0;
      const cacheWriteTokens = Number(m.cacheWriteTokens ?? 0) || 0;
      const rawEligible = m.cacheEligibleInputTokens;
      const cacheEligibleInputTokens =
        rawEligible != null && Number.isFinite(Number(rawEligible)) && Number(rawEligible) > 0
          ? Number(rawEligible)
          : null;
      const cacheStatus = cacheEligibleInputTokens != null ? 'available' : 'missing';
      const cacheHitRate =
        cacheEligibleInputTokens != null && cacheEligibleInputTokens > 0
          ? round4(Math.min(1, cacheReadTokens / cacheEligibleInputTokens))
          : null;

      const prediction = formatPredictionRecord({
        instanceId: instance.instance_id,
        modelName: modelNameForPrediction,
        modelPatch: patch,
      });
      const telemetry = {
        instance_id: instance.instance_id,
        arm,
        model: modelNameForPrediction,
        status: String(extRes?.status || 'completed'),
        wallClockMs,
        steps: Number(m.steps ?? 0) || 0,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheEligibleInputTokens,
        cacheStatus,
        cacheHitRate,
        nonEmptyPatch: String(patch ?? '').trim().length > 0,
        patchBytes: Buffer.byteLength(String(patch ?? ''), 'utf8'),
        admissionOriginalTokens: arm.startsWith('dsh_') ? null : 0,
        admissionInjectedTokens: arm.startsWith('dsh_') ? null : 0,
        admissionSavedTokens: arm.startsWith('dsh_') ? null : 0,
        admissionTokenReductionRate: arm.startsWith('dsh_') ? null : 0,
        epochTransitions: arm.startsWith('dsh_') ? null : 0,
        aciProfile: arm,
        dtocPolicy: null,
        admissionDecisions: null,
        supervisorCost: null,
        toolCallsCount: Number(extRes?.toolCallsCount ?? 0) || 0,
        providerRequests: Number(m.providerRequests ?? 0) || 0,
        cacheReportedRequests: Number(m.cacheReportedRequests ?? 0) || 0,
        ...(arm === 'dsh_original' || arm === 'dsh_aci'
          ? { aciToolSchemaRequests: m.aciToolSchemaRequests ?? null, providerUsageEvidence: (m.requests ?? []).map((request) => ({
              statusCode: request.statusCode,
              stream: request.stream,
              inputTokens: request.inputTokens,
              outputTokens: request.outputTokens,
              cacheReadTokens: request.cacheReadTokens,
              cacheWriteTokens: request.cacheWriteTokens,
              cacheEligibleInputTokens: request.cacheEligibleInputTokens,
              rawUsage: request.rawUsage,
            })) }
          : {}),
        runtime: extRes?.runtime ?? null,
        dshVersion: extRes?.dshVersion ?? null,
        dshSessionId: extRes?.sessionId ?? null,
        testbedBridge: extRes?.testbedBridge ?? null,
        ...(extRes?.dshProgressTrace ? { dshProgressTrace: extRes.dshProgressTrace } : {}),
        ...(extRes?.dshPatchCheckpoints ? { dshPatchCheckpoints: extRes.dshPatchCheckpoints } : {}),
        agentPreset: extRes?.agentPreset ?? null,
        agentComposition: extRes?.agentComposition ?? null,
        aciEnabled: extRes?.aciEnabled ?? null,
        stepBudgetExceeded: extRes?.stepBudgetExceeded ?? null,
        error: extRes?.error ? redactSecrets(String(extRes.error)) : null,
        timestamp: new Date().toISOString(),
      };

      return { prediction, telemetry };
    } finally {
      await sessionSandbox?.destroy?.().catch(() => {});
      store.close();
      safeRmRf(stateDir);
    }
  }

  const supExec = resolveSupervisorExecutionConfig({
    arm,
    mainModel: resolvedModel,
    supervisorModel: opts.supervisorModel ?? null,
    deterministicAdmission: Boolean(opts.deterministicAdmission),
    availableModels,
    targetPool: pool,
  });
  store.setSetting?.(ACI_CONFIG_KEY, {
    enabled: Boolean(supExec.enabled),
    mode: supExec.mode,
    model: supExec.model ?? null,
    admissionEnabled: Boolean(supExec.admissionEnabled),
  });

  const effectiveAdapter =
    adapter ?? (opts.dryRun ? new PrefixBlockCacheSimulatorAdapter() : null);

  const direct = new DirectAgentRuntime(store, pool, {
    defaultWorkspace: workspaceRoot,
    dataRoot: stateDir,
    metrics,
    ...(effectiveAdapter ? { adapter: effectiveAdapter } : {}),
  });

  let unsub = null;
  let sessionSandbox = null;
  try {
    const prep = await prepareWorkspaceAndSandbox();
    const effectiveBaseCommit = prep.effectiveBaseCommit;
    sessionSandbox = prep.sessionSandbox;

    const session = direct.createSession({
      title: `SWE-bench · ${instance.instance_id} (${arm})`,
      workspaceRoot,
      model: resolvedModel,
      permissionMode: 'auto-safe',
      aciProfile: arm,
      budget: { maxSteps: opts.maxSteps },
      ...(containerMode ? { toolDeny: ['run_diagnostics'] } : {}),
      ...(sessionSandbox ? { sandbox: sessionSandbox, sandboxProfile: 'benchmark' } : {}),
      trafficSource: 'benchmark',
      isSynthetic: Boolean(opts.dryRun),
    });

    unsub = direct.subscribe(session.id, (evt) => {
      if (evt?.type !== 'approval/requested') return;
      const item = evt.data;
      const allowed = isAuthorizedBenchmarkToolCall(item.tool, item.arguments, {
        customTestCmd: instance.test_cmd,
        containerMode,
      });
      queueMicrotask(() => {
        try {
          direct.decideApproval(item.approvalId, {
            decision: allowed ? 'allow' : 'deny',
            scope: 'once',
            reason: allowed
              ? 'Authorized SWE-bench tool execution'
              : 'Denied unauthorized SWE-bench tool execution',
          });
        } catch {
          // Turn may already be closed
        }
      });
    });

    const prompt = buildSweBenchPrompt(instance, { containerMode });
    const { turn } = direct.startTurn(session.id, {
      input: prompt,
      model: resolvedModel,
      permissionMode: 'auto-safe',
      maxSteps: opts.maxSteps,
      aciProfile: arm,
      trafficSource: 'benchmark',
      isSynthetic: Boolean(opts.dryRun),
    });

    const timeoutMs =
      opts.turnTimeoutMs != null && Number.isFinite(Number(opts.turnTimeoutMs)) && Number(opts.turnTimeoutMs) > 0
        ? Math.trunc(Number(opts.turnTimeoutMs))
        : opts.dryRun
          ? DEFAULT_DRY_RUN_TURN_TIMEOUT_MS
          : DEFAULT_LIVE_TURN_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    let turnRow = null;
    while (performance.now() < deadline) {
      turnRow = direct.listTurns(session.id, { limit: 20 }).find((t) => t.id === turn.id);
      if (['completed', 'failed', 'cancelled', 'reconciling'].includes(turnRow?.state)) break;
      await delay(20);
    }
    if (!['completed', 'failed', 'cancelled', 'reconciling'].includes(turnRow?.state)) {
      direct.cancelTurn(turn.id);
      await direct.waitForTurnTerminal(turn.id, { timeoutMs: 5_000 }).catch(() => {});
      turnRow = direct.listTurns(session.id, { limit: 20 }).find((t) => t.id === turn.id) ?? turnRow;
    } else if (turnRow?.state !== 'reconciling') {
      await direct.waitForTurnTerminal(turn.id, { timeoutMs: 5_000 }).catch(() => {});
    }

    const wallClockMs = Math.max(1, Math.round(performance.now() - started));
    await sessionSandbox?.repairHostWorkspacePermissions?.().catch(() => {});
    const extractDiffFn = runtimeDeps.extractInstanceGitDiff ?? extractInstanceGitDiff;
    const { patch } = await extractDiffFn(workspaceRoot, effectiveBaseCommit);

    const prediction = formatPredictionRecord({
      instanceId: instance.instance_id,
      modelName: modelNameForPrediction,
      modelPatch: patch,
    });
    const telemetry = extractTurnTelemetryRow({
      store,
      turnId: turn.id,
      sessionId: session.id,
      instance,
      arm,
      modelName: modelNameForPrediction,
      wallClockMs,
      modelPatch: patch,
      turnRow,
    });

    return { prediction, telemetry };
  } finally {
    try {
      unsub?.();
      await direct.close();
    } finally {
      await sessionSandbox?.destroy?.().catch(() => {});
      store.close();
      safeRmRf(stateDir);
    }
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

const SHARD_JSONL_FILE_RE = /^(predictions|telemetry|eval)\.([a-z0-9_-]+)\.jsonl$/i;
const NATURAL_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareLexAsc(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

function hasShardJsonlFiles(dirPath) {
  try {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return false;
    return readdirSync(dirPath, { withFileTypes: true }).some(
      (entry) => entry.isFile() && SHARD_JSONL_FILE_RE.test(entry.name),
    );
  } catch {
    return false;
  }
}

function discoverShardDirectories(rawDirs, { outputDir = null, resume = false } = {}) {
  const discovered = [];
  const seen = new Set();
  const addDir = (dirPath) => {
    const abs = resolve(String(dirPath));
    if (seen.has(abs)) return;
    try {
      if (existsSync(abs) && statSync(abs).isDirectory()) {
        seen.add(abs);
        discovered.push(abs);
      }
    } catch {
      // Ignore inaccessible path
    }
  };

  if (resume && outputDir && hasShardJsonlFiles(outputDir)) {
    addDir(outputDir);
  }

  for (const rawDir of rawDirs) {
    const absDir = resolve(String(rawDir));
    let isDir = false;
    try {
      isDir = existsSync(absDir) && statSync(absDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;

    if (hasShardJsonlFiles(absDir)) {
      addDir(absDir);
    }

    const subdirs = readdirSync(absDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => NATURAL_NAME_COLLATOR.compare(a, b));

    for (const name of subdirs) {
      const subPath = join(absDir, name);
      if (/^(?:swebench-)?shard-/i.test(name) || hasShardJsonlFiles(subPath)) {
        addDir(subPath);
      }
    }
  }

  if (discovered.length === 0) {
    throw new Error(
      `No existing shard directories found for --merge-shards (${rawDirs.join(', ')})`,
    );
  }

  return discovered;
}

function discoverArmsInShardDirs(sourceDirs) {
  const found = new Set();
  for (const dir of sourceDirs) {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = SHARD_JSONL_FILE_RE.exec(entry.name);
      if (match?.[2]) {
        found.add(match[2].toLowerCase());
      }
    }
  }
  const ordered = [];
  for (const arm of DEFAULT_ARMS) {
    if (found.has(arm)) {
      ordered.push(arm);
      found.delete(arm);
    }
  }
  return [...ordered, ...[...found].sort(compareLexAsc)];
}

function getShardCandidateRank(cand) {
  const tele = cand.telemetry;
  const pred = cand.prediction;
  const ev = cand.evalRecord;
  const retryableOutage = isRetryableOutageTelemetry(tele, ev);

  const nonEnvError = tele
    ? !retryableOutage
      ? 1
      : 0
    : ev?.reason === 'env_error' && !pred
      ? 0
      : 1;
  const teleAndPred = tele && !retryableOutage && pred ? 1 : 0;

  const evalReason = ev?.reason ?? tele?.evalReason ?? null;
  const isEvaluated = Boolean(ev) || typeof tele?.resolved === 'boolean';
  const evaluatedGood = !retryableOutage && isEvaluated && evalReason !== 'env_error' ? 1 : 0;
  const resolvedGood = ev?.resolved === true || tele?.resolved === true ? 1 : 0;

  const completed = tele?.status === 'completed' ? 1 : 0;
  const cacheAvailable = tele?.cacheStatus === 'available' ? 1 : 0;
  const nonEmptyPatch =
    Boolean(tele?.nonEmptyPatch) || String(pred?.model_patch ?? '').trim().length > 0 ? 1 : 0;

  return [
    nonEnvError,
    teleAndPred,
    evaluatedGood,
    resolvedGood,
    completed,
    cacheAvailable,
    nonEmptyPatch,
  ];
}

function isBetterShardCandidate(next, prev) {
  const nextRank = getShardCandidateRank(next);
  const prevRank = getShardCandidateRank(prev);
  for (let i = 0; i < nextRank.length; i++) {
    if (nextRank[i] !== prevRank[i]) {
      return nextRank[i] > prevRank[i];
    }
  }
  const tsNext = next.telemetry?.timestamp ? Date.parse(next.telemetry.timestamp) : NaN;
  const tsPrev = prev.telemetry?.timestamp ? Date.parse(prev.telemetry.timestamp) : NaN;
  if (Number.isFinite(tsNext) && Number.isFinite(tsPrev) && tsNext !== tsPrev) {
    return tsNext > tsPrev;
  }
  return next.dirIdx >= prev.dirIdx;
}

async function resolveCanonicalInstanceOrderForMerge(opts, runtimeDeps, outputDir) {
  if (opts.dataset) {
    const dsPath = await resolveDatasetInputPath(opts, runtimeDeps);
    let instances = loadSweBenchDataset(dsPath, {
      instanceIds: opts.instanceIds,
      limit: opts.subset ? null : opts.limit,
    });
    if (opts.subset) {
      const subRes = selectSweBenchSubset(instances, {
        preset: opts.subset,
        seed: opts.seed,
        outputDir,
      });
      instances = subRes.instances;
      if (opts.limit != null && opts.limit > 0) {
        instances = instances.slice(0, opts.limit);
      }
    }
    return instances.map((inst) => inst.instance_id);
  }
  if (opts.subset) {
    const useFull = getRecommendedDatasetForSubset(opts.subset) === 'hf:verified-full';
    const cachePath = getDefaultSweBenchCachePath(
      undefined,
      useFull ? 'swebench_verified.jsonl' : 'swebench_verified_mini.jsonl',
    );
    if (existsSync(cachePath)) {
      let instances = loadSweBenchDataset(cachePath, {
        instanceIds: opts.instanceIds,
        limit: null,
      });
      const subRes = selectSweBenchSubset(instances, {
        preset: opts.subset,
        seed: opts.seed,
        outputDir,
      });
      instances = subRes.instances;
      if (opts.limit != null && opts.limit > 0) {
        instances = instances.slice(0, opts.limit);
      }
      return instances.map((inst) => inst.instance_id);
    }
  }
  return null;
}

async function mergeSweBenchShards(opts, rawOpts, runtimeDeps = {}) {
  const outputDir = opts.outputDir
    ? resolve(String(opts.outputDir))
    : resolve(process.cwd(), 'swebench-results');
  const sourceDirs = discoverShardDirectories(opts.mergeShards, {
    outputDir,
    resume: opts.resume,
  });
  mkdirSync(outputDir, { recursive: true });

  const discoveredArms = discoverArmsInShardDirs(sourceDirs);
  const armsExplicit =
    rawOpts?.[ARMS_EXPLICIT_SYM] !== undefined
      ? Boolean(rawOpts[ARMS_EXPLICIT_SYM])
      : Array.isArray(rawOpts?.arms) && rawOpts.arms.length > 0;
  const arms = armsExplicit
    ? opts.arms
    : discoveredArms.length > 0
      ? discoveredArms
      : opts.arms;

  const canonicalIds = await resolveCanonicalInstanceOrderForMerge(opts, runtimeDeps, outputDir);
  const orderIndex = canonicalIds
    ? new Map(canonicalIds.map((id, idx) => [id, idx]))
    : null;
  const compareIds = (a, b) => {
    if (orderIndex) {
      const idxA = orderIndex.get(a);
      const idxB = orderIndex.get(b);
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
      if (idxA !== undefined) return -1;
      if (idxB !== undefined) return 1;
    }
    return compareLexAsc(a, b);
  };

  const predictionsByArm = {};
  const telemetryByArm = {};
  const evalResultsByArm = {};
  const predictionsFiles = {};
  const telemetryFiles = {};
  const evalFiles = {};
  const seenMergedIds = new Set();

  for (const arm of arms) {
    const bestById = new Map();
    let sawEvalFile = false;

    for (let dirIdx = 0; dirIdx < sourceDirs.length; dirIdx++) {
      const dir = sourceDirs[dirIdx];
      const predMap = readJsonlRecords(join(dir, `predictions.${arm}.jsonl`), 'instance_id');
      const teleMap = readJsonlRecords(join(dir, `telemetry.${arm}.jsonl`), 'instance_id');
      const evalFilePath = join(dir, `eval.${arm}.jsonl`);
      if (existsSync(evalFilePath)) sawEvalFile = true;
      const evalMap = readJsonlRecords(evalFilePath, 'instance_id');

      const dirIds = new Set([...predMap.keys(), ...teleMap.keys(), ...evalMap.keys()]);
      for (const id of dirIds) {
        const candidate = {
          instance_id: id,
          prediction: predMap.get(id) ?? null,
          telemetry: teleMap.get(id) ?? null,
          evalRecord: evalMap.get(id) ?? null,
          dirIdx,
        };
        const prev = bestById.get(id);
        if (!prev || isBetterShardCandidate(candidate, prev)) {
          bestById.set(id, candidate);
        }
      }
    }

    const sortedCandidates = [...bestById.values()].sort((a, b) =>
      compareIds(a.instance_id, b.instance_id),
    );
    const preds = [];
    const rawTele = [];
    const evals = [];

    for (const cand of sortedCandidates) {
      seenMergedIds.add(cand.instance_id);
      if (cand.prediction) preds.push(cand.prediction);
      if (cand.evalRecord) evals.push(cand.evalRecord);
      if (cand.telemetry) {
        rawTele.push(cand.telemetry);
      } else if (cand.evalRecord) {
        rawTele.push({
          instance_id: cand.instance_id,
          arm,
          model: cand.prediction?.model_name_or_path ?? opts.model ?? 'eval',
          status: 'completed',
          wallClockMs: 0,
          steps: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheEligibleInputTokens: null,
          cacheStatus: 'missing',
          cacheHitRate: null,
          nonEmptyPatch: Boolean(cand.prediction?.model_patch?.trim()),
          admissionOriginalTokens: 0,
          admissionInjectedTokens: 0,
          admissionSavedTokens: 0,
          admissionTokenReductionRate: 0,
          epochTransitions: 0,
        });
      }
    }

    const mergedTele = mergeEvalResultsIntoTelemetry(rawTele, evals);
    predictionsByArm[arm] = preds;
    evalResultsByArm[arm] = evals;
    telemetryByArm[arm] = mergedTele;

    const predOutPath = join(outputDir, `predictions.${arm}.jsonl`);
    const teleOutPath = join(outputDir, `telemetry.${arm}.jsonl`);
    const evalOutPath = join(outputDir, `eval.${arm}.jsonl`);
    writeJsonlRecords(predOutPath, preds);
    writeJsonlRecords(teleOutPath, mergedTele);
    predictionsFiles[arm] = predOutPath;
    telemetryFiles[arm] = teleOutPath;
    if (evals.length > 0 || sawEvalFile) {
      writeJsonlRecords(evalOutPath, evals);
      evalFiles[arm] = evalOutPath;
    }
  }

  const expectedIds = canonicalIds
    ? [...canonicalIds]
    : [...seenMergedIds].sort(compareLexAsc);
  const missingByArm = {};
  const envErrorByArm = {};
  const metricsByArm = {};
  const evalByArm = {};

  for (const arm of arms) {
    const teleMap = new Map(telemetryByArm[arm].map((r) => [r.instance_id, r]));
    const predMap = new Map(predictionsByArm[arm].map((r) => [r.instance_id, r]));
    const evalMap = new Map(evalResultsByArm[arm].map((r) => [r.instance_id, r]));

    missingByArm[arm] = expectedIds.filter(
      (id) => !teleMap.has(id) && !predMap.has(id) && !evalMap.has(id),
    );
    const envErrIds = new Set();
    for (const row of telemetryByArm[arm]) {
      if (
        row?.status === 'env_error' ||
        row?.evalReason === 'env_error' ||
        isRetryableOutageTelemetry(row, evalMap.get(row.instance_id))
      ) {
        envErrIds.add(row.instance_id);
      }
    }
    for (const ev of evalResultsByArm[arm]) {
      if (ev?.reason === 'env_error') {
        envErrIds.add(ev.instance_id);
      }
    }
    envErrorByArm[arm] = [...envErrIds].sort(compareIds);

    metricsByArm[arm] = computeArmAggregateMetrics(
      arm,
      telemetryByArm[arm],
      predictionsByArm[arm],
    );
    if (evalResultsByArm[arm].length > 0) {
      const results = evalResultsByArm[arm];
      const resolvedCount = results.filter((r) => Boolean(r?.resolved)).length;
      evalByArm[arm] = {
        totalInstances: expectedIds.length,
        evaluatedCount: results.length,
        resolvedCount,
        resolvedRate: round4(resolvedCount / results.length),
        results,
      };
    }
  }

  const pairedByArm = computePairedResolutionMetrics(arms, telemetryByArm, arms[0]);
  const summaryModel =
    opts.model ||
    arms
      .map((a) => telemetryByArm[a]?.find((r) => r?.status !== 'env_error' && r?.model)?.model)
      .find(Boolean) ||
    arms.map((a) => predictionsByArm[a]?.[0]?.model_name_or_path).find(Boolean) ||
    'default';

  const summaryPath = join(outputDir, 'summary.md');
  const md = renderSummaryMarkdown({
    arms,
    metricsByArm,
    telemetryByArm,
    pairedByArm,
    meta: {
      dryRun: false,
      evalOnly: false,
      model: summaryModel,
      maxSteps: opts.maxSteps,
      resumed: opts.resume,
      updatedAt: new Date().toISOString(),
    },
  });
  writeFileSync(summaryPath, md, { encoding: 'utf8', mode: 0o600 });

  const hasAnyEvalRecords = arms.some((arm) => (evalResultsByArm[arm]?.length ?? 0) > 0);
  let latexPath = null;
  if (opts.exportLatex || hasAnyEvalRecords) {
    latexPath = opts.exportLatexPath
      ? resolve(String(opts.exportLatexPath))
      : join(outputDir, 'swebench-paper-table.tex');
    mkdirSync(dirname(latexPath), { recursive: true });
    const tex = renderPaperLatexTable({
      arms,
      metricsByArm,
      pairedByArm,
      meta: {
        subset: opts.subset ?? null,
        seed: opts.seed,
        model: summaryModel,
      },
    });
    writeFileSync(latexPath, tex, { encoding: 'utf8', mode: 0o600 });
  }

  return {
    benchmarkId: SWEBENCH_BENCHMARK_ID,
    version: SWEBENCH_BENCHMARK_VERSION,
    action: 'merge-shards',
    outputDir,
    sourceDirs,
    arms,
    instancesCount: seenMergedIds.size,
    expectedInstancesCount: expectedIds.length,
    mergedCountByArm: Object.fromEntries(
      arms.map((arm) => [
        arm,
        new Set([
          ...telemetryByArm[arm].map((r) => r.instance_id),
          ...predictionsByArm[arm].map((r) => r.instance_id),
        ]).size,
      ]),
    ),
    missingByArm,
    envErrorByArm,
    summaryPath,
    predictionsFiles,
    telemetryFiles,
    evalFiles,
    evalByArm,
    latexPath,
    metricsByArm,
    pairedByArm,
    predictionsByArm,
    telemetryByArm,
  };
}

/**
 * Executes the SWE-bench Verified benchmark across requested ACI arms and writes
 * `predictions.<arm>.jsonl`, `telemetry.<arm>.jsonl`, `eval.<arm>.jsonl`,
 * `summary.md`, and optional `swebench-paper-table.tex`.
 */
export async function runSweBenchBenchmark(rawOpts = {}, runtimeDeps = {}) {
  const opts = {
    dataset: rawOpts.dataset ?? null,
    dryRun: Boolean(rawOpts.dryRun),
    arms: Array.isArray(rawOpts.arms) && rawOpts.arms.length ? [...rawOpts.arms] : [...DEFAULT_ARMS],
    model: rawOpts.model ?? null,
    maxSteps: Math.min(MAX_ALLOWED_STEPS, Math.max(1, Number(rawOpts.maxSteps ?? DEFAULT_MAX_STEPS))),
    turnTimeoutMs:
      rawOpts.turnTimeoutMs != null && Number.isFinite(Number(rawOpts.turnTimeoutMs)) && Number(rawOpts.turnTimeoutMs) > 0
        ? Math.trunc(Number(rawOpts.turnTimeoutMs))
        : Boolean(rawOpts.dryRun)
          ? DEFAULT_DRY_RUN_TURN_TIMEOUT_MS
          : DEFAULT_LIVE_TURN_TIMEOUT_MS,
    outputDir: rawOpts.outputDir ?? null,
    workspaceRoot: rawOpts.workspaceRoot ?? null,
    dockerImage: rawOpts.dockerImage ?? null,
    dockerPreset: rawOpts.dockerPreset ?? null,
    pull: rawOpts.pull ?? 'missing',
    containerMemory: rawOpts.containerMemory ?? '2g',
    cleanupImages: rawOpts.cleanupImages !== undefined ? Boolean(rawOpts.cleanupImages) : true,
    useAppPool: rawOpts.useAppPool !== undefined ? rawOpts.useAppPool : null,
    appDataDir: rawOpts.appDataDir ?? null,
    excludeAccounts: Array.isArray(rawOpts.excludeAccounts)
      ? [...rawOpts.excludeAccounts]
      : typeof rawOpts.excludeAccounts === 'string'
        ? rawOpts.excludeAccounts
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    endpoint: rawOpts.endpoint ?? null,
    protocol: rawOpts.protocol ?? null,
    supervisorModel: rawOpts.supervisorModel ?? null,
    deterministicAdmission: Boolean(rawOpts.deterministicAdmission),
    fetchDataset: Boolean(rawOpts.fetchDataset),
    fetchDatasetPath: rawOpts.fetchDatasetPath ?? null,
    subset: rawOpts.subset ?? null,
    seed: rawOpts.seed != null && Number.isInteger(Number(rawOpts.seed)) ? Number(rawOpts.seed) : 42,
    shard: rawOpts.shard != null ? parseSweBenchShardSpec(rawOpts.shard) : null,
    mergeShards: Array.isArray(rawOpts.mergeShards)
      ? rawOpts.mergeShards.map((s) => String(s).trim()).filter(Boolean)
      : typeof rawOpts.mergeShards === 'string'
        ? rawOpts.mergeShards
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : null,
    evaluate: Boolean(rawOpts.evaluate),
    evalOnly: Boolean(rawOpts.evalOnly),
    predictions: rawOpts.predictions ?? null,
    exportLatex: Boolean(rawOpts.exportLatex),
    exportLatexPath: rawOpts.exportLatexPath ?? null,
    instanceIds: rawOpts.instanceIds ?? null,
    limit: rawOpts.limit ?? null,
    concurrency: Math.max(1, Number(rawOpts.concurrency ?? 1)),
    resume: Boolean(rawOpts.resume),
    json: Boolean(rawOpts.json),
  };

  if (opts.mergeShards !== null) {
    if (opts.mergeShards.length === 0) {
      throw new Error('--merge-shards requires at least one directory path');
    }
    return mergeSweBenchShards(opts, rawOpts, runtimeDeps);
  }

  const memorySwap = computeMemorySwap(opts.containerMemory);
  const removeImgFn = runtimeDeps.removeDockerImage ?? removeDockerImage;

  // Standalone --fetch-dataset mode (defaults to verified-mini 50-instance dataset, or verified-full for diverse-* subsets)
  if (opts.fetchDataset && !opts.dataset && !opts.dryRun && !opts.evalOnly) {
    const useFull = getRecommendedDatasetForSubset(opts.subset) === 'hf:verified-full';
    const datasetId = useFull ? SWEBENCH_HF_FULL_DATASET_ID : SWEBENCH_HF_MINI_DATASET_ID;
    const targetPath = opts.fetchDatasetPath
      ? resolve(String(opts.fetchDatasetPath))
      : getDefaultSweBenchCachePath(
          undefined,
          useFull ? 'swebench_verified.jsonl' : 'swebench_verified_mini.jsonl',
        );
    const fetchFn = runtimeDeps.fetchSweBenchVerifiedDataset ?? fetchSweBenchVerifiedDataset;
    const fetched = await fetchFn({
      outputPath: targetPath,
      datasetId,
    });
    return {
      benchmarkId: SWEBENCH_BENCHMARK_ID,
      version: SWEBENCH_BENCHMARK_VERSION,
      action: 'fetch-dataset',
      outputPath: fetched.outputPath,
      count: fetched.count,
    };
  }

  // Standalone --eval-only mode
  if (opts.evalOnly) {
    if (!opts.predictions || !opts.dataset) {
      throw new Error('--eval-only requires both --predictions <path> and --dataset <path>');
    }
    const predPath = resolve(String(opts.predictions));
    if (!existsSync(predPath)) {
      throw new Error(`Predictions file not found: ${predPath}`);
    }
    const outputDir = opts.outputDir ? resolve(String(opts.outputDir)) : dirname(predPath);
    mkdirSync(outputDir, { recursive: true });

    const dsPath = await resolveDatasetInputPath(opts, runtimeDeps);
    let instances = loadSweBenchDataset(dsPath, {
      instanceIds: opts.instanceIds,
      limit: opts.subset ? null : opts.limit,
    });
    if (opts.subset) {
      const subRes = selectSweBenchSubset(instances, {
        preset: opts.subset,
        seed: opts.seed,
        outputDir,
      });
      instances = subRes.instances;
      if (opts.limit != null && opts.limit > 0) {
        instances = instances.slice(0, opts.limit);
      }
    }
    if (opts.shard) {
      instances = sliceInstancesForShard(instances, opts.shard);
    }

    const predMatch = /^predictions\.([a-z0-9_-]+)\.jsonl$/i.exec(basename(predPath));
    const armsExplicit = Array.isArray(rawOpts.arms) && rawOpts.arms.length > 0;
    const arm = predMatch?.[1] ?? (armsExplicit ? opts.arms[0] : 'eval');
    const evalOutPath = join(outputDir, `eval.${arm}.jsonl`);
    const imageResolver = buildEvalImageResolver(opts, runtimeDeps);
    const createDockerSession = buildEvalDockerSessionFactory(opts, runtimeDeps);
    const evalFn = runtimeDeps.evaluateSweBenchPredictions ?? evaluateSweBenchPredictions;
    const evalRes = await evalFn({
      instances,
      predictionsPath: predPath,
      imageResolver,
      createDockerSession,
      pull: opts.pull,
      memory: opts.containerMemory,
      ...(memorySwap ? { memorySwap } : {}),
      concurrency: opts.concurrency,
      outputPath: evalOutPath,
      ...(opts.cleanupImages
        ? {
            onInstanceDone: async ({ image, usedDocker }) => {
              if (image && usedDocker !== false) await removeImgFn(image).catch(() => {});
            },
          }
        : {}),
    });

    const predMap = readJsonlRecords(predPath, 'instance_id');
    const predictions = [...predMap.values()];
    const telePath = join(outputDir, `telemetry.${arm}.jsonl`);
    const existingTeleMap = readJsonlRecords(telePath, 'instance_id');
    let baseTelemetry = [...existingTeleMap.values()];
    if (baseTelemetry.length === 0) {
      const predById = new Map(predictions.map((p) => [p.instance_id, p]));
      baseTelemetry = (evalRes.results ?? []).map((er) => ({
        instance_id: er.instance_id,
        arm,
        model: predById.get(er.instance_id)?.model_name_or_path ?? opts.model ?? 'eval',
        status: 'completed',
        wallClockMs: 0,
        steps: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheEligibleInputTokens: null,
        cacheStatus: 'missing',
        cacheHitRate: null,
        nonEmptyPatch: Boolean(predById.get(er.instance_id)?.model_patch?.trim()),
        admissionOriginalTokens: 0,
        admissionInjectedTokens: 0,
        admissionSavedTokens: 0,
        admissionTokenReductionRate: 0,
        epochTransitions: 0,
      }));
    }
    const mergedTelemetry = mergeEvalResultsIntoTelemetry(baseTelemetry, evalRes.results ?? []);
    if (existsSync(telePath) || mergedTelemetry.length > 0) {
      writeJsonlRecords(telePath, mergedTelemetry);
    }

    const arms = [arm];
    const telemetryByArm = { [arm]: mergedTelemetry };
    const predictionsByArm = { [arm]: predictions };
    const metricsByArm = {
      [arm]: computeArmAggregateMetrics(arm, mergedTelemetry, predictions),
    };
    const pairedByArm = computePairedResolutionMetrics(arms, telemetryByArm, arm);

    const summaryPath = join(outputDir, 'summary.md');
    const md = renderSummaryMarkdown({
      arms,
      metricsByArm,
      telemetryByArm,
      pairedByArm,
      meta: {
        dryRun: false,
        evalOnly: true,
        model: opts.model || predictions[0]?.model_name_or_path || 'eval',
        maxSteps: opts.maxSteps,
        resumed: false,
        updatedAt: new Date().toISOString(),
      },
    });
    writeFileSync(summaryPath, md, { encoding: 'utf8', mode: 0o600 });

    let latexPath = null;
    if (opts.exportLatex || opts.evalOnly) {
      latexPath = opts.exportLatexPath
        ? resolve(String(opts.exportLatexPath))
        : join(outputDir, 'swebench-paper-table.tex');
      mkdirSync(dirname(latexPath), { recursive: true });
      const tex = renderPaperLatexTable({
        arms,
        metricsByArm,
        pairedByArm,
        meta: {
          subset: opts.subset ?? 'custom',
          model: opts.model || predictions[0]?.model_name_or_path || 'eval',
        },
      });
      writeFileSync(latexPath, tex, { encoding: 'utf8', mode: 0o600 });
    }

    return {
      benchmarkId: SWEBENCH_BENCHMARK_ID,
      version: SWEBENCH_BENCHMARK_VERSION,
      evalOnly: true,
      outputDir,
      arms,
      instancesCount: instances.length,
      summaryPath,
      evalFiles: { [arm]: evalOutPath },
      evalByArm: { [arm]: evalRes },
      latexPath,
      metricsByArm,
      pairedByArm,
      predictionsByArm,
      telemetryByArm,
    };
  }

  let createdTempOutput = false;
  const outputDir = opts.outputDir
    ? resolve(String(opts.outputDir))
    : opts.dryRun
      ? ((createdTempOutput = true), mkdtempSync(join(tmpdir(), 'agent-us-swebench-out-')))
      : resolve(process.cwd(), 'swebench-results');
  mkdirSync(outputDir, { recursive: true });

  const useAppPoolMode = shouldUseAppPool(opts, runtimeDeps);
  const providerConfig =
    !opts.dryRun && !runtimeDeps.adapter && !runtimeDeps.createAdapter && !useAppPoolMode
      ? resolveLiveProviderConfig(opts, runtimeDeps.env ?? process.env)
      : null;
  let dryRunRepoDir = null;

  try {
    let instances;
    if (opts.dryRun) {
      const dry = createDryRunRepository();
      dryRunRepoDir = dry.repoDir;
      instances = [dry.instance];
      if (Array.isArray(opts.instanceIds) && opts.instanceIds.length > 0) {
        const wanted = new Set(opts.instanceIds);
        instances = instances.filter((inst) => wanted.has(inst.instance_id));
      }
      if (opts.limit != null && opts.limit > 0) {
        instances = instances.slice(0, opts.limit);
      }
    } else {
      const dsPath = await resolveDatasetInputPath(opts, runtimeDeps);
      instances = loadSweBenchDataset(dsPath, {
        instanceIds: opts.instanceIds,
        limit: opts.subset ? null : opts.limit,
      });
      if (opts.subset) {
        const subRes = selectSweBenchSubset(instances, {
          preset: opts.subset,
          seed: opts.seed,
          outputDir,
        });
        instances = subRes.instances;
        if (opts.limit != null && opts.limit > 0) {
          instances = instances.slice(0, opts.limit);
        }
      }
    }
    if (opts.shard) {
      instances = sliceInstancesForShard(instances, opts.shard);
    }

    const shardIds = opts.shard ? new Set(instances.map((i) => i.instance_id)) : null;
    const currentRunIds = new Set(instances.map((i) => i.instance_id));
    const predictionsByArm = {};
    const telemetryByArm = {};
    const completedByArm = {};
    const filePathsByArm = {};
    const evalFiles = {};
    const evalResultsByArm = {};

    for (const arm of opts.arms) {
      const resumeState = opts.resume
        ? loadCompletedInstanceIds(outputDir, arm)
        : {
            predictionsById: new Map(),
            telemetryById: new Map(),
            evalById: new Map(),
            completedIds: new Set(),
            predPath: join(outputDir, `predictions.${arm}.jsonl`),
            telePath: join(outputDir, `telemetry.${arm}.jsonl`),
            evalPath: join(outputDir, `eval.${arm}.jsonl`),
          };

      const staleRetryableIds = new Set();
      if (opts.resume) {
        for (const [id, tele] of resumeState.telemetryById.entries()) {
          if (!currentRunIds.has(id)) continue;
          if (resumeState.completedIds.has(id)) continue;
          const evalRow = resumeState.evalById?.get(id) ?? null;
          if (isRetryableOutageTelemetry(tele, evalRow)) {
            staleRetryableIds.add(id);
          }
        }
      }

      const filteredPreds = [...resumeState.predictionsById.values()].filter(
        (r) => (!shardIds || shardIds.has(r.instance_id)) && !staleRetryableIds.has(r.instance_id),
      );
      const filteredTele = [...resumeState.telemetryById.values()].filter(
        (r) => (!shardIds || shardIds.has(r.instance_id)) && !staleRetryableIds.has(r.instance_id),
      );
      const filteredCompleted = shardIds
        ? new Set([...resumeState.completedIds].filter((id) => shardIds.has(id)))
        : resumeState.completedIds;

      predictionsByArm[arm] = filteredPreds;
      telemetryByArm[arm] = filteredTele;
      completedByArm[arm] = filteredCompleted;

      if ((shardIds && opts.resume) || (opts.resume && staleRetryableIds.size > 0)) {
        writeJsonlRecords(resumeState.predPath, filteredPreds);
        writeJsonlRecords(resumeState.telePath, filteredTele);
      } else {
        prepareJsonlFile(resumeState.predPath, opts.resume);
        prepareJsonlFile(resumeState.telePath, opts.resume);
      }
      filePathsByArm[arm] = { predPath: resumeState.predPath, telePath: resumeState.telePath };

      const evalPath = resumeState.evalPath ?? join(outputDir, `eval.${arm}.jsonl`);
      if (opts.evaluate) {
        evalFiles[arm] = evalPath;
        if (opts.resume && existsSync(evalPath)) {
          const rawEvalRows = [
            ...(resumeState.evalById ?? readJsonlRecords(evalPath, 'instance_id')).values(),
          ];
          const evalRows = rawEvalRows.filter(
            (r) => (!shardIds || shardIds.has(r.instance_id)) && !staleRetryableIds.has(r.instance_id),
          );
          if (shardIds || evalRows.length !== rawEvalRows.length) {
            writeJsonlRecords(evalPath, evalRows);
          }
          evalResultsByArm[arm] = evalRows;
        } else {
          prepareJsonlFile(evalPath, false);
          evalResultsByArm[arm] = [];
        }
      } else if (opts.resume && staleRetryableIds.size > 0 && existsSync(evalPath)) {
        const rawEvalRows = [
          ...(resumeState.evalById ?? readJsonlRecords(evalPath, 'instance_id')).values(),
        ];
        const evalRows = rawEvalRows.filter((r) => !staleRetryableIds.has(r.instance_id));
        if (evalRows.length !== rawEvalRows.length) {
          writeJsonlRecords(evalPath, evalRows);
        }
      }
    }

    const summaryPath = join(outputDir, 'summary.md');
    let evalByArm = {};
    let pairedByArm = {};
    const resolveBenchmarkSummaryModel = () =>
      opts.model ||
      providerConfig?.model ||
      telemetryByArm[opts.arms[0]]?.find(
        (r) =>
          r?.status !== 'env_error' &&
          !TRANSIENT_PROVIDER_OUTAGE_RE.test(String(r?.error ?? '')) &&
          r?.model,
      )?.model ||
      telemetryByArm[opts.arms[0]]?.find((r) => r?.status !== 'env_error' && r?.model)?.model ||
      telemetryByArm[opts.arms[0]]?.[0]?.model ||
      (opts.dryRun ? 'swebench-dry-run-sim' : 'default');
    const writeIncrementalSummary = () => {
      const metricsByArm = {};
      for (const arm of opts.arms) {
        metricsByArm[arm] = computeArmAggregateMetrics(
          arm,
          telemetryByArm[arm],
          predictionsByArm[arm],
        );
      }
      pairedByArm = computePairedResolutionMetrics(opts.arms, telemetryByArm, opts.arms[0]);
      const summaryModel = resolveBenchmarkSummaryModel();
      const md = renderSummaryMarkdown({
        arms: opts.arms,
        metricsByArm,
        telemetryByArm,
        pairedByArm,
        meta: {
          dryRun: opts.dryRun,
          model: summaryModel,
          maxSteps: opts.maxSteps,
          resumed: opts.resume,
          updatedAt: new Date().toISOString(),
        },
      });
      writeFileSync(summaryPath, md, { encoding: 'utf8', mode: 0o600 });
      return metricsByArm;
    };

    const progressLog = runtimeDeps.log ?? (opts.json ? console.error : console.log);
    const shardTag = opts.shard ? ` shard=${opts.shard.index}/${opts.shard.total}` : '';
    const logSweProgress = (instanceIdx, instance, arm, t) => {
      const cacheHit =
        t?.cacheStatus === 'available' && t?.cacheHitRate != null
          ? `${(t.cacheHitRate * 100).toFixed(1)}%`
          : 'N/A';
      progressLog(
        `[SWE-PROGRESS]${shardTag} idx=${instanceIdx + 1}/${instances.length} instance=${instance.instance_id} arm=${arm} status=${t?.status ?? 'unknown'} steps=${t?.steps ?? 0} inTok=${t?.inputTokens ?? 0} cacheHit=${cacheHit}`,
      );
    };
    const logSweEval = (instanceIdx, instance, arm, resRow) => {
      progressLog(
        `[SWE-EVAL]${shardTag} idx=${instanceIdx + 1}/${instances.length} instance=${instance.instance_id} arm=${arm} resolved=${Boolean(resRow?.resolved)} reason=${resRow?.reason ?? 'unknown'}`,
      );
    };

    const persistResult = (arm, { prediction = null, telemetry }) => {
      const { predPath, telePath } = filePathsByArm[arm];
      if (prediction) {
        appendJsonlRecord(predPath, prediction);
        upsertRecordByInstanceId(predictionsByArm[arm], prediction);
      }
      if (telemetry) {
        appendJsonlRecord(telePath, telemetry);
        upsertRecordByInstanceId(telemetryByArm[arm], telemetry);
      }
      writeIncrementalSummary();
    };

    if (opts.dryRun) {
      for (const arm of opts.arms) {
        for (let instanceIdx = 0; instanceIdx < instances.length; instanceIdx++) {
          const instance = instances[instanceIdx];
          if (completedByArm[arm].has(instance.instance_id)) continue;
          await resetGitWorktreeToCommit(dryRunRepoDir, instance.base_commit);
          const adapter = runtimeDeps.createAdapter
            ? runtimeDeps.createAdapter({ arm, instance })
            : runtimeDeps.adapter ?? new PrefixBlockCacheSimulatorAdapter();
          const result = await runSweBenchInstanceArm({
            instance,
            arm,
            workspaceRoot: dryRunRepoDir,
            opts,
            adapter,
            providerConfig,
            runtimeDeps,
          });
          persistResult(arm, result);
          logSweProgress(instanceIdx, instance, arm, result.telemetry);
          await resetGitWorktreeToCommit(dryRunRepoDir, instance.base_commit);
        }
      }
    } else {
      const hasAnyPendingWork = instances.some((inst) =>
        opts.arms.some((arm) => !completedByArm[arm].has(inst.instance_id)),
      );

      if (hasAnyPendingWork && useAppPoolMode && !runtimeDeps.loadAppPoolReadOnly) {
        const preDir = resolveAppDataDir(opts.appDataDir, {
          env: runtimeDeps.env ?? process.env,
        });
        const hasValidSource =
          Boolean(preDir) &&
          (existsSync(join(preDir, 'engine.sqlite')) ||
            existsSync(join(preDir, '.provider-env.json')));
        if (!hasValidSource) {
          throw new Error(
            `No App AccountPool database (engine.sqlite) found${preDir ? ` in ${preDir}` : ''}. ` +
              'Configure an enabled provider account in the app, pass --app-data-dir <dir>, or set an API key env var (DEEPSEEK_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, SWEBENCH_API_KEY).',
          );
        }
      }

      const imageResolver = opts.evaluate ? buildEvalImageResolver(opts, runtimeDeps) : null;
      const createDockerSession = opts.evaluate
        ? buildEvalDockerSessionFactory(opts, runtimeDeps)
        : null;
      const evalFn = runtimeDeps.evaluateSweBenchPredictions ?? evaluateSweBenchPredictions;
      const hasContainer = Boolean(opts.dockerImage || opts.dockerPreset);
      const extractFn = runtimeDeps.extractTestbedFromImage ?? extractTestbedFromImage;

      // Outer loop over instances -> inner loop over arms + per-instance eval + immediate docker rmi cleanup
      await runWithConcurrency(instances, opts.concurrency, async (instance, instanceIdx) => {
        const pendingArms = opts.arms.filter(
          (arm) => !completedByArm[arm].has(instance.instance_id),
        );
        const pendingEvalArms = opts.evaluate
          ? opts.arms.filter((arm) => {
              const hasPred = predictionsByArm[arm].some(
                (p) => p.instance_id === instance.instance_id,
              );
              const teleRow = telemetryByArm[arm].find(
                (t) => t.instance_id === instance.instance_id,
              );
              const alreadyEval = evalResultsByArm[arm]?.some(
                (e) => e.instance_id === instance.instance_id,
              );
              return hasPred && teleRow?.status !== 'env_error' && !alreadyEval;
            })
          : [];

        if (pendingArms.length === 0 && pendingEvalArms.length === 0) return;

        const instanceImage = hasContainer
          ? resolveSweBenchDockerImage({
              dockerImage: opts.dockerImage,
              dockerPreset: opts.dockerPreset,
              instance,
            })
          : null;
        const evalImage = opts.evaluate && imageResolver ? imageResolver(instance) : null;
        const imagesToCleanup = [...new Set([instanceImage, evalImage].filter(Boolean))];
        const hasLocalWorkspace = Boolean(instance.workspace_path || opts.workspaceRoot);

        let seedWs = null;
        let setupEnvError = null;
        try {
          if (pendingArms.length > 0 && !hasLocalWorkspace && hasContainer) {
            seedWs = mkdtempSync(join(tmpdir(), 'agent-us-swe-seed-'));
            try {
              await extractFn({
                image: instanceImage,
                targetDir: seedWs,
                baseCommit: instance.base_commit,
                pull: opts.pull ?? 'missing',
              });
            } catch (err) {
              setupEnvError = err;
            }
          }

          if (setupEnvError) {
            if (isFatalBenchmarkConfigError(setupEnvError)) {
              throw setupEnvError;
            }
            const warnFn = runtimeDeps.warn ?? console.error;
            for (const arm of pendingArms) {
              warnFn(
                `[INSTANCE-ERROR] instance=${instance.instance_id} arm=${arm} error=${redactSecrets(String(setupEnvError?.message || setupEnvError))}`,
              );
              const envErrTelemetry = buildEnvErrorTelemetryRow({
                instance,
                arm,
                modelName: opts.model || providerConfig?.model || `agent-us-${arm}`,
                error: setupEnvError,
              });
              persistResult(arm, { telemetry: envErrTelemetry });
              logSweProgress(instanceIdx, instance, arm, envErrTelemetry);
            }
            return;
          }

          for (const arm of pendingArms) {
            const armStarted = performance.now();
            let armWs = null;
            try {
              if (hasLocalWorkspace) {
                const sourceRepo = resolveSourceWorkspaceForInstance(instance, opts);
                armWs = await createIsolatedTrialWorkspace(sourceRepo, instance.base_commit);
              } else if (pendingArms.length === 1 && seedWs) {
                armWs = seedWs;
              } else if (seedWs) {
                armWs = mkdtempSync(join(tmpdir(), `agent-us-swe-ws-${arm}-`));
                cpSync(seedWs, armWs, { recursive: true });
              } else {
                const sourceRepo = resolveSourceWorkspaceForInstance(instance, opts);
                armWs = await createIsolatedTrialWorkspace(sourceRepo, instance.base_commit);
              }

              const adapter = runtimeDeps.createAdapter
                ? runtimeDeps.createAdapter({ arm, instance })
                : runtimeDeps.adapter ?? null;

              const result = await runSweBenchInstanceArm({
                instance,
                arm,
                workspaceRoot: armWs,
                opts,
                adapter,
                providerConfig,
                runtimeDeps,
                extractedFromImage: !hasLocalWorkspace && hasContainer,
              });
              if (
                !opts.dryRun &&
                result.telemetry?.cacheStatus === 'missing' &&
                Number(result.telemetry?.inputTokens ?? 0) > 0
              ) {
                const warnFn = runtimeDeps.warn ?? console.warn;
                warnFn(
                  `[CACHE-WARN] instance=${instance.instance_id} arm=${arm} model=${result.telemetry?.model ?? 'unknown'} inputTokens=${result.telemetry.inputTokens} returned cacheStatus=missing (0 cache telemetry; inspect upstream provider/route or exclude via --exclude-accounts)`,
                );
              }
              persistResult(arm, result);
              logSweProgress(instanceIdx, instance, arm, result.telemetry);
            } catch (err) {
              if (isFatalBenchmarkConfigError(err)) {
                throw err;
              }
              const warnFn = runtimeDeps.warn ?? console.error;
              warnFn(
                `[INSTANCE-ERROR] instance=${instance.instance_id} arm=${arm} error=${redactSecrets(String(err?.message || err))}`,
              );
              const envErrTelemetry = buildEnvErrorTelemetryRow({
                instance,
                arm,
                modelName: opts.model || providerConfig?.model || `agent-us-${arm}`,
                wallClockMs: Math.max(1, Math.round(performance.now() - armStarted)),
                error: err,
              });
              persistResult(arm, { telemetry: envErrTelemetry });
              logSweProgress(instanceIdx, instance, arm, envErrTelemetry);
            } finally {
              if (armWs && armWs !== seedWs) {
                safeRmRf(armWs);
              }
            }
          }

          if (opts.evaluate) {
            for (const arm of opts.arms) {
              const armPred = predictionsByArm[arm].find(
                (p) => p.instance_id === instance.instance_id,
              );
              const teleRow = telemetryByArm[arm].find(
                (t) => t.instance_id === instance.instance_id,
              );
              const alreadyEval = evalResultsByArm[arm]?.some(
                (e) => e.instance_id === instance.instance_id,
              );
              if (!armPred || teleRow?.status === 'env_error' || alreadyEval) continue;

              try {
                const evalRes = await evalFn({
                  instances: [instance],
                  predictions: [armPred],
                  imageResolver,
                  createDockerSession,
                  pull: hasContainer && opts.pull === 'always' ? 'missing' : opts.pull,
                  memory: opts.containerMemory,
                  ...(memorySwap ? { memorySwap } : {}),
                  concurrency: 1,
                });
                const resRow = evalRes?.results?.[0];
                if (resRow) {
                  upsertRecordByInstanceId(evalResultsByArm[arm], resRow);
                  writeJsonlRecords(evalFiles[arm], evalResultsByArm[arm]);
                  telemetryByArm[arm] = mergeEvalResultsIntoTelemetry(
                    telemetryByArm[arm],
                    [resRow],
                  );
                  writeJsonlRecords(filePathsByArm[arm].telePath, telemetryByArm[arm]);
                  writeIncrementalSummary();
                  logSweEval(instanceIdx, instance, arm, resRow);
                }
              } catch (evalErr) {
                if (isFatalBenchmarkConfigError(evalErr)) {
                  throw evalErr;
                }
                const warnFn = runtimeDeps.warn ?? console.error;
                warnFn(
                  `[INSTANCE-ERROR] instance=${instance.instance_id} arm=${arm} stage=evaluate error=${redactSecrets(String(evalErr?.message || evalErr))}`,
                );
                const errResRow = {
                  instance_id: instance.instance_id,
                  resolved: false,
                  reason: 'env_error',
                  error: redactSecrets(String(evalErr?.message || evalErr)),
                };
                upsertRecordByInstanceId(evalResultsByArm[arm], errResRow);
                writeJsonlRecords(evalFiles[arm], evalResultsByArm[arm]);
                telemetryByArm[arm] = mergeEvalResultsIntoTelemetry(
                  telemetryByArm[arm],
                  [errResRow],
                );
                writeJsonlRecords(filePathsByArm[arm].telePath, telemetryByArm[arm]);
                writeIncrementalSummary();
                logSweEval(instanceIdx, instance, arm, errResRow);
              }
            }
          }
        } finally {
          if (seedWs) {
            safeRmRf(seedWs);
          }
          if (opts.cleanupImages && imagesToCleanup.length > 0) {
            for (const img of imagesToCleanup) {
              await removeImgFn(img).catch(() => {});
            }
          }
        }
      });

      if (opts.evaluate) {
        for (const arm of opts.arms) {
          const results = evalResultsByArm[arm] ?? [];
          const resolvedCount = results.filter((r) => Boolean(r?.resolved)).length;
          const evaluatedCount = results.length;
          evalByArm[arm] = {
            totalInstances: instances.length,
            evaluatedCount,
            resolvedCount,
            resolvedRate: evaluatedCount > 0 ? round4(resolvedCount / evaluatedCount) : 0,
            results,
          };
        }
      }
    }

    const metricsByArm = writeIncrementalSummary();

    let latexPath = null;
    if (opts.exportLatex || opts.evaluate) {
      latexPath = opts.exportLatexPath
        ? resolve(String(opts.exportLatexPath))
        : join(outputDir, 'swebench-paper-table.tex');
      mkdirSync(dirname(latexPath), { recursive: true });
      const tex = renderPaperLatexTable({
        arms: opts.arms,
        metricsByArm,
        pairedByArm,
        meta: {
          dryRun: opts.dryRun,
          subset: opts.subset ?? null,
          model: resolveBenchmarkSummaryModel(),
        },
      });
      writeFileSync(latexPath, tex, { encoding: 'utf8', mode: 0o600 });
    }

    return {
      benchmarkId: SWEBENCH_BENCHMARK_ID,
      version: SWEBENCH_BENCHMARK_VERSION,
      dryRun: opts.dryRun,
      outputDir,
      temporaryOutputDir: createdTempOutput,
      arms: opts.arms,
      shard: opts.shard,
      instancesCount: instances.length,
      resumed: opts.resume,
      summaryPath,
      predictionsFiles: Object.fromEntries(opts.arms.map((a) => [a, filePathsByArm[a].predPath])),
      telemetryFiles: Object.fromEntries(opts.arms.map((a) => [a, filePathsByArm[a].telePath])),
      evalFiles,
      evalByArm,
      latexPath,
      metricsByArm,
      pairedByArm,
      predictionsByArm,
      telemetryByArm,
    };
  } finally {
    if (dryRunRepoDir) {
      safeRmRf(dryRunRepoDir);
    }
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const argvPath = resolve(process.argv[1]);
  const selfPath = resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? argvPath.toLowerCase() === selfPath.toLowerCase()
    : argvPath === selfPath;
})();

if (isMain) {
  const opts = parseSweBenchCliArgs(process.argv.slice(2));
  if (opts.help) {
    printSweBenchUsage();
    process.exit(0);
  }
  const result = await runSweBenchBenchmark(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.action === 'fetch-dataset') {
    console.log(
      `[${result.benchmarkId} v${result.version}] fetched ${result.count} instances -> ${result.outputPath}`,
    );
  } else if (result.action === 'merge-shards') {
    console.log(
      `[${result.benchmarkId} v${result.version}] action=merge-shards sources=${result.sourceDirs.length} mergedInstances=${result.instancesCount} outputDir=${result.outputDir}`,
    );
    for (const arm of result.arms) {
      const m = result.metricsByArm[arm];
      const p = result.pairedByArm?.[arm];
      const resStr =
        m.evaluatedInstances > 0
          ? ` resolved=${(m.resolvedRate * 100).toFixed(2)}% (${m.resolvedInstances}/${m.evaluatedInstances})`
          : ' resolved=N/A';
      const pairedStr =
        p?.pairedResolvedTokenReduction != null && (p?.pairedResolvedCount ?? 0) > 0
          ? ` pairedTokRed=${(p.pairedResolvedTokenReduction * 100).toFixed(2)}% (n=${p.pairedResolvedCount})`
          : ' pairedTokRed=N/A';
      const cacheStr =
        m.totalCacheEligibleInputTokens > 0
          ? ` cacheHit=${(m.cacheHitRate * 100).toFixed(2)}% (${m.totalCacheReadTokens}/${m.totalCacheEligibleInputTokens}, n=${m.cacheReportedInstances ?? 0})`
          : ` cacheHit=N/A (n=${m.cacheReportedInstances ?? 0})`;
      console.log(
        `Arm ${arm}: merged=${result.mergedCountByArm?.[arm] ?? m.totalInstances} completed=${m.completedInstances}/${m.totalInstances}${resStr}${pairedStr}${cacheStr}`,
      );
      const missing = result.missingByArm?.[arm] ?? [];
      const envErrs = result.envErrorByArm?.[arm] ?? [];
      if (missing.length > 0) {
        console.log(`  missing (${missing.length}, rerun with --resume): ${missing.join(', ')}`);
      }
      if (envErrs.length > 0) {
        console.log(`  env_error (${envErrs.length}, rerun with --resume): ${envErrs.join(', ')}`);
      }
    }
    if (result.latexPath) {
      console.log(`LaTeX table written -> ${result.latexPath}`);
    }
  } else {
    console.log(
      `[${result.benchmarkId} v${result.version}] dryRun=${Boolean(result.dryRun)} evalOnly=${Boolean(result.evalOnly)} instances=${result.instancesCount} outputDir=${result.outputDir}`,
    );
    for (const arm of result.arms) {
      const m = result.metricsByArm[arm];
      const resStr =
        m.evaluatedInstances > 0
          ? ` resolved=${(m.resolvedRate * 100).toFixed(2)}% (${m.resolvedInstances}/${m.evaluatedInstances})`
          : '';
      console.log(
        `Arm ${arm}: completed=${m.completedInstances}/${m.totalInstances}${resStr} inTok=${m.totalInputTokens} outTok=${m.totalOutputTokens} cacheHit=${(m.cacheHitRate * 100).toFixed(2)}% steps=${m.totalSteps} ms=${m.totalWallClockMs} patchRate=${(m.nonEmptyPatchRate * 100).toFixed(2)}% ${arm.startsWith('dsh_') ? 'admRed=N/A epochs=N/A' : `admRed=${(m.admissionTokenReductionRate * 100).toFixed(2)}% epochs=${m.epochTransitions}`}`,
      );
    }
    if (result.latexPath) {
      console.log(`LaTeX table written -> ${result.latexPath}`);
    }
  }
}
