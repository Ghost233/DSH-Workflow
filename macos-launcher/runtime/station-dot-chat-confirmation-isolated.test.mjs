import { test } from 'node:test'
import { equal, deepEqual } from 'node:assert/strict'
import { startIsolatedChatConfirmation } from './station-dot-chat-confirmation-isolated.mjs'

test('isolated HTTP probe exposes only one tool, rejects send, returns confirm/cancel/replay without delivery', async t => {
  const s = await startIsolatedChatConfirmation()
  t.after(() => new Promise(resolve => s.close(resolve)))
  const url = 'http://127.0.0.1:' + s.address().port
  const call = async (method, params = {}, version = '2026-07-28') =>
    (await fetch(url + '/mcp', { method: 'POST', headers: {'content-type':'application/json','mcp-protocol-version':version},
      body: JSON.stringify({ jsonrpc:'2.0', id:1, method, params }) })).json()
  equal(s.address().address,'127.0.0.1')
  equal((await call('initialize')).result.protocolVersion,'2026-07-28')
  deepEqual((await call('tools/list')).result.tools.map(x=>x.name),['probe_chat_draft_confirmation'])
  equal((await call('tools/call',{name:'send_approved_draft'})).error.code,-32601)
  const name = 'probe_chat_draft_confirmation'
  equal((await call('tools/call',{name},'2025-11-25')).error.code,-32602)
  const _meta = {'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}}
  const probe = async params => (await call('tools/call',{name,_meta,...params})).result
  const init = await probe({})
  equal(init.resultType,'input_required')
  const reply={requestState:init.requestState,inputResponses:{station_test_choice:{action:'accept',content:{choice:'CONFIRM_PROBE'}}}}
  deepEqual((await probe(reply)).structuredContent,{state:'confirmation_observed',delivered:false})
  deepEqual((await probe(reply)).structuredContent,{state:'invalid_or_expired_challenge',delivered:false})
  const cancel=await probe({})
  deepEqual((await probe({requestState:cancel.requestState,inputResponses:{station_test_choice:{action:'cancel'}}})).structuredContent,{state:'not_confirmed',delivered:false})
  equal((await fetch(url+'/healthz',{headers:{Origin:'https://example.invalid'}})).status,403)
})
