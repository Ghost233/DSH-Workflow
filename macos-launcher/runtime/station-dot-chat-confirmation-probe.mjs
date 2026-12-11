import { randomUUID } from 'node:crypto'

export const chatConsentProbeTool = Object.freeze({
  name: 'probe_chat_draft_confirmation',
  description: 'Check whether this paired client can return an explicit human choice. Uses a test draft only; never delivers a message or changes a session.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
})

const capabilityKey = 'io.modelcontextprotocol/clientCapabilities'
const FORM = 'station_test_choice'
const TTL = 600_000
const MAX_PENDING = 32

export function createChatConsentProbe({ now = Date.now } = {}) {
  // A separate instance is created for each paired listener. Its challenges
  // are not accepted by the Station message delivery path.
  const pending = new Map()
  const complete = state => ({ resultType: 'complete', structuredContent: { state, delivered: false },
    content: [{ type: 'text', text: JSON.stringify({ state, delivered: false }) }] })
  return ({ arguments: args, requestState, inputResponses, _meta } = {}) => {
    if (args && (Array.isArray(args) || typeof args !== 'object' || Object.keys(args).length))
      return complete('invalid_arguments')
    if (!_meta?.[capabilityKey]?.elicitation?.form) return complete('form_unsupported')
    const t = now()
    for (const [key, expires] of pending) if (expires <= t) pending.delete(key)
    if (requestState === undefined && inputResponses === undefined) {
      if (pending.size >= MAX_PENDING) return complete('probe_capacity_reached')
      const state = randomUUID()
      pending.set(state, t + TTL)
      return { resultType: 'input_required', requestState: state, inputRequests: {
        [FORM]: { method: 'elicitation/create', params: {
          mode: 'form',
          message: '测试草稿：这条消息不会发往任何 DSH 会话。是否确认仅验证手机确认的回传？',
          requestedSchema: { type: 'object', properties: {
            choice: { type: 'string', enum: ['CONFIRM_PROBE', 'DENY_PROBE'] },
          }, required: ['choice'], additionalProperties: false },
        } },
      } }
    }
    if (typeof requestState !== 'string' || !pending.delete(requestState)) return complete('invalid_or_expired_challenge')
    const answer = inputResponses?.[FORM]
    return complete(answer?.action === 'accept' && answer?.content?.choice === 'CONFIRM_PROBE'
      ? 'confirmation_observed' : 'not_confirmed')
  }
}
