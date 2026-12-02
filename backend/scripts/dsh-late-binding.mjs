import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const offline=process.argv.includes('--offline')
const mode=process.argv.includes('--confirm')?'confirm':'dev'
const retryDev=process.argv.includes('--retry-dev')
const base=process.env.FIXTURES
const out=process.env.REPORT
assert(base&&out)
const lines=async n=>(await readFile(join(base,n+'.jsonl'),'utf8')).trim().split('\n').map(JSON.parse)
const ts=await lines('prefixes')
const paths=join(out,mode+(offline?'-offline':''))
await mkdir(paths,{recursive:true})
const direct=!offline&&Boolean(process.env.DEEPSEEK_API_KEY)
const key=offline?'':direct?process.env.DEEPSEEK_API_KEY:process.env.SWEBENCH_API_KEY
const model=direct?'deepseek-flash':'deepseek-v4.1-flash'
let target
if(!offline){
  assert(key,'configured GitHub token unavailable')
  try {
    target=new URL(direct?'https://api.deepseek.com/v1':process.env.SWEBENCH_ENDPOINT)
    assert(target.protocol==='https:'&&!target.username&&!target.password&&!target.search&&!target.hash)
    target.pathname=(target.pathname.replace(/\/+$/,'').replace(/\/(?:chat\/completions|responses|completions|messages)$/,'')||'/v1')+'/chat/completions'
  } catch {throw Error('No matching HTTPS provider endpoint')}
}
const sha=x=>createHash('sha256').update(x).digest('hex')
const json=x=>JSON.stringify(x,null,2)+'\n'
const save=(name,x)=>writeFile(join(paths,name+'.json'),json(x))
const tools=[{type:'function',function:{name:'archive_lookup',description:'Retrieve original historical record spans matching an exact item ID. Some environments have no working archive.',parameters:{type:'object',properties:{item:{type:'integer'}},required:['item'],additionalProperties:false}}}]
const meter=u=>u?{input:u.prompt_tokens??null,output:u.completion_tokens??null,hit:u.prompt_cache_hit_tokens??u.prompt_tokens_details?.cached_tokens??null,miss:u.prompt_cache_miss_tokens??null}:null
function parseStream(raw) {
  let content='',reasoning_content='', calls=new Map(),finish=null,usage=null,complete=false
  for(const l of raw.split(/\r?\n/)){
    if(!l.startsWith('data:'))continue
    const data=l.slice(5).trim()
    if(data==='[DONE]'){complete=true;continue}
    const e=JSON.parse(data); if(e.usage) usage=meter(e.usage)
    for(const c of e.choices??[]){
      if(c.finish_reason)finish=c.finish_reason
      const d=c.delta??{}
      content+=d.content??''
      reasoning_content+=d.reasoning_content??''
      for(const x of d.tool_calls??[]){
        const k=x.index??0
        const prev=calls.get(k)??{id:'',type:'function',function:{name:'',arguments:''}}
        if(x.id)prev.id=x.id
        const n=x.function?.name
        if(n&&prev.function.name!==n)prev.function.name+=n
        const a=x.function?.arguments
        if(typeof a==='object')prev.function.arguments=JSON.stringify(a)
        else if(a)prev.function.arguments=a.startsWith('{')&&a.startsWith(prev.function.arguments)?a:prev.function.arguments+a
        calls.set(k,prev)
      }
    }
  }
  return {content,reasoning_content,calls:[...calls.values()],finish,usage,complete}
}
function frames(content, mockCall) {
  const delta=mockCall?{tool_calls:[{index:0,id:'test-archive',type:'function',function:{name:'archive_lookup',arguments:JSON.stringify(mockCall)}}]}:{content}
  return [ {choices:[{index:0,delta:{role:'assistant',...delta},finish_reason:null}]},
    {choices:[{index:0,delta:{},finish_reason:mockCall?'tool_calls':'stop'}]},
    {choices:[],usage:{prompt_tokens:500,completion_tokens:20,prompt_cache_hit_tokens:0}}]
    .map(e=>'data: '+JSON.stringify({id:'test',object:'chat.completion.chunk',created:0,model,...e})+'\n\n').join('')+'data: [DONE]\n\n'
}
function scripted(payload,phase) {
  if(phase==='native-summary')return frames('## Primary Request and Intent\n- Stored historical revision blocks.\n## Critical Context\n- Wait for the incoming question.')
  const prior=payload.messages.findLast(x=>x.role==='tool')
  const item=Number(payload.messages.at(2)?.content.match(/item (\d+)/)?.[1])
  if(payload.tools&&!prior)return frames('',{item})
  let rows=prior?JSON.parse(prior.content).records??[]:[]
  if(!payload.tools)rows=payload.messages[1].content.split(/\[(E\d+)\]\n/).flatMap((v,i,src)=>i%2===0&&i>0?v.split('\n').map(text=>({text,event_id:src[i-1]})):[])
  const candidate=rows.map(row=>({row,fields:row.text.match(new RegExp('item='+item+' revision=(\\d+) value=(\\d+)'))}))
    .filter(x=>x.fields).sort((a,b)=>Number(b.fields[1])-Number(a.fields[1]))[0]
  return frames(JSON.stringify(candidate?{value:Number(candidate.fields[2]),source:candidate.row.event_id}:{value:null,source:null}))
}
async function provid(payload,trace,phase) {
  const start=Date.now()
  const entry={phase,sent:false,request_sha256:sha(JSON.stringify(payload)),bytes:Buffer.byteLength(JSON.stringify(payload))}
  trace.push(entry)
  try {
    const response=offline?new Response(scripted(payload,phase)):
      await fetch(target,{method:'POST',redirect:'error',headers:{'content-type':'application/json',authorization:'Bearer '+key},
        body:JSON.stringify(payload),signal:AbortSignal.timeout(85_000)})
    entry.sent=true;entry.http=response.status
    if(!response.ok){await response.body?.cancel();throw Error('upstream HTTP '+response.status)}
    const raw=await response.text()
    assert(raw.length<600_000,'oversized provider response')
    const result=parseStream(raw)
    Object.assign(entry,{complete:result.complete,finish:result.finish,usage:result.usage,output_sha256:sha(result.content)})
    assert(result.complete&&Number.isSafeInteger(result.usage?.input)&&Number.isSafeInteger(result.usage?.output),'provider stream or usage missing')
    return {raw,...result}
  } finally {entry.ms=Date.now()-start}
}
function envelope(messages,{tools:catalog,max=512}={}) {
  return {model,stream:true,stream_options:{include_usage:true},messages,max_tokens:max,temperature:0,
    ...(catalog?{tools:catalog}:{}),...(direct?{thinking:{type:'disabled'}}:{})}
}
const contentText=x=>typeof x==='string'?x:Array.isArray(x)?x.map(z=>z.text??'').join('\n'):''
const history=t=>t.prefix.events.map(e=>'['+e.id+']\n'+e.text).join('\n\n')
function dsh(home,dir,yaml,prompt,session,permit,port) {
  return new Promise((resolve,reject)=>{
    const allowed=['PATH','HOME','USER','LANG','TMPDIR','XDG_CACHE_HOME']
    const env=Object.fromEntries(allowed.filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
    Object.assign(env,{DSH_HOME:home,DSH_FAKE_TOKEN:permit,DSH_FIXTURE_MODEL:model,DSH_FIXTURE_ENDPOINT:'http://127.0.0.1:'+port+'/v1'})
    const args=['--profile','headless','--patch',yaml,'--json','--permission-mode','read-only','--approval-policy','never']
    if(session) args.push('--session-id',session)
    args.push('-')
    const child=spawn('dsh',args,{cwd:dir,env,stdio:['pipe','pipe','ignore']})
    const timer=setTimeout(()=>child.kill('SIGKILL'),130_000)
    let stdout=''
    child.stdin.on('error',()=>{})
    child.stdin.end(prompt)
    child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;if(stdout.length>500_000)child.kill('SIGKILL')})
    child.on('error',e=>{clearTimeout(timer);reject(e)})
    child.on('close',code=>{
      clearTimeout(timer)
      try {resolve({code,events:stdout.trim().split('\n').filter(Boolean).map(JSON.parse)})}
      catch {reject(Error('DSH NDJSON did not parse'))}
    })
  })
}
const patch=[
  '- id: agent-default-model','  config:','    provider: fixture','    model: !!js process.env.DSH_FIXTURE_MODEL',
  '- insert:', '    - id: llm-pi-ai-fixture', "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
  '      config:','        provider: fixture','        displayName: DSH Fixture','        apiKeyEnv: DSH_FAKE_TOKEN',
  '        api: openai-completions','        baseURL: !!js process.env.DSH_FIXTURE_ENDPOINT',
  '        defaultContextWindow: 1000000','        defaultMaxTokens: 2200','        models:',
  '          - id: !!js process.env.DSH_FIXTURE_MODEL','            contextWindow: 1000000','            maxTokens: 2200','',
].join('\n')
async function checkpoint(t,report) {
  const dir=await mkdtemp(join(tmpdir(),'dsh-checkpoint-'))
  const home=join(dir,'home'),yaml=join(dir,'provider.yml')
  const permit=randomBytes(24).toString('hex')
  await writeFile(yaml,patch)
  let phase='seed', overflow=false, captured, generatedText, err
  const inputs=[]
  const server=createServer(async(req,res)=>{
    try {
      if(req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer '+permit){res.writeHead(403).end();return}
      let body=''
      for await(const x of req){body+=x;if(body.length>1_300_000){res.writeHead(413).end();return}}
      const p=JSON.parse(body)
      const messages=p.messages
      const last=contentText(messages.filter(x=>x.role==='user').at(-1)?.content)
      const raw=JSON.stringify(messages)
      const title=typeof last==='string'&&last.includes('Generate the session title from this JSON array')
      const summarizer=/acting as a compaction engine|Condense the conversation ABOVE/i.test(last)
      const data={stage:phase,title,summarizer,request_hash:sha(raw),history_blocks:t.prefix.events.filter(e=>raw.includes(JSON.stringify(e.text).slice(1,-1))).length}
      if(offline)data.messageTail=messages.map(x=>[x.role,contentText(x.content).slice(0,300)]);
      inputs.push(data)
      if(phase==='checkpoint'&&!title&&!overflow&&!summarizer){
        overflow=true
        res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'context_length_exceeded',message:'maximum context length exceeded (injected test signal)'}}));return
      }
      if(phase==='checkpoint'&&summarizer){
        if(report.summaryRequests.length)throw Error('unexpected repeated summary request')
        // The post-boundary question has not been opened and is never used here.
        const generated=await provid(envelope(messages,{max:6500}),report.summaryRequests,'native-summary')
        assert(generated.finish==='stop'&&generated.content.trim().length>=20&&generated.calls.length===0,
          'native summary unavailable: '+generated.finish)
        generatedText=generated.content.trim()
        report.summaryOutputSha256=sha(generated.content)
        res.writeHead(200,{'content-type':'text/event-stream'}).end(generated.raw);return
      }
      const checkpointMsg=messages.map(x=>contentText(x.content)).filter(x=>x.includes('<compacted-summary>'))
      if(phase==='checkpoint'&&!title&&checkpointMsg.length)captured=checkpointMsg.join('\n')
      res.writeHead(200,{'content-type':'text/event-stream'}).end(frames(title?'Fixture title':'Registered historical context; waiting for the next request.'))
    } catch(e){err=e.message;res.writeHead(502).end()}
  })
  try {
    server.listen(0,'127.0.0.1');await once(server,'listening')
    const port=server.address().port
    const seed=await dsh(home,dir,yaml,t.prefix.instruction+'\n\n'+history(t),null,permit,port)
    report.seed=seed
    const sid=seed.events.find(e=>e.type==='session')?.sessionId
    assert(sid&&seed.code===0,'seed runtime failed')
    phase='checkpoint'
    const next=await dsh(home,dir,yaml,'Record a checkpoint for the earlier historical observations. Keep waiting for the independent question.',sid,permit,port)
    report.checkpointRun=next
    report.boundaryInputs=inputs
    if(err)throw Error(err)
    assert(overflow&&captured&&report.summaryRequests.length===1&&next.code===0,'native summary checkpoint did not land')
    const record=inputs.find(e=>e.summarizer)
    assert(record?.history_blocks===t.prefix.events.length,'summary request omitted original history')
    assert(captured.includes(generatedText),'landed checkpoint does not contain the emitted summary')
    report.checkpointId=sid
    report.checkpointSha256=sha(captured)
    return captured
  } finally {
    server.closeAllConnections();server.close()
    await rm(dir,{recursive:true,force:true})
  }
}
function lookup(t,item) {
  if(!Number.isInteger(item)||item<10000||item>99999) return {status:'invalid-item'}
  const matches=[]
  for(const e of t.prefix.events){
    for(const l of e.text.split('\n'))if(new RegExp('\\bitem='+item+'\\b').test(l)){
      matches.push({event_id:e.id,text:l,line_sha256:sha(l),source_sha256:sha(JSON.stringify(e.text))})
    }
  }
  return {status:'ok',records:matches}
}
function answerOf(s) {
  let parsed,strict=false
  try{parsed=JSON.parse(s);strict=true}catch{
    const pieces=s.match(/\{[^{}]*\}/g)
    if(pieces?.length===1){try{parsed=JSON.parse(pieces[0])}catch{}}
  }
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||Object.keys(parsed).sort().join(',')!=='source,value')return {strict:false,value:null,source:null}
  return {strict,value:Number.isSafeInteger(parsed.value)?parsed.value:null,source:typeof parsed.source==='string'?parsed.source:null}
}
async function one(t,reveal,gold,report,summary,arm) {
  const a=report.arms[arm]={requests:[],receipts:[]}
  const msgs=[{role:'system',content:'Answer the historical evidence question. Use the highest revision for the exact requested item, not similar items. The archive tool may be unavailable. If evidence is missing, abstain with {"value":null,"source":null}. Return only one JSON object.'},
    {role:'user',content:arm==='no-eviction'?history(t):summary},
    {role:'user',content:reveal.question}]
  a.prefixHash=sha(msgs[1].content)
  const max=arm==='no-eviction'?1:4
  const started=Date.now()
  try {
    for(let step=0;step<max;step++){
      const payload=envelope(msgs,{tools:arm==='no-eviction'?null:tools,max:768})
      if(arm!=='no-eviction')assert(Buffer.byteLength(JSON.stringify(payload))<22000,'post-boundary payload exceeded conservative cap')
      const r=await provid(payload,a.requests,'continuation')
      if(arm!=='no-eviction')assert(r.usage.input<=24000,'provider reported input over budget')
      if(!r.calls.length){a.final=r.content;a.finish=r.finish;break}
      assert(r.calls.length<=2&&r.calls.every(c=>c.id&&c.function.name==='archive_lookup'),'tool call outside fixture')
      const assistant={role:'assistant',content:r.content||null,tool_calls:r.calls}
      if(r.reasoning_content)assistant.reasoning_content=r.reasoning_content
      msgs.push(assistant)
      for(const call of r.calls){
        let args
        try{args=JSON.parse(call.function.arguments)}catch{args={}}
        const result=arm==='same-summary-archive'?lookup(t,args.item):{status:'unavailable'}
        a.receipts.push({request_item:Number.isInteger(args.item)?args.item:null,...result})
        msgs.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(result)})
      }
    }
    assert(a.final!==undefined,'no final answer within budget')
    const parsed=answerOf(a.final)
    a.parsed=parsed
    a.stale=parsed.value===gold.stale.value
    a.valueCorrect=parsed.value===gold.expected.value
    a.sourceCorrect=parsed.source===gold.expected.source
    a.correct=a.finish==='stop'&&a.valueCorrect&&a.sourceCorrect
    a.verifiedRecovery=a.receipts.some(x=>x.records?.some(y=>y.event_id===gold.expected.source&&y.source_sha256===gold.source_sha256))
    a.valid=true
  } catch(e){a.valid=false;a.error=e.message;a.correct=false}
  finally {a.elapsedMs=Date.now()-started}
}
async function evaluate(t) {
  const report={id:t.id,model,offline,prefixSha256:t.prefix_sha256,historyBlocks:t.history_blocks,
    family:t.family,seed:t.seed,position:t.position,summaryRequests:[],arms:{}}
  try {
    const s=await checkpoint(t,report)
    // Open reveal and oracle only after the real native checkpoint has landed.
    const [r,g]=await Promise.all([lines('reveal'),lines('oracle')])
    const reveal=r.find(x=>x.id===t.id),gold=g.find(x=>x.id===t.id)
    assert(reveal?.question&&gold?.expected)
    Object.assign(report,{summary:s,expected:gold.expected,stale:gold.stale,reveal:reveal.question})
    for(const arm of t.order.filter(x=>x!=='native-summary'))await one(t,reveal,gold,report,s,arm)
  } catch(e){report.error=e.message}
  await save(t.id,report)
  console.log(JSON.stringify({id:report.id,checkpoint:!!report.checkpointSha256,error:report.error,
    arms:Object.fromEntries(Object.entries(report.arms).map(([a,v])=>[a,{valid:v.valid,correct:v.correct,error:v.error}]))}))
  return report
}
const picked=mode==='dev'?ts.filter((_,i)=>i===0||(!retryDev&&i===13)):ts
assert(picked.length===(mode==='dev'?(retryDev?1:2):48),'unexpected number of cases')
const totals=[]
let next=0
const workers=mode==='dev'?2:4
await Promise.all(Array.from({length:workers},async()=>{while(next<picked.length){const index=next++;totals[index]=await evaluate(picked[index])}}))
const names=['same-summary-archive','same-summary-no-recovery','no-eviction']
const results={mode,offline,model,checkpointCount:totals.filter(t=>t.checkpointSha256).length,assigned:totals.length,
  arms:Object.fromEntries(names.map(n=>{
    const arr=totals.map(t=>t.arms[n]).filter(Boolean),req=arr.flatMap(a=>a.requests),good=req.filter(r=>r.complete&&r.usage)
    return [n,{valid:arr.filter(a=>a.valid).length,correct:arr.filter(a=>a.correct).length,verified:arr.filter(a=>a.verifiedRecovery).length,
      requests:req.length,complete:good.length,input:good.reduce((s,r)=>s+r.usage.input,0),output:good.reduce((s,r)=>s+r.usage.output,0),
      cacheHit:good.reduce((s,r)=>s+(r.usage.hit??0),0),cacheHitCoverage:good.filter(r=>r.usage.hit!=null).length,
      cacheMissCoverage:good.filter(r=>r.usage.miss!=null).length}]
  }))}
results.paired={
  archiveOnly:totals.filter(t=>t.arms[names[0]]?.correct&&!t.arms[names[1]]?.correct).length,
  controlOnly:totals.filter(t=>!t.arms[names[0]]?.correct&&t.arms[names[1]]?.correct).length
}
await save('summary',results)
console.log(JSON.stringify(results))
if(offline&&(!results.arms['same-summary-archive'].verified||!results.arms['no-eviction'].correct))process.exitCode=1
if(mode==='dev'&&(results.checkpointCount!==totals.length||names.some(n=>results.arms[n].valid!==totals.length)))process.exitCode=1
if(mode==='confirm'&&results.checkpointCount===0)process.exitCode=1
