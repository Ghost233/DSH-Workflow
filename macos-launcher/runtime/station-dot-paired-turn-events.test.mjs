import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startPairedTurnEvents,pairedSessionAlias,TURN_ENDED} from './station-dot-paired-turn-events.mjs'

test('paired Station sends one end event and reads only the matching turn',async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'station-turn-events-')))
  t.after(()=>rm(directory,{force:true,recursive:true}))
  const bearer='test-only-pairing-bearer'
  const callback='https://receiver.example.com/mcp'
  const stamp=Date.now()
  const terminal={type:'turn/end',seq:52,time:stamp,data:{turn:3,reason:{kind:'completed'}}}
  let fire,resolvePush
  const push=new Promise(r=>{resolvePush=r})
  const payloads=[]
  const ctx={
    on(name,fn){assert.equal(name,'session/event');fire=fn;return()=>{fire=undefined}},
    workspaceRegistry:{archivedSessionIds:['archived'],list:()=>[{sessionIds:['owner-turn','child','archived']}]},
    sessionController:{
      events({address,throughSeq,maxMessages}){
        assert.deepEqual(address,{kind:'session',sessionId:'owner-turn'})
        assert.equal(throughSeq,52);assert.equal(maxMessages,4)
        return {cursor:52,records:[
          {event:{type:'user/message',seq:10,data:{turn:3,message:{content:[{type:'text',text:'private prompt'}]}}}},
          {event:{type:'assistant/message',seq:11,data:{turn:3,message:{content:[
            {type:'text',text:'Implemented the requested change.'},{type:'thinking',text:'private thinking'}]}}}},
          ...Array.from({length:40},(_,i)=>({type:'event',event:{type:'tool/result',seq:12+i,data:{turn:3}}})),
          {type:'event',event:terminal},
        ]}
      },
      state(){return {running:false,queue:[],pendingInput:[]}},
    },
  }
  const src=await startPairedTurnEvents({ctx,directory,bearer,callback,transport:async ({body})=>{
    const data=JSON.parse(body)
    if(data.type==='verification')return {status:200,json:{challenge:data.challenge}}
    payloads.push(data);resolvePush(data)
    return {status:204}
  }})
  t.after(()=>src.close())
  const request=(method,params={})=>({jsonrpc:'2.0',id:1,method,params})
  const list=await src.rpc(request('events/list'))
  assert.equal(list.result.events[0].name,TURN_ENDED)
  const sub=await src.rpc(request('events/subscribe',{name:TURN_ENDED,arguments:{},
    delivery:{mode:'webhook',url:callback,secret:'whsec_'+Buffer.alloc(32,3).toString('base64')}}))
  assert.ok(sub.result.id)
  fire({id:'child',header:{origin:'subagent'}},terminal)
  fire({id:'archived',header:{}},terminal)
  fire({id:'owner-turn',header:{}},{...terminal,data:{turn:3,reason:{kind:'forked'}}})
  fire({id:'owner-turn',header:{}},terminal)
  fire({id:'owner-turn',header:{}},terminal)
  let deadline
  const event=await Promise.race([push,new Promise((_,reject)=>{
    deadline=setTimeout(()=>reject(Error('no turn notification')),3000)
  })]).finally(()=>clearTimeout(deadline))
  assert.equal(event.name,TURN_ENDED)
  assert.deepEqual(event.data,{session:pairedSessionAlias(bearer)('owner-turn'),turn_ref:event.eventId,outcome:'success'})
  assert.equal(payloads.length,1)
  await assert.rejects(src.readTurnResult('evt_'+'0'.repeat(64),new AbortController().signal),/unavailable/)
  const result=await src.readTurnResult(event.eventId,new AbortController().signal)
  assert.equal(result.turn,3)
  assert.equal(result.final_text,'Implemented the requested change.')
  assert.deepEqual([result.running,result.queued,result.pending],[false,false,[]])
  ctx.workspaceRegistry.archivedSessionIds.push('owner-turn')
  await assert.rejects(src.readTurnResult(event.eventId,new AbortController().signal),/unavailable/)
})
