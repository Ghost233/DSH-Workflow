import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { openPairedPromptHost,writePairedPromptGrant } from './station-dot-paired-prompt.mjs'
import { startSessionObservation } from './session-observation-mcp.mjs'

const bearer='a'.repeat(43), a='session-alpha', b='session-beta'
async function freePort(){
  const s=createServer();await new Promise((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r)})
  const port=s.address().port;await new Promise(r=>s.close(r));return port
}
test('authenticated paired MCP only admits an exact one-time owner-approved draft to the ordinary session',async()=>{
  const dir=await mkdtemp(join(await realpath(tmpdir()),'paired-prompt-test-')), directory=join(dir,'receipts')
  const calls=[], archived=[]
  const registry={archivedSessionIds:archived,list:()=>[{sessionIds:[a,b]}]}
  let origin='user', host, api, now=100000
  const controller={state:async()=>({}),list:async()=>({items:[{sessionId:a,origin},{sessionId:b,origin:'user'}]}),
    async prompt(x){calls.push(x); return {accepted:true}}}
  const start=async()=>{
    host=await openPairedPromptHost({directory,bearer,controller,registry,now:()=>now})
    const port=await freePort()
    api=await startSessionObservation({config:{bearer,port,sessions:[],globalActiveList:true},sessionController:controller,
      approvedPromptDelivery:host.deliver,pairedPromptTarget:true})
    return async (method,params={},token=bearer,version='2026-07-28')=>{
      const res=await fetch('http://127.0.0.1:'+port+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,
        'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':version,'mcp-method':method,...(params.name?{'mcp-name':params.name}:{})},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
      return {code:res.status,body:await res.json()}
    }
  }
  let rpc
  const draft='仅用于独立测试会话。\n下一行。', requestId=randomUUID()
  const send=(overrides={},token)=>rpc('tools/call',{name:'send_approved_draft',
    arguments:{session_id:a,request_id:requestId,draft,...overrides}},token)
  try{
    rpc=await start()
    const list=(await rpc('tools/list')).body.result.tools
    const writer=list.find(x=>x.name==='send_approved_draft')
    assert.deepEqual(writer.inputSchema.required,['session_id','request_id','draft'])
    assert.equal(writer.annotations.readOnlyHint,false)
    const legacy=(await rpc('tools/list',{},bearer,'2025-11-25')).body.result.tools
    assert.equal(legacy.some(x=>x.name==='send_approved_draft'),false)
    assert.equal((await send({},'b'.repeat(43))).code,401)
    assert.ok((await send()).body.error)
    assert.equal(calls.length,0)
    await writePairedPromptGrant(directory,{sessionId:a,requestId,draft},()=>now)
    await assert.rejects(writePairedPromptGrant(directory,{sessionId:a,requestId,draft},()=>now),{code:'EEXIST'})
    assert.ok((await send({draft:'被换掉的草稿'})).body.error)
    assert.ok((await send({session_id:b})).body.error)
    origin='subagent';assert.ok((await send()).body.error);origin='user'
    archived.push(a);assert.ok((await send()).body.error);archived.pop()
    now+=600_000;assert.ok((await send()).body.error);now-=600_000
    assert.equal(calls.length,0)
    assert.equal((await send()).body.result.structuredContent.state,'inbox_accepted')
    assert.deepEqual(calls,[{requestId,sessionId:a,mode:'steer',content:[{type:'text',text:draft}]}])
    await api.close();host.close();rpc=await start()
    assert.equal((await send()).body.result.structuredContent.state,'inbox_accepted')
    assert.equal(calls.length,1)
  }finally{await api?.close();host?.close();await rm(dir,{recursive:true,force:true})}
})

test('explicit single-session test pairing exposes direct send without changing draft consent',async()=>{
  const dir=await mkdtemp(join(await realpath(tmpdir()),'station-direct-test-'))
  const directory=join(dir,'receipts'), archived=[], calls=[]
  let host, api, origin='user', registered=true, ambiguous=false
  const registry={archivedSessionIds:archived,list:()=>[{sessionIds:registered?[a,b]:[b]}]}
  const controller={state:async()=>({}),list:async()=>({items:[{sessionId:a,origin},{sessionId:b,origin:'user'}]}),
    async prompt(x){calls.push(x);if(ambiguous)throw Error('response_lost');return {accepted:true}}}
  const close=async()=>{await api?.close();host?.close();api=host=undefined}
  const start=async(directTestSessionId)=>{
    host=await openPairedPromptHost({directory,bearer,controller,registry,directTestSessionId})
    const port=await freePort()
    api=await startSessionObservation({config:{bearer,port,sessions:[],globalActiveList:true},sessionController:controller,
      approvedPromptDelivery:host.deliver,directTestPromptDelivery:host.deliverDirectTest,pairedPromptTarget:true})
    return async(method,params={},token=bearer,version='2026-07-28')=>{
      const res=await fetch('http://127.0.0.1:'+port+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,
        'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':version,
        'mcp-method':method,...(params.name?{'mcp-name':params.name}:{})},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
      return {code:res.status,body:await res.json()}
    }
  }
  const tool='send_scoped_test_prompt', draft='只用于隔离测试。\n原文不改。', requestId=randomUUID()
  const unknownId=randomUUID()
  const params=(overrides={},name=tool)=>({name,arguments:{session_id:a,request_id:requestId,draft,...overrides}})
  let rpc
  const send=(overrides,token,version)=>rpc('tools/call',params(overrides),token,version)
  const state=result=>result.body.result?.structuredContent?.state
  try{
    rpc=await start()
    assert.equal((await rpc('tools/list')).body.result.tools.some(t=>t.name===tool),false)
    assert.ok((await send()).body.error)
    await close()
    rpc=await start(a)
    const t=(await rpc('tools/list')).body.result.tools.find(t=>t.name===tool)
    assert.equal(t.annotations.readOnlyHint,false)
    assert.equal((await rpc('tools/list',{},bearer,'2025-11-25')).body.result.tools.some(t=>t.name===tool),false)
    assert.equal((await send({},'b'.repeat(43))).code,401)
    assert.ok((await send({session_id:b})).body.error)
    assert.ok((await send({session_id:'*'})).body.error)
    assert.ok((await send({confirmed:true})).body.error)
    assert.ok((await rpc('tools/call',params({},'send_approved_draft'))).body.error)
    origin='subagent';assert.ok((await send()).body.error);origin='user'
    archived.push(a);assert.ok((await send()).body.error);archived.pop()
    registered=false;assert.ok((await send()).body.error);registered=true
    assert.equal(calls.length,0)
    assert.equal(state(await send()),'inbox_accepted')
    assert.equal(state(await send()),'inbox_accepted')
    assert.ok((await send({draft:'换正文'})).body.error)
    assert.deepEqual(calls,[{requestId,sessionId:a,mode:'steer',content:[{type:'text',text:draft}]}])
    ambiguous=true
    assert.equal(state(await send({request_id:unknownId})),'delivery_unconfirmed')
    await close()
    rpc=await start(a)
    assert.equal(state(await send()),'inbox_accepted')
    assert.equal(state(await send({request_id:unknownId})),'delivery_unconfirmed')
    assert.equal(calls.length,2)
    await close()
    rpc=await start()
    assert.ok((await send()).body.error)
    assert.equal(calls.length,2)
  }finally{await close();await rm(dir,{recursive:true,force:true})}
})
