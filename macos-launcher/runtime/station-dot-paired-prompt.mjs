import { createHash, createHmac } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { createStationPromptDelivery, openStationPromptReceipts, stationPromptDigest } from './station-dot-prompt-delivery.mjs'

export const pairedPromptSession = /^[A-Za-z0-9_-]{1,128}$/
export const pairedPromptRequest = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const aliasFor = id => createHash('sha256').update('station-dot/paired-target/v1\0'+id).digest('hex')
export function pairedPromptDigest(id, text) {
  if(typeof id!=='string'||!pairedPromptSession.test(id))throw Error('invalid_paired_prompt_target')
  return stationPromptDigest(aliasFor(id),text)
}

export async function pairedPromptDirectory(directory) {
  try { await mkdir(directory,{mode:0o700}) } catch(e) { if(e.code!=='EEXIST')throw e }
  const st=await lstat(directory)
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||await realpath(directory)!==directory)
    throw Error('invalid_paired_prompt_directory')
}

export async function writePairedPromptGrant(directory,{sessionId,requestId,draft},now=Date.now) {
  if(!pairedPromptRequest.test(requestId??''))throw Error('invalid_paired_prompt_request')
  const digest=pairedPromptDigest(sessionId,draft)
  await pairedPromptDirectory(directory)
  const file=await open(join(directory,requestId+'.json'),'wx',0o600)
  try { await file.writeFile(JSON.stringify({sessionId,digest,expiresAt:now()+600_000})); await file.sync() }
  finally { await file.close() }
}

export async function openPairedPromptHost({directory,bearer,controller,registry,now=Date.now,directTestSessionId,directPromptEnabled=false}) {
  if(typeof directPromptEnabled!=='boolean')throw Error('invalid_direct_prompt_setting')
  if(directTestSessionId!==undefined&&(typeof directTestSessionId!=='string'||!pairedPromptSession.test(directTestSessionId)))
    throw Error('invalid_direct_test_session')
  if(typeof controller?.prompt!=='function'||typeof controller?.list!=='function'||typeof registry?.list!=='function')return null
  await pairedPromptDirectory(directory)
  const key=createHmac('sha256',bearer).update('station-dot/paired-prompt-receipts/v1').digest()
  let receiptStore
  try{receiptStore=openStationPromptReceipts({directory,key,scope:'paired-station-prompt',capacity:128})}finally{key.fill(0)}
  const proof=Object.freeze({}), testPairingProof=Object.freeze({}), directPairingProof=Object.freeze({})
  const targets=new Map()
  let inFlight=false
  const eligible=id=>{
    const archived=registry.archivedSessionIds, workspaces=registry.list()
    return Array.isArray(archived)&&Array.isArray(workspaces)&&!archived.includes(id)&&
      workspaces.some(x=>Array.isArray(x?.sessionIds)&&x.sessionIds.includes(id))
  }
  const send=createStationPromptDelivery({controller,receiptStore,resolveApprovedSession:alias=>targets.get(alias),
    async consumeOwnerGrant(grant,{target,requestId,digest}){
      if(!eligible(target))return false
      // The separate test capability is fixed by the host, never by RPC input.
      if(grant===directPairingProof)return directPromptEnabled
      if(grant===testPairingProof)return target===directTestSessionId
      if(grant!==proof)return false
      const fd=await open(join(directory,requestId+'.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
        .catch(e=>{if(e.code==='ENOENT')return null;throw e})
      if(!fd)return false
      try{
        const st=await fd.stat()
        if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.nlink!==1||st.size<2||st.size>1024)return false
        const buf=Buffer.alloc(1025), {bytesRead}=await fd.read(buf,0,buf.length,0)
        if(bytesRead!==st.size)return false
        const value=JSON.parse(buf.subarray(0,bytesRead).toString('utf8')), time=now()
        return !!value&&Object.keys(value).sort().join(',')==='digest,expiresAt,sessionId'&&value.sessionId===target&&
          value.digest===digest&&Number.isSafeInteger(value.expiresAt)&&value.expiresAt>time&&value.expiresAt-time<=600_000&&eligible(target)
      }finally{await fd.close()}
    },
  })
  async function deliver({sessionId,requestId,draft,signal},grant){
    if(inFlight||!eligible(sessionId))throw Error('paired_prompt_target_unavailable')
    pairedPromptDigest(sessionId,draft)
    inFlight=true
    const alias=aliasFor(sessionId)
    try{
      const bounded=signal?AbortSignal.any([signal,AbortSignal.timeout(3500)]):AbortSignal.timeout(3500)
      const result=await controller.list({},bounded)
      bounded.throwIfAborted()
      const rows=Array.isArray(result?.items)?result.items.filter(x=>x?.sessionId===sessionId):[]
      if(rows.length!==1||rows[0].origin==='subagent'||!eligible(sessionId))throw Error('paired_prompt_target_unavailable')
      targets.set(alias,sessionId)
      return await send({session:alias,requestId,text:draft,grant,signal})
    }finally{targets.delete(alias);inFlight=false}
  }
  return {
    deliver:args=>deliver(args,proof),
    ...(directTestSessionId!==undefined?{deliverDirectTest:args=>{
      if(args?.sessionId!==directTestSessionId)throw Error('direct_test_target_unavailable')
      return deliver(args,testPairingProof)
    }}:{}),
    ...(directPromptEnabled?{
      deliverDirect:args=>deliver(args,directPairingProof),
      readDirectReceipt({sessionId,requestId,draft}) {
        const digest=pairedPromptDigest(sessionId,draft)
        return {requestId,state:receiptStore.get(requestId,digest,sessionId)??'unknown_request'}
      },
    }:{}),
    close:()=>receiptStore.close(),
  }
}
