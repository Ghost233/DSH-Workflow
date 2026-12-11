import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createServiceAdmission } from './service-admission.mjs'

test('a Bot event feed stays connected during stop inspection', { timeout: 2000 }, async t => {
  const host = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.write('data: ready\n\n')
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  // This case uses HTTP only. No client opens a WebSocket.
  class UnusedWebSocketServer { close(callback) { callback() } }
  const admission = await createServiceAdmission({
    url: `http://127.0.0.1:${host.address().port}/`, WebSocketServer: UnusedWebSocketServer,
  })
  t.after(async () => { await admission.close(); host.closeAllConnections(); host.close() })
  const stream = await fetch(admission.url)
  assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  await admission.lock()
  assert.equal((await fetch(admission.url)).status, 503)
  await admission.unlock()
  assert.equal(new TextDecoder().decode((await stream.body.getReader().read()).value), 'data: ready\n\n')
})
