// Test-only fixture. It has no DSH controller, HTTP listener, or permission to deliver.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const capabilities = 'io.modelcontextprotocol/clientCapabilities'
const requestName = 'preview_station_draft_confirmation'
const formName = 'decision'
const target = 'session-isolated-test'
const original = { session_id: target, draft: '仅验证确认回传，不投递消息。', request_id: randomUUID() }
const binding = (peer, args) => createHash('sha256').update(JSON.stringify(
  [peer, args.session_id, args.request_id, args.draft])).digest('hex')

function makeFixture(now) {
  let pending
  return (peer, params) => {
    assert.equal(params.name, requestName)
    const args = params.arguments
    if (!params._meta?.[capabilities]?.elicitation?.form) return { state: 'unsupported' }
    if (params.inputResponses === undefined && params.requestState === undefined) {
      const state = randomUUID()
      pending = { state, binding: binding(peer, args), deadline: now() + 600_000 }
      return {
        resultType: 'input_required',
        requestState: state,
        inputRequests: {
          [formName]: { method: 'elicitation/create', params: {
            mode: 'form',
            message: '测试用，不会投递。目标：' + args.session_id + '\n完整原文：' + args.draft,
            requestedSchema: { type: 'object', properties: {
              decision: { type: 'string', enum: ['ALLOW_ONCE', 'DENY_ONCE'] },
            }, required: ['decision'], additionalProperties: false },
          }},
        },
      }
    }
    if (!pending || params.requestState !== pending.state ||
        now() >= pending.deadline || binding(peer, args) !== pending.binding) return { state: 'rejected' }
    pending = undefined
    const response = params.inputResponses?.[formName]
    if (response?.action !== 'accept' || response?.content?.decision !== 'ALLOW_ONCE')
      return { state: 'not_confirmed' }
    return { state: 'confirmation_observed', delivered: false }
  }
}

const peer = 'mock-authenticated-dot-host'
const params = { name: requestName, arguments: original, _meta: {
  [capabilities]: { elicitation: { form: {} } },
}}
const accepted = { [formName]: { action: 'accept', content: { decision: 'ALLOW_ONCE' } } }
const resume = (request, inputResponses = accepted) =>
  ({ ...params, requestState: request.requestState, inputResponses })

test('renders the full draft and exact target, then returns confirmation without delivery', () => {
  const handle = makeFixture(() => 0)
  const first = handle(peer, params)
  assert.equal(first.resultType, 'input_required')
  assert.equal(first.inputRequests.decision.method, 'elicitation/create')
  assert.ok(first.inputRequests.decision.params.message.includes(original.draft))
  assert.ok(first.inputRequests.decision.params.message.includes(target))
  assert.deepEqual(handle(peer, resume(first)), { state: 'confirmation_observed', delivered: false })
  assert.equal(handle(peer, resume(first)).state, 'rejected')
})

test('without client form capability or preceding challenge, never confirms', () => {
  const handle = makeFixture(() => 0)
  assert.equal(handle(peer, { ...params, _meta: {} }).state, 'unsupported')
  assert.equal(handle(peer, { ...params, requestState: randomUUID(), inputResponses: accepted }).state, 'rejected')
})

for (const [label, decision] of [
  ['deny', { action: 'accept', content: { decision: 'DENY_ONCE' } }],
  ['cancel', { action: 'cancel' }],
  ['decline', { action: 'decline' }],
  ['missing approval field', { action: 'accept', content: {} }],
]) test(label + ' does not confirm', () => {
  const handle = makeFixture(() => 0)
  const first = handle(peer, params)
  assert.equal(handle(peer, resume(first, { decision })).state, 'not_confirmed')
  assert.equal(handle(peer, resume(first)).state, 'rejected')
})

test('cannot change connected peer or pin a different draft, target, or request ID', () => {
  const handle = makeFixture(() => 0)
  const first = handle(peer, params)
  assert.equal(handle('other-peer', resume(first)).state, 'rejected')
  for (const [key, changed] of [
    ['draft', 'another draft'], ['session_id', 'different-session'], ['request_id', randomUUID()],
  ]) assert.equal(handle(peer, { ...resume(first), arguments: { ...original, [key]: changed } }).state, 'rejected')
  assert.equal(handle(peer, resume(first)).state, 'confirmation_observed')
})

test('does not honor expired challenges', () => {
  let time = 0
  const handle = makeFixture(() => time)
  const first = handle(peer, params)
  time = 600_000
  assert.equal(handle(peer, resume(first)).state, 'rejected')
})

import { chatConsentProbeTool, createChatConsentProbe } from './station-dot-chat-confirmation-probe.mjs'
test('the paired capability probe validates a simulated continuation but cannot deliver', () => {
  const probe = createChatConsentProbe({ now: () => 0 })
  const start = { name: chatConsentProbeTool.name, arguments: {}, _meta: params._meta }
  const pending = probe(start)
  assert.equal(pending.resultType, 'input_required')
  const resumed = { ...start, requestState: pending.requestState,
    inputResponses: { station_test_choice: { action: 'accept', content: { choice: 'CONFIRM_PROBE' } } } }
  assert.deepEqual(probe(resumed).structuredContent, { state: 'confirmation_observed', delivered: false })
  assert.equal(probe(resumed).structuredContent.state, 'invalid_or_expired_challenge')
})
