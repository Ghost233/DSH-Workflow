import {createHash,createHmac} from 'node:crypto'
import {lstat,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {createStationMcpEvents,projectStationTurnOutcome} from './station-dot-mcp-events.mjs'
import {openStationSubscriptionStore} from './station-dot-subscription-store.mjs'

export const TURN_ENDED='dsh.turn.ended'
export const turnRefPattern=/^evt_[0-9a-f]{64}$/
const sessionIdPattern=/^[A-Za-z0-9_-]{1,128}$/
const retentionMs=20*60*1000, maxRows=128, maxTailEvents=240
const retryable=new Set([408,409,429,500,502,503,504])
const definition={name:TURN_ENDED,description:'A registered, non-archived DSH session turn ended.',
  delivery:['webhook'],inputSchema:{type:'object',properties:{},additionalProperties:false},
  payloadSchema:{type:'object',properties:{session:{type:'string'},turn_ref:{type:'string',pattern:turnRefPattern.source},
    outcome:{type:'string',enum:['success','partial','failure','abort','unknown']}},
    required:['session','turn_ref','outcome'],additionalProperties:false}}
const digest=(key,...data)=>createHmac('sha256',key).update(JSON.stringify(data)).digest('hex')
export const pairedSessionAlias=(bearer)=>{
  const key=createHash('sha256').update('station-dot-approval\0').update(bearer).digest()
  return id=>'s_'+digest(key,'session',id)
}
function member(registry,id){
  try{
    const archived=registry?.archivedSessionIds, workspaces=registry?.list?.()
    return Array.isArray(archived)&&!archived.includes(id)&&Array.isArray(workspaces)&&
      workspaces.some(row=>Array.isArray(row?.sessionIds)&&row.sessionIds.includes(id))
  }catch{return false}
}
function finalText(records,turn){
  // Never expose reasons, the user's message, thinking, tool inputs or results.
  for(const {event} of [...records].reverse()){
    if(event?.type!=='assistant/message'||event.data?.turn!==turn)continue
    const blocks=event.data.message?.content
    if(!Array.isArray(blocks))continue
    const text=blocks.filter(x=>x?.type==='text'&&typeof x.text==='string')
      .slice(0,12).map(x=>x.text.slice(0,8192)).join('\n').trim()
    if(!text)continue
    return text.replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*/g,'[redacted]')
      .replace(/\b(?:authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*(?:bearer\s+)?[^\s&,;]+/gi,'[redacted]')
      .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_-]{12,}\b/g,'[redacted]')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,' ')
      .slice(0,2400)
  }
  return null
}

export async function startPairedTurnEvents({ctx,directory,bearer,transport,callback,acceptCallback,address,report}){
  const key=createHash('sha256').update('station-dot-turn-ended\0').update(bearer).digest()
  const principal='paired-owner',scope='station-dot-turn-'+key.toString('hex').slice(0,24)
  const dir=join(directory,scope)
  try {await mkdir(dir,{mode:0o700})} catch(error){if(error.code!=='EEXIST')throw error}
  const stat=await lstat(dir)
  if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o700)
    throw Error('terminal_subscription_store_invalid')
  const receipt=openStationSubscriptionStore({directory:dir,key,binding:[scope,principal,callback??'official-mcp-v1',address??null]})
  try{return startPairedTurnSource({ctx,key,principal,aliasFor:pairedSessionAlias(bearer),
    transport,callback,acceptCallback,receipt,report})}
  catch(error){receipt.close();throw error}
}

