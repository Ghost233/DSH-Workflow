// Isolated loopback-only MCP probe. Never imports the Station host or DSH.
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { chatConsentProbeTool, createChatConsentProbe } from './station-dot-chat-confirmation-probe.mjs'

const protocol = '2026-07-28'
const maxBody = 8192

export function startIsolatedChatConfirmation({ port = 0 } = {}) {
  const probe = createChatConsentProbe()
  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    // This entry is a tunnel target, not a page callable from arbitrary origins.
    if (req.headers.origin) return reply(403)
    if (req.method === 'GET' && req.url === '/healthz') return reply(200, { ready: true, delivery: false })
    if (req.url !== '/mcp') return reply(404)
    if (req.method !== 'POST') return reply(405)
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return reply(415)
    let request
    try {
      let size = 0
      const chunks = []
      for await (const part of req) {
        size += part.length
        if (size > maxBody) { reply(413); return }
        chunks.push(part)
      }
      request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch { return reply(400) }
    const id = request?.id ?? null
    const result = value => reply(200, { jsonrpc: '2.0', id, result: value })
    const error = (code, message) => reply(200, { jsonrpc: '2.0', id, error: { code, message } })
    if (request?.jsonrpc !== '2.0') return error(-32600, 'Invalid request')
    if (request.method === 'initialize') return result({
      protocolVersion: protocol, capabilities: { tools: {} },
      serverInfo: { name: 'Station Chat Confirmation Probe', version: '0.1.0' },
    })
    if (request.method === 'notifications/initialized') return reply(202)
    if (request.method === 'ping') return result({})
    if (request.method === 'tools/list') return result({ tools: [chatConsentProbeTool] })
    if (request.method === 'tools/call' && request.params?.name === chatConsentProbeTool.name) {
      // Old client version must fail closed, never masquerade as confirmation.
      if (req.headers['mcp-protocol-version'] !== protocol) return error(-32602, 'MCP 2026-07-28 required')
      return result(probe(request.params))
    }
    return error(-32601, 'Method not found')
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server)
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raw = process.argv[2] ?? '0'
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535 || process.argv.length > 3) {
    throw Error('Usage: node station-dot-chat-confirmation-isolated.mjs [loopback port]')
  }
  const server = await startIsolatedChatConfirmation({ port: Number(raw) })
  console.log('Station confirmation-only probe: http://127.0.0.1:' + server.address().port + '/mcp')
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close())
}
