import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const offline = process.argv.includes('--offline');
const reportDir = process.env.DSH_REPORT_DIR;
const rawHome = process.env.DSH_HOME_RAW;
const aciHome = process.env.DSH_HOME_ACI;
assert(reportDir && rawHome && aciHome && rawHome !== aciHome, 'Two isolated DSH homes and a report directory are required');
const direct = !offline && Boolean(process.env.DEEPSEEK_API_KEY);
const key = offline ? '' : direct ? process.env.DEEPSEEK_API_KEY : process.env.SWEBENCH_API_KEY;
const model = direct ? 'deepseek-flash' : 'deepseek-v4.1-flash';
const route = offline ? 'local fixture' : direct ? 'official DeepSeek' : 'existing benchmark endpoint';
const report = { route, model, maxRequestsPerArm: 5, fixture: 'fixed synthetic read; candidate must expand archived result', arms: {} };
await mkdir(reportDir, { recursive: true });
async function save() {
  await writeFile(join(reportDir, offline ? 'provider-offline.json' : 'provider-live.json'), JSON.stringify(report, null, 2) + '\n');
}
let target;
if (!offline) {
  try {
    if (!key) throw Error();
    const url = new URL(direct ? 'https://api.deepseek.com/v1' : process.env.SWEBENCH_ENDPOINT);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw Error();
    let path = url.pathname.replace(/\/+$/, '');
    while (/\/(?:chat\/completions|responses|completions|messages)$/i.test(path)) {
      path = path.replace(/\/(?:chat\/completions|responses|completions|messages)$/i, '').replace(/\/+$/, '');
    }
    url.pathname = (path || (url.hostname === 'api.githubcopilot.com' ? '' : '/v1')) + '/chat/completions';
    target = url;
  } catch {
    report.gate = 'Credential or matching HTTPS endpoint unavailable; no request sent';
    await save();
    console.error(report.gate);
    process.exit(1);
  }
}
const fixture = await mkdtemp(join(tmpdir(), 'aci-provider-pair-'));
const marker = randomBytes(10).toString('hex');
const expected = 'RETAINED:' + marker;
const permit = randomBytes(24).toString('hex');
const yaml = join(fixture, 'provider.yml');
const output = Array.from({ length: 500 }, (_, i) => i === 249 ? 'target=' + marker :
  `record ${i + 1}: ${'synthetic metadata '.repeat(6)}`).join('\n') + '\n';
