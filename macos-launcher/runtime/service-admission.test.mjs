import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createServiceAdmission } from './service-admission.mjs'
import { startLanGateway } from './lan-gateway.mjs'

const requireHarness = createRequire(process.env.DSH_TEST_RUNTIME_ROOT
  ? join(process.env.DSH_TEST_RUNTIME_ROOT, 'package.json')
  : new URL('../../deepseek-harness/package.json', import.meta.url))
const { WebSocket, WebSocketServer } = requireHarness('ws')

test('remote mux compresses large downlink frames, preserves content and reconnects', { timeout: 10_000 }, async () => {
  const payload = JSON.stringify({ records: Array.from({ length: 2000 }, (_, i) => ({ i, result: 'workspace session history '.repeat(25) })) })
  const routes = []
  const host = createServer((req, res) => {
    if (req.url === '/?token=fixture') res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth=fixture; HttpOnly; Path=/' })
    res.end()
  })
  const upstream = new WebSocketServer({ server: host, perMessageDeflate: true })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  upstream.on('connection', (socket, req) => {
    routes.push({ url: req.url, extensions: socket.extensions, protocol: socket.protocol })
    socket.on('message', (request, binary) => {
      socket.send(Buffer.concat([request, Buffer.from(payload)]), { binary })
    })
  })
  const bridge = await createServiceAdmission({ url: `http://127.0.0.1:${upstream.address().port}`, WebSocket, WebSocketServer })
  const gateway = await startLanGateway({ port: 0, host: '127.0.0.1', upstreamPort: Number(new URL(bridge.url).port),
    password: 'fixture', authenticatedUrl: () => new URL('/?token=fixture', bridge.url).href })
  const login = await fetch(`http://localhost:${gateway.port}/login`, { method: 'POST', body: 'password=fixture',
    redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  const cookie = login.headers.getSetCookie()[0].split(';', 1)[0]
  const receive = async (path, offered, viaGateway = false) => {
    const url = new URL(path, viaGateway ? `ws://localhost:${gateway.port}` : bridge.url.replace('http:', 'ws:'))
    const ws = new WebSocket(url, 'fixture', { perMessageDeflate: offered, headers: viaGateway ? { cookie } : undefined })
    const [[upgrade]] = await Promise.all([once(ws, 'upgrade'), once(ws, 'open')])
    try {
      const read = once(ws, 'message')
      const before = upgrade.socket.bytesRead
      ws.send('follow')
      const [body, binary] = await read
      assert.equal(binary, false)
      assert.equal(body.toString(), 'follow' + payload)
      assert.equal(ws.protocol, 'fixture')
      return { extensions: upgrade.headers['sec-websocket-extensions'], bytes: upgrade.socket.bytesRead - before }
    } finally {
      const closed = once(ws, 'close')
      ws.close()
      await closed
    }
  }
  try {
    const original = await receive('/api/remote.mux', false)
    const compressed = await receive('/api/remote.mux?fixture=1', true)
    const reconnected = await receive('/api/remote.mux', true)
    const other = await receive('/api/other', true)
    const remote = await receive('/api/remote.mux', true, true)
    assert.equal(original.extensions, undefined)
    assert.equal(other.extensions, undefined)
    assert.match(compressed.extensions, /^permessage-deflate; server_no_context_takeover; client_no_context_takeover$/)
    assert.equal(reconnected.extensions, compressed.extensions)
    assert.ok(compressed.bytes < original.bytes / 10)
    assert.equal(reconnected.bytes, compressed.bytes)
    assert.equal(remote.extensions, compressed.extensions)
    assert.equal(remote.bytes, compressed.bytes)
    assert.equal(other.bytes, original.bytes)
    assert.deepEqual(routes.map(({ extensions, protocol }) => [extensions, protocol]), Array(5).fill(['', 'fixture']))
    assert.equal(routes[1].url, '/api/remote.mux?fixture=1')
  } finally {
    await gateway.close()
    await bridge.close()
    await new Promise(resolve => upstream.close(resolve))
    await new Promise(resolve => host.close(resolve))
  }
})

test('a Bot event feed stays connected during stop inspection', { timeout: 2000 }, async t => {
  const host = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.write('data: ready\n\n')
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const admission = await createServiceAdmission({
    url: `http://127.0.0.1:${host.address().port}/`, WebSocket, WebSocketServer,
  })
  t.after(async () => { await admission.close(); host.closeAllConnections(); host.close() })
  const stream = await fetch(admission.url)
  assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  await admission.lock()
  assert.equal((await fetch(admission.url)).status, 503)
  await admission.unlock()
  assert.equal(new TextDecoder().decode((await stream.body.getReader().read()).value), 'data: ready\n\n')
})
