import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';

const offline = process.argv.includes('--offline');
const reportDir = process.env.DSH_REPORT_DIR;
const rawHome = process.env.DSH_HOME_RAW;
const aciHome = process.env.DSH_HOME_ACI;
assert(reportDir && rawHome && aciHome && rawHome !== aciHome, 'Two isolated DSH homes and a report directory are required');
const direct = !offline && Boolean(process.env.DEEPSEEK_API_KEY);
const key = offline ? '' : direct ? process.env.DEEPSEEK_API_KEY : process.env.SWEBENCH_API_KEY;
const model = direct ? 'deepseek-flash' : 'deepseek-v4.1-flash';
const route = offline ? 'local fixture' : direct ? 'official DeepSeek' : 'existing benchmark endpoint';
const MAX_REQUESTS = 17;
const DOCS = 6;
const LINES = 300;
const REPORT_LINE = 179;
const selected = Number(process.env.LONG5_CASE ?? 0);
const skipFirst = process.env.LONG5_SKIP_FIRST === '1';
assert(Number.isInteger(selected) && selected >= 0 && selected <= 5, 'Invalid case selection');
const report = { route, model, offline, maxRequestsPerArm: MAX_REQUESTS, contextWindows: [196608, 131072], fixture: 'synthetic multi-document context workloads', cases: [] };
await mkdir(reportDir, { recursive: true });
async function save() {
  const aggregates = {};
  for (const armName of ['native', 'aci']) {
    const rows = report.cases.map(c => c.arms[armName]).filter(Boolean);
    const requests = rows.flatMap(r => r.requests).filter(r => r.phase !== 'session-title');
    const sum = k => requests.length && requests.every(x => x.http === 200 && x.complete && x.usage?.[k] != null)
      ? requests.reduce((n, r) => n + r.usage[k], 0) : null;
    aggregates[armName] = { attempted: rows.length, exact: rows.filter(x => x.terminal === 'completed' && x.exactAnswer).length, validExact: rows.filter(x => x.success).length,
      requests: requests.length, input: sum('input'), output: sum('output'), cacheHit: sum('cacheHit'), cacheMiss: sum('cacheMiss') };
  }
  report.aggregates = aggregates;
  await writeFile(join(reportDir, offline ? 'long5-offline.json' : selected === 1 ? 'long5-canary.json' : 'long5-live.json'), JSON.stringify(report, null, 2) + '\n');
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
const permit = randomBytes(24).toString('hex');
const yaml = join(fixture, 'provider.yml');
const stimuli = [
  { id: 'ledger-total', ask: 'Sum units for exactly the rows whose status is active.', solve: a => a.filter(x => x.active).reduce((n,x) => n + x.units,0) },
  { id: 'policy-revision', ask: 'Return the code from the active row with the greatest revision number.', solve: a => a.filter(x=>x.active).sort((a,b)=>b.rev-a.rev)[0].code },
  { id: 'ownership-join', ask: 'Find the code on the row with category jade. Treat that code as a foreign key and return the units on the distinct row whose alias is that key.', solve: a => a.find(x=>x.alias===a.find(x=>x.cat==='jade').code).units },
  { id: 'minimum-eligible', ask: 'Among rows that are both active and category gold, return the least units.', solve: a => Math.min(...a.filter(x=>x.active&&x.cat==='gold').map(x=>x.units)) },
  { id: 'exception-audit', ask: 'Return the code of the single inactive row with units above 500.', solve: a => a.find(x=>!x.active&&x.units>500).code },
];
const hash = x => createHash('sha256').update(x).digest('hex');
function records(stimulus) {
  const codes = Array.from({length:DOCS}, (_,i) => 'R'+hash(stimulus.id+':case-token:'+i).slice(0,8));
  return [[18,31,123,214,77,44],[20,35,1,42,39,80],[25,292,418,107,52,87],[321,90,124,71,414,122],[417,220,111,389,871,535]][stimuli.indexOf(stimulus)].map(
    (units,i) => ({units, active: [true,true,false,false,false,true][i],
      rev:[34,17,52,48,12,19][i], cat:['gold','gold','tan','jade','tan','gold'][i],
      code:codes[i], alias:i===2?codes[3]:'none'}));
}
const fileName = i => 'record-' + (i+1) + '.txt';
let current, activeArm;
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
  if (users.at(-1)?.includes('You are now acting as a compaction engine')) return 'compaction';
  if (users.some(x => x.includes('Generate the session title from this JSON array'))) return 'session-title';
  return users.some(x => x.includes('Long-context fixture:')) ? 'fixture' : 'auxiliary';
}
function fixtureStream(body, data) {
  const messages = body.messages;
  const isMain = phaseOf(messages) === 'fixture';
  let delta = { content: 'Fixture title' }, finish = 'stop';
  if (phaseOf(messages)==='compaction') {
    delta={content:'## Primary Request and Intent\n- Continue six-record QA.\n## Critical Context\n'+
      messages.filter(m=>m.role==='tool').map(m=>textOf(m.content).split('\n').filter(l=>l.includes('DECISION | status=')).join('\n')).join('\n')};
  } else if (isMain) {
    const calls = messages.flatMap(m => m.tool_calls ?? []);
    const reads = calls.filter(c => c.function?.name === 'read').length;
    const refs = messages.filter(m=>m.role==='tool').map(m=>textOf(m.content).match(/artifact:\/\/[a-f0-9]{64}/)?.[0]).filter(Boolean);
    const recovered = new Set(calls.filter(c=>c.function?.name==='aci_expand').map(c=>{
      try { return JSON.parse(c.function.arguments).ref; } catch { return null; }
    }));
    const ref = refs.find(x=>!recovered.has(x));
    if (reads < DOCS || ref) {
      const name = reads < DOCS ? 'read' : 'aci_expand';
      const args = name === 'read' ? {file_path: './'+fileName(reads), limit: String(LINES), offset: '1'} : {ref,startLine:REPORT_LINE,endLine:REPORT_LINE+6};
      delta = { tool_calls:[{ index:0,id:'test-'+randomBytes(8).toString('hex'),type:'function',
        function:{name,arguments:JSON.stringify(args)} }] };
      finish = 'tool_calls';
    } else delta = {content: current.expected};
  }
  const frame = (choices, usage) => 'data: ' + JSON.stringify({ id: 'ci-fixture', object: 'chat.completion.chunk',
    created: 0, model, choices, ...(usage ? { usage } : {}) }) + '\n\n';
  const u = { prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 7 };
  return frame([{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }])
    + frame([{ index: 0, delta: {}, finish_reason: finish }]) + frame([], u) + 'data: [DONE]\n\n';
}
const server = createServer(async (req, res) => {
  const requests = activeArm?.requests;
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + permit
      || !requests || requests.length >= MAX_REQUESTS) { res.writeHead(403).end(); return; }
  const item = { http: null, complete: false, usage: null, phase: 'unknown' };
  requests.push(item);
  try {
    const chunks = []; let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 1_250_000) { res.writeHead(413).end(); return; }
      chunks.push(c);
    }
    const started = performance.now();
    res.once('finish',()=>{item.ms=Math.round(performance.now()-started);});
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.model !== model || body.stream !== true || !Array.isArray(body.messages)) { res.writeHead(400).end(); return; }
    item.phase = phaseOf(body.messages);
    item.inputBytes = size;
    const bodies = body.messages.filter(m => m.role === 'tool').map(m => textOf(m.content));
    item.fullDocCount = bodies.filter(t=>t.includes('| fingerprint=') && t.length > 20_000).length;
    item.evidenceCodes = [...new Set(bodies.flatMap(t=>[...t.matchAll(/\bcode=(R[a-f0-9]{8})\b/g)].map(m=>m[1])))];
    item.evidenceLines = bodies.flatMap(t=>t.split('\n').filter(l=>l.includes('DECISION | status=')&&l.length<256));
    item.aciRefCount = bodies.filter(t=>t.includes('[ACI-REF artifact://')).length;
    item.checkpointCount = body.messages.filter(m => /<compacted-summary>|automatically generated checkpoint condensing/i.test(textOf(m.content))).length;
    body.max_tokens = Math.min(integer(body.max_completion_tokens ?? body.max_tokens) ?? 600, 600);
    delete body.max_completion_tokens;
    body.stream_options = { include_usage: true };
    if (direct) body.thinking = { type: 'disabled' };
    if (Array.isArray(body.tools)) body.tools = body.tools.filter(t => ['read', 'aci_expand'].includes(t.function?.name));
    delete body.tool_choice;
    const upstream = offline ? new Response(fixtureStream(body, item)) : await fetch(target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(115_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
    item.http = upstream.status;
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel();
      res.writeHead(upstream.status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'Configured provider rejected request' } }));
      return;
    }
    const approved = new Set((body.tools??[]).map(t=>t.function?.name));
    const availableRefs = new Set(bodies.flatMap(t=>t.match(/artifact:\/\/[a-f0-9]{64}/g)??[]));
    const calls = new Map();
    const buffered=[];
    let count=0;
    let frame = '';
    const decoder = new TextDecoder();
    for await (const chunk of upstream.body) {
      count+=chunk.length;
      if(count>600000) throw Error('Oversized response');
      buffered.push(chunk);
      frame += decoder.decode(chunk, { stream: true });
      let eol;
      while ((eol = frame.indexOf('\n')) !== -1) {
        const line = frame.slice(0, eol).trimEnd();
        frame = frame.slice(eol + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { item.complete = true; continue; }
        try {
          const frame = JSON.parse(data);
          if (frame.usage) item.usage = usageOf(frame.usage);
          const finish = frame.choices?.[0]?.finish_reason;
          if (finish) item.finish = finish;
          for (const choice of frame.choices??[]) {
            for (const c of choice.delta?.tool_calls??[]) {
              const k=(choice.index??0)+':'+(c.index??0);
              const old=calls.get(k)??{name:'',args:''};
              const name=c.function?.name;
              if (typeof name==='string' && name!==old.name) old.name=name.startsWith(old.name)?name:old.name+name;
              const args=c.function?.arguments;
              if (typeof args==='string') old.args=args.startsWith('{')&&args.startsWith(old.args)?args:old.args+args;
              else if (args && typeof args==='object') old.args=JSON.stringify(args);
              calls.set(k,old);
            }
          }
        } catch {}
      }
      if (frame.length > 200_000) throw Error('Oversized SSE frame');
    }
    const knownNames = Array.from({length:DOCS},(_,i)=>fileName(i));
    const number = (x,d) => x==null ? d : typeof x==='string'&&/^\d+$/.test(x) ? Number(x) : x;
    const normalized = new Map();
    for(const [index,c] of calls) {
      let a;
      try { a=JSON.parse(c.args); } catch { a=null; }
      let safe = null;
      const name = c.name;
      if (approved.has(name)&&a&&typeof a==='object'&&!Array.isArray(a)) {
        if (name==='read') {
          const f=a.file_path??a.path;
          const full=typeof f==='string'&&f.length<2048?resolve(fixture,f):null;
          const base=full&&basename(full);
          const offset = number(a.offset,1);
          const limit = number(a.limit,LINES);
          if (knownNames.includes(base)&&full===join(fixture,base)
              &&Number.isInteger(offset)&&offset>=0&&offset<=LINES
              &&Number.isInteger(limit)&&limit>=1&&limit<=LINES) safe={file_path:base, offset:Math.max(1,offset), limit};
        } else if (name==='aci_expand') {
          const ref=a.ref;
          const startLine=number(a.startLine,REPORT_LINE), endLine=number(a.endLine,REPORT_LINE+6);
          if (availableRefs.has(ref)&&Number.isInteger(startLine)&&Number.isInteger(endLine)
              &&startLine>=1&&endLine>=startLine&&endLine<=LINES+6) safe={ref,startLine,endLine};
        }
      }
      if (!safe) {
        item.toolGuardRejected=true;
        item.toolGuardReason=!approved.has(name)?'unexpected tool':!a?'invalid streamed arguments':'path, reference or window outside fixture';
        item.toolGuardShape={recognizedName:['read','aci_expand'].includes(name)?name:null,
          pathField:typeof(a?.file_path??a?.path),limitField:typeof a?.limit};
        res.writeHead(422,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Requested tool or file is outside fixture'}}));
        return;
      }
      normalized.set(index,{name,arguments:JSON.stringify(safe)});
    }
    if(!item.complete) throw Error('Incomplete provider stream');
    const raw=Buffer.concat(buffered);
    const sent=new Set();
    const wire=normalized.size===0?raw:raw.toString('utf8').split('\n').map(line=>{
      if(!line.startsWith('data:')||line.trimEnd()==='data: [DONE]') return line;
      const payload=JSON.parse(line.slice(5));
      for(const choice of payload.choices??[]) {
        if(!choice.delta?.tool_calls) continue;
        choice.delta.tool_calls=choice.delta.tool_calls.flatMap(c=>{
          const k=(choice.index??0)+':'+(c.index??0);
          if(sent.has(k)) return [];
          sent.add(k);
          return [{...c,index:c.index??0,function:normalized.get(k)}];
        });
        if(!choice.delta.tool_calls.length)delete choice.delta.tool_calls;
      }
      return 'data: '+JSON.stringify(payload);
    }).join('\n');
    res.writeHead(upstream.status, { 'content-type': 'text/event-stream' }).end(wire);
  } catch {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  }
});
function run(home, prompt) {
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'XDG_CACHE_HOME']
    .filter(k => typeof process.env[k] === 'string').map(k => [k, process.env[k]]));
  Object.assign(env, { DSH_HOME: home, DSH_FIXTURE_KEY: permit, DSH_FIXTURE_MODEL: model,
    DSH_FIXTURE_WINDOW:String(current.window), DSH_FIXTURE_ENDPOINT: `http://127.0.0.1:${server.address().port}/v1` });
  return new Promise((resolve, reject) => {
    const child = spawn('dsh', ['--profile', 'headless', '--patch', yaml, '--json', '--permission-mode', 'read-only', '--approval-policy', 'never', prompt],
      { cwd: fixture, env, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 380_000);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', c => { out += c; if (out.length > 8_000_000) child.kill('SIGKILL'); });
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
  await writeFile(yaml, [
    '- id: agent-default-model', '  config:', '    provider: fixture', '    model: !!js process.env.DSH_FIXTURE_MODEL',
    '- insert:', '    - id: llm-pi-ai-fixture', "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '      config:', '        provider: fixture', '        displayName: DSH Fixture', '        apiKeyEnv: DSH_FIXTURE_KEY',
    '        api: openai-completions', '        baseURL: !!js process.env.DSH_FIXTURE_ENDPOINT',
    '        defaultContextWindow: !!js Number(process.env.DSH_FIXTURE_WINDOW)', '        defaultMaxTokens: 600',
    '        models:', '          - id: !!js process.env.DSH_FIXTURE_MODEL', '            contextWindow: !!js Number(process.env.DSH_FIXTURE_WINDOW)',
    '            maxTokens: 600', '',
  ].join('\n'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  for (const [j, stimulus] of stimuli.entries()) {
    if ((selected && selected !== j+1) || (skipFirst&&j===0)) continue;
    const rows = records(stimulus);
    assert.equal(new Set(rows.map(r=>r.code)).size,DOCS);
    const order = j % 2 ? ['aci','native'] : ['native','aci'];
    current = {id:stimulus.id, window:j===4?131072:196608, order, expected:'ANSWER:'+stimulus.solve(rows), arms:{}, files:[]};
    report.cases.push(current);
    for (const [i,row] of rows.entries()) {
      const bib = Array.from({length:LINES}, (_,k) => k+1===REPORT_LINE
        ? `DECISION | status=${row.active?'active':'inactive'} | category=${row.cat} | units=${row.units} | revision=${row.rev} | code=${row.code} | alias=${row.alias}`
        : `archive event ${k+1} reviewer verified inventory attachment for regional receipt | fingerprint=${hash(stimulus.id+':'+i+':'+k).slice(0,36)}`);
      const data = bib.join('\n')+'\n';
      const bytes = Buffer.byteLength(data);
      assert(bytes < 46*1024 && bytes > 32*1024);
      await writeFile(join(fixture,fileName(i)),data);
      current.files.push({name:fileName(i),bytes,sha256:hash(data),evidenceLine:REPORT_LINE});
    }
    for (const arm of order) {
      const r = activeArm = current.arms[arm] = {requests:[]};
      const prompt = 'Long-context fixture: This is a read-only document QA task. In order, read one file per tool-call round with limit=300 and no offset: '+
        Array.from({length:DOCS},(_,i)=>fileName(i)).join(', ')+
        '. Read all six in full before answering; do not substitute shorter reads. The one DECISION record in each file sits at line 179. '+
        'If your tool output is an archive reference rather than actual lines, use aci_expand on archived lines 179 through 185 (the archive includes wrapper lines) of that reference. '+
        'Use only DECISION records. '+stimulus.ask+' Return exactly ANSWER: immediately followed by the value, no spaces or Markdown.';
      const {code,events} = await run(arm==='native'?rawHome:aciHome,prompt);
      r.exitCode=code;
      const final=events.findLast(e=>e.type==='final');
      r.terminal=final?.reason?.kind??null;
      const tools=events.filter(e=>e.type==='tool_call');
      r.readCalls=tools.filter(e=>e.tool==='read').length;
      r.expandCalls=tools.filter(e=>e.tool==='aci_expand').length;
      const results=events.filter(e=>e.type==='tool_result');
      r.foldCount=results.filter(e=>typeof e.result==='string'&&e.result.includes('[ACI-REF artifact://')).length;
      const calls = r.requests.filter(x=>x.phase==='fixture');
      const observed=new Set(calls.flatMap(x=>x.evidenceCodes??[]));
      r.recoveredEvidenceCount=rows.filter(row=>observed.has(row.code)).length;
      r.finalRequestEvidenceCount=calls.at(-1)?.evidenceCodes?.length??0;
      r.fullReadsValid=r.readCalls>=DOCS&&r.recoveredEvidenceCount===DOCS;
      r.rawTraceEventResultLimit=8192;
      const metered = calls.filter(x=>x.http===200&&x.complete&&x.usage?.input!=null&&x.usage?.output!=null);
      r.meteredTaskResponses=metered.length;
      r.compactionRequests=r.requests.filter(x=>x.phase==='compaction').length;
      r.maxCheckpoints=Math.max(0,...calls.map(x=>x.checkpointCount??0));
      r.peakPromptTokens=metered.length?Math.max(...metered.map(x=>x.usage.input)):null;
      r.maxProviderFullDocs=Math.max(0,...calls.map(x=>x.fullDocCount??0));
      r.actualAnswer=/^ANSWER:(?:[0-9]+|R[a-f0-9]{8})$/.test(final?.text?.trim()??'')?final.text.trim():null;
      r.exactAnswer=final?.text?.trim()===current.expected;
      r.success=code===0&&r.terminal==='completed'&&r.exactAnswer&&r.fullReadsValid
        &&calls.length>0&&metered.length===calls.length&& (arm==='aci'?r.foldCount>=DOCS&&r.expandCalls>=DOCS:r.foldCount===0);
      await writeFile(join(reportDir,'case-'+(j+1)+'-'+arm+(offline?'-offline':'-live')+'.ndjson'),
        events.map(e=>JSON.stringify(e)).join('\n')+'\n');
      await save();
    }
    if (!offline && report.cases.length===1 && !Object.values(current.arms).some(a=>a.meteredTaskResponses>0)) {
      report.gate='No live metered response on either arm in first case; did not spend on remaining cases';
      break;
    }
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(fixture, { recursive: true, force: true });
  await save();
  console.log(JSON.stringify({offline,route,model,aggregates:report.aggregates,cases:report.cases.map(c=>({id:c.id,arms:Object.fromEntries(Object.entries(c.arms).map(([name,{requests,...a}])=>[name,a]))}))}));
}
if (offline && (!report.cases.length || report.cases.some(c => !c.arms.aci?.success || !(c.arms.native?.fullReadsValid || (c.window===131072 && c.arms.native?.maxProviderFullDocs>=5)) || !c.arms.native?.exactAnswer))) process.exitCode = 1;
if (!offline && (report.cases.length !== (selected ? 1 : skipFirst ? 4 : 5) || report.cases.some(c=>Object.keys(c.arms).length!==2)
  || !report.cases.some(c=>c.arms.native.meteredTaskResponses>0&&c.arms.aci.meteredTaskResponses>0))) process.exitCode=1;


if (!offline&&selected===1) {
  const a=report.cases[0]?.arms;
  const valid=a?.native?.peakPromptTokens>=40000 && a.native.maxProviderFullDocs>=4 &&
    a?.aci?.foldCount>=4 && a.aci.expandCalls>=1 && a.aci.recoveredEvidenceCount>=1 &&
    ['native','aci'].every(k=>a[k].meteredTaskResponses>0&&!a[k].requests.some(x=>x.toolGuardRejected));
  if(!valid) process.exitCode=1;
}
