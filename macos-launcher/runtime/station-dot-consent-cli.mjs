// Local owner entry. Never launch it from a connector request or with piped confirmation.
import { stdin, stdout } from 'node:process'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { readStationDotPairing } from './station-dot-pairing.mjs'
import { pairedPromptDigest, pairedPromptRequest, writePairedPromptGrant } from './station-dot-paired-prompt.mjs'

const [directory,sessionId,requestId,file,...extra]=process.argv.slice(2)
try{
  if(!stdin.isTTY||!stdout.isTTY||extra.length||!file||!pairedPromptRequest.test(requestId??''))
    throw Error('Usage: node station-dot-consent-cli.mjs <Station receipts directory> <session id> <request UUID v4> <UTF-8 draft file>. Interactive terminal required.')
  const parent=await realpath(directory)
  const pairing=await readStationDotPairing(parent)
  if(pairing?.observation?.globalActiveList!==true)throw Error('Paired Station scope unavailable.')
  const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  let draft
  try{
    const st=await f.stat()
    if(!st.isFile()||st.size<1||st.size>4096)throw Error('Draft must be a regular UTF-8 file of 1–4096 bytes.')
    const bytes=Buffer.alloc(4097), {bytesRead}=await f.read(bytes,0,bytes.length,0)
    if(bytesRead!==st.size)throw Error('Draft changed during review.')
    draft=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,bytesRead))
  }finally{await f.close()}
  const digest=pairedPromptDigest(sessionId,draft)
  // Print control characters escaped; the reviewed text is not a terminal command.
  stdout.write('Session: '+sessionId+'\nRequest: '+requestId+'\nDraft: '+JSON.stringify(draft).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'\n')
  const rl=createInterface({input:stdin,output:stdout})
  let answer
  try{answer=await rl.question('只批准上述完整文本、目标和请求。输入 APPROVE 确认：')}
  finally{rl.close()}
  if(answer!=='APPROVE')throw Error('Not approved.')
  await writePairedPromptGrant(join(parent,'station-dot-paired-prompts'),{sessionId,requestId,draft})
  stdout.write('已批准，10 分钟内可调用一次；摘要 '+digest.slice(0,12)+'。\n')
}catch(error){console.error(error.message);process.exitCode=1}