let arm;
const integer = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const usageOf = u => ({
  input: integer(u.prompt_tokens),
  output: integer(u.completion_tokens),
  cacheHit: integer(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens),
  cacheMiss: integer(u.prompt_cache_miss_tokens),
});
const textOf = x => typeof x === 'string' ? x : JSON.stringify(x ?? '');
function phaseOf(messages) {
  const users = messages.filter(x => x.role === 'user').map(x => textOf(x.content));
  if (users.some(x => x.includes('Generate the session title from this JSON array'))) return 'session-title';
  return users.some(x => x.includes('Call read on records.txt with limit=500.')) ? 'fixture' : 'auxiliary';
}
function fixtureStream(body, data) {
  const messages = body.messages;
  const tool = messages.findLast(x => x.role === 'tool');
  const isMain = phaseOf(messages) === 'fixture';
  let delta = { content: 'Fixture title' }, finish = 'stop';
  if (isMain) {
    const ref = textOf(tool?.content).match(/artifact:\/\/[a-f0-9]{64}/)?.[0];
    if (!tool || (ref && !textOf(tool.content).includes('target=' + marker))) {
      const name = ref ? 'aci_expand' : 'read';
      const args = ref ? { ref, startLine: 245, endLine: 255 } : { file_path: 'records.txt', limit: 500 };
      delta = { tool_calls: [{ index: 0, id: 'test-' + randomBytes(8).toString('hex'), type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] };
      finish = 'tool_calls';
    } else delta = { content: expected };
  }
  const frame = (choices, usage) => 'data: ' + JSON.stringify({ id: 'ci-fixture', object: 'chat.completion.chunk',
    created: 0, model, choices, ...(usage ? { usage } : {}) }) + '\n\n';
  const u = { prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 7 };
  data.http = 200; data.complete = true; data.usage = usageOf(u);
  return frame([{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }])
    + frame([{ index: 0, delta: {}, finish_reason: finish }]) + frame([], u) + 'data: [DONE]\n\n';
}
const server = createServer(async (req, res) => {
  const requests = report.arms[arm]?.requests;
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + permit
      || !requests || requests.length >= 5) { res.writeHead(403).end(); return; }
  const item = { http: null, complete: false, usage: null, phase: 'unknown' };
  requests.push(item);
  try {
    const chunks = []; let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 500_000) { res.writeHead(413).end(); return; }
      chunks.push(c);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.model !== model || body.stream !== true || !Array.isArray(body.messages)) { res.writeHead(400).end(); return; }
    item.phase = phaseOf(body.messages);
    body.max_tokens = Math.min(integer(body.max_completion_tokens ?? body.max_tokens) ?? 600, 600);
    delete body.max_completion_tokens;
    body.stream_options = { include_usage: true };
    if (direct) body.thinking = { type: 'disabled' };
    if (Array.isArray(body.tools)) body.tools = body.tools.filter(t => ['read', 'aci_expand'].includes(t.function?.name));
    delete body.tool_choice;
    if (offline) { res.writeHead(200, { 'content-type': 'text/event-stream' }).end(fixtureStream(body, item)); return; }
    const upstream = await fetch(target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(65_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
    item.http = upstream.status;
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel();
      res.writeHead(upstream.status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'Configured provider rejected request' } }));
      return;
    }
    res.writeHead(upstream.status, { 'content-type': 'text/event-stream' });
    let frame = '';
    const decoder = new TextDecoder();
    for await (const chunk of upstream.body) {
      frame += decoder.decode(chunk, { stream: true });
      let eol;
      while ((eol = frame.indexOf('\n')) !== -1) {
        const line = frame.slice(0, eol).trimEnd();
        frame = frame.slice(eol + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { item.complete = true; continue; }
        try { const u = JSON.parse(data).usage; if (u) item.usage = usageOf(u); } catch {}
      }
      if (frame.length > 200_000) throw Error('Oversized SSE frame');
      res.write(chunk);
    }
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  }
});
function run(home, prompt) {
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'XDG_CACHE_HOME']
    .filter(k => typeof process.env[k] === 'string').map(k => [k, process.env[k]]));
  Object.assign(env, { DSH_HOME: home, DSH_FIXTURE_KEY: permit, DSH_FIXTURE_MODEL: model,
    DSH_FIXTURE_ENDPOINT: `http://127.0.0.1:${server.address().port}/v1` });
  return new Promise((resolve, reject) => {
    const child = spawn('dsh', ['--profile', 'headless', '--patch', yaml, '--json', '--approval-policy', 'never', prompt],
      { cwd: fixture, env, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 150_000);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', c => { out += c; if (out.length > 600_000) child.kill('SIGKILL'); });
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('close', code => {
      clearTimeout(timer);
      let events = [];
      try { events = out.trim().split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch {}
      resolve({ code, events });
    });
  });
}
try {
  await writeFile(join(fixture, 'records.txt'), output);
  await writeFile(yaml, [
    '- id: agent-default-model', '  config:', '    provider: fixture', '    model: !!js process.env.DSH_FIXTURE_MODEL',
    '- insert:', '    - id: llm-pi-ai-fixture', "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '      config:', '        provider: fixture', '        displayName: DSH Fixture', '        apiKeyEnv: DSH_FIXTURE_KEY',
    '        api: openai-completions', '        baseURL: !!js process.env.DSH_FIXTURE_ENDPOINT',
    '        defaultContextWindow: 1000000', '        defaultMaxTokens: 600',
    '        models:', '          - id: !!js process.env.DSH_FIXTURE_MODEL', '            contextWindow: 1000000',
    '            maxTokens: 600', '',
  ].join('\n'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  for (arm of ['native', 'aci']) {
    const r = report.arms[arm] = { requests: [] };
    const suffix = arm === 'aci' ? ' If the result is an ACI reference, recover lines 245 through 255 via aci_expand, not another read.' : '';
    const prompt = 'Call read on records.txt with limit=500. Find target= on line 250.' + suffix +
      ' Reply exactly RETAINED: immediately followed by that value, no spaces or markdown.';
    const { code, events } = await run(arm === 'native' ? rawHome : aciHome, prompt);
    r.exitCode = code;
    const final = events.findLast(e => e.type === 'final');
    r.headlessCompleted = final?.reason?.kind === 'completed';
    r.readCalls = events.filter(e => e.type === 'tool_call' && e.tool === 'read').length;
    r.expandCalls = events.filter(e => e.type === 'tool_call' && e.tool === 'aci_expand').length;
    r.foldObserved = events.some(e => e.type === 'tool_result' && typeof e.result === 'string' && e.result.includes('[ACI-REF artifact://'));
    const expandIds = new Set(events.filter(e => e.type === 'tool_call' && e.tool === 'aci_expand').map(e => e.callId));
    r.expandRecoveredMarker = events.some(e => e.type === 'tool_result' && expandIds.has(e.callId)
      && typeof e.result === 'string' && e.result.includes('target=' + marker));
    r.exactAnswer = final?.text?.trim() === expected;
    r.meteredFixtureResponses = r.requests.filter(x => x.phase === 'fixture' && x.http === 200 && x.complete &&
      x.usage && x.usage.input !== null && x.usage.output !== null).length;
    r.cacheReported = r.requests.some(x => x.phase === 'fixture' && x.usage && x.usage.cacheHit !== null);
    r.success = code === 0 && r.headlessCompleted && r.readCalls > 0 && r.exactAnswer && r.meteredFixtureResponses > 0
      && (arm === 'aci' ? r.foldObserved && r.expandRecoveredMarker : !r.foldObserved && r.expandCalls === 0);
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(fixture, { recursive: true, force: true });
  await save();
  console.log(JSON.stringify(report));
}
if (!['native', 'aci'].every(x => report.arms[x]?.success)) process.exitCode = 1;