function startPairedTurnSource({ctx,key,principal,aliasFor,transport,callback,acceptCallback,receipt,report=()=>{}}){
  if(typeof ctx?.on!=='function'||typeof ctx.sessionController?.events!=='function'||
     typeof ctx.sessionController?.state!=='function')throw Error('terminal_source_unavailable')
  let closed=false,pumping=null,timer,reading=false
  const rows=new Map()
  const allowed=id=>member(ctx.workspaceRegistry,id)
  const events=createStationMcpEvents({enabled:true,identityKey:key,receipt,receiptPrincipal:principal,
    allows:p=>!closed&&p===principal,callback,acceptCallback,transport,verifyTimeoutMs:10000,
    eventName:TURN_ENDED,eventDefinition:definition})
  const note=(state,code)=>{try{report(state,code)}catch{}}
  const expire=()=>{for(const [ref,row] of rows)if(row.expires<=Date.now())rows.delete(ref)}
  function schedule(){
    if(closed||pumping)return
    clearTimeout(timer)
    expire()
    if(!events.hasSubscriber(principal))return
    let next=Infinity
    for(const row of rows.values())if(!row.finished)next=Math.min(next,row.retryAt)
    if(next<Infinity){timer=setTimeout(pump,Math.max(0,next-Date.now()));timer.unref?.()}
  }
  function pump(){
    if(closed||pumping)return
    pumping=(async()=>{
      expire()
      for(const [ref,row] of rows){
        if(closed||!events.hasSubscriber(principal))break
        if(row.finished||row.retryAt>Date.now())continue
        if(!allowed(row.id)){rows.delete(ref);continue}
        let code
        try{({status:code}=await events.deliverDurable(principal,{name:TURN_ENDED,eventId:ref,timestamp:row.endedAt,
          data:{session:row.alias,turn_ref:ref,outcome:row.outcome}}))}catch{}
        row.attempts++
        const success=Number.isInteger(code)&&code>=200&&code<300
        const retry=code===undefined||retryable.has(code)
        row.finished=success||!retry||row.attempts>=4
        row.retryAt=Date.now()+[5000,10000,20000,20000][row.attempts-1]
        note(success?'delivered':row.finished?'undelivered':'retry',Number.isInteger(code)?code:undefined)
      }
    })().catch(()=>note('source_unavailable')).finally(()=>{pumping=null;schedule()})
  }
  const detach=ctx.on('session/event',(session,event)=>{
    if(closed||event?.type!=='turn/end'||!events.hasSubscriber(principal))return
    const id=session?.id, turn=event.data?.turn, seq=event.seq, time=event.time
    if(!session?.header||session.header.origin==='subagent'||!sessionIdPattern.test(id??'')||!allowed(id)||
       !Number.isSafeInteger(turn)||turn<1||!Number.isSafeInteger(seq)||seq<0||
       !Number.isSafeInteger(time)||time<1||time>8640000000000000)return
    const outcome=projectStationTurnOutcome(event.data?.reason?.kind)
    if(outcome===null)return
    expire()
    const ref='evt_'+digest(key,'turn',id,turn,seq)
    if(rows.has(ref))return
    if(rows.size>=maxRows){note('capacity');return}
    rows.set(ref,{id,alias:aliasFor(id),turn,seq,outcome,endedAt:new Date(time).toISOString(),
      expires:Date.now()+retentionMs,retryAt:Date.now(),attempts:0,finished:false})
    schedule()
  })
  if(typeof detach!=='function')throw Error('terminal_source_unavailable')

  async function readTurnResult(ref,lifecycle){
    expire()
    const row=rows.get(ref)
    if(closed||reading||!row||!allowed(row.id))throw Error('turn_result_unavailable')
    reading=true
    const signal=AbortSignal.any([lifecycle,AbortSignal.timeout(3000)])
    const read=Promise.resolve().then(()=>Promise.all([
      ctx.sessionController.events({address:{kind:'session',sessionId:row.id},throughSeq:row.seq,maxMessages:4},signal),
      ctx.sessionController.state({sessionId:row.id},signal),
    ])).then(([page,state])=>{
      signal.throwIfAborted()
      const end=Array.isArray(page?.records)?page.records.at(-1)?.event:undefined
      if(closed||!allowed(row.id)||page?.cursor!==row.seq||
         end?.seq!==row.seq||end.type!=='turn/end'||end.data?.turn!==row.turn)
        throw Error('turn_result_unavailable')
      // The DSH budget counts messages, not events. A legitimate page can
      // include many tool and runtime records; inspect only its bounded tail.
      const summary=finalText(page.records.slice(-maxTailEvents),row.turn)
      return {session_id:row.id,turn:row.turn,ended_at:row.endedAt,outcome:row.outcome,
        running:typeof state?.running==='boolean'?state.running:null,
        queued:Array.isArray(state?.queue)?state.queue.length>0:null,
        pending:Array.isArray(state?.pendingInput)?state.pendingInput.filter(x=>['approval','question','other'].includes(x)):null,
        final_text:summary,content_coverage:summary?'bounded_final_text':'not_observed'}
    })
    read.then(()=>{reading=false},()=>{reading=false})
    return new Promise((resolve,reject)=>{
      const abort=()=>reject(Error('turn_result_unavailable'))
      signal.addEventListener('abort',abort,{once:true})
      if(signal.aborted)abort()
      read.then(resolve,reject).then(()=>signal.removeEventListener('abort',abort))
    })
  }
  return Object.freeze({name:TURN_ENDED,readTurnResult,
    async rpc(request){const r=await events.rpc(principal,request);if(r.result&&request.method==='events/subscribe')schedule();return r},
    async close(){if(closed)return;closed=true;clearTimeout(timer);rows.clear();try{detach();await pumping}finally{receipt.close()}}})
}
