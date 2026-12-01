import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import { createMcpHandler } from '../src/http.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'

const quietLogger = { info() {}, warn() {}, error() {} }

const echoTool = {
  name: 'echo',
  description: 'Echo the input.',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  handler: async (input) => ({ echoed: input.value ?? null }),
}

function makeFakeReq({ method = 'POST', headers = {}, body, remoteAddress = '127.0.0.1' }) {
  const req = new EventEmitter()
  req.method = method
  req.headers = headers
  req.socket = { remoteAddress }
  req.resume = () => {}
  if (body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(body, 'utf8'))
      req.emit('end')
    })
  }
  return req
}

function makeFakeRes() {
  const res = new EventEmitter()
  res.headersSent = false
  res.writableEnded = false
  res.destroyed = false
  res.statusCode = 0
  res.headers = {}
  res.body = ''
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status
    res.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    res.headersSent = true
  }
  res.end = (chunk = '') => {
    if (chunk) res.body += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    res.writableEnded = true
    res.emit('finish')
  }
  res.destroy = () => {
    res.destroyed = true
    res.emit('close')
  }
  return res
}

function invoke(handler, reqOptions) {
  const req = makeFakeReq(reqOptions)
  const res = makeFakeRes()
  const done = handler(req, res).then(() => res)
  return { req, res, done }
}

test('http handler (socket-free) enforces fail-closed auth and loopback Host/Origin security', async () => {
  const unconfigured = createMcpHandler({
    tools: [echoTool],
    security: { token: null, allowedHostnames: [] },
    logger: quietLogger,
  })
  const r503 = await invoke(unconfigured, {
    headers: { host: '127.0.0.1:3080' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }).done
  assert.equal(r503.statusCode, 503)

  const secured = createMcpHandler({
    tools: [echoTool],
    security: { token: 'secret', allowedHostnames: [] },
    logger: quietLogger,
  })

  const r401 = await invoke(secured, {
    headers: { host: '127.0.0.1:3080' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }).done
  assert.equal(r401.statusCode, 401)

  const badHost = await invoke(secured, {
    headers: { host: 'evil.example:3080', authorization: 'Bearer secret' },
    body: '{}',
  }).done
  assert.equal(badHost.statusCode, 403)

  const badOrigin = await invoke(secured, {
    headers: { host: '127.0.0.1:3080', origin: 'https://evil.example', authorization: 'Bearer secret' },
    body: '{}',
  }).done
  assert.equal(badOrigin.statusCode, 403)

  const crossSite = await invoke(secured, {
    headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site', authorization: 'Bearer secret' },
    body: '{}',
  }).done
  assert.equal(crossSite.statusCode, 403)
})

test('http handler (socket-free) handles MCP POST, GET 405, DELETE 204, OPTIONS 204, and size limits', async () => {
  const handler = createMcpHandler({
    tools: [echoTool],
    security: { token: 'secret', allowedHostnames: [] },
    maxBodyBytes: 128,
    logger: quietLogger,
  })

  const postOk = await invoke(handler, {
    headers: { host: '127.0.0.1:3080', authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: { value: 'ok' } } }),
  }).done
  assert.equal(postOk.statusCode, 200)
  assert.equal(postOk.headers['mcp-protocol-version'], PROTOCOL_VERSION)
  assert.deepEqual(JSON.parse(JSON.parse(postOk.body).result.content[0].text), { echoed: 'ok' })

  const notif = await invoke(handler, {
    headers: { host: '127.0.0.1:3080', authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  }).done
  assert.equal(notif.statusCode, 202)
  assert.equal(notif.body, '')

  const get405 = await invoke(handler, {
    method: 'GET',
    headers: { host: '127.0.0.1:3080', authorization: 'Bearer secret' },
  }).done
  assert.equal(get405.statusCode, 405)

  const del204 = await invoke(handler, {
    method: 'DELETE',
    headers: { host: '127.0.0.1:3080', authorization: 'Bearer secret' },
  }).done
  assert.equal(del204.statusCode, 204)

  const opt204 = await invoke(handler, {
    method: 'OPTIONS',
    headers: { host: '127.0.0.1:3080' },
  }).done
  assert.equal(opt204.statusCode, 204)

  const tooBig = await invoke(handler, {
    headers: { host: '127.0.0.1:3080', authorization: 'Bearer secret', 'content-length': '256' },
    body: 'x'.repeat(256),
  }).done
  assert.equal(tooBig.statusCode, 413)
})

test('http handler (socket-free) propagates client close to tool AbortSignal', async () => {
  let aborted = false
  const slowTool = {
    name: 'slow',
    description: 'Waits for abort.',
    inputSchema: { type: 'object' },
    handler: (_input, context) => new Promise((resolve) => {
      context.signal.addEventListener('abort', () => {
        aborted = true
        resolve({ aborted: true })
      }, { once: true })
    }),
  }
  const handler = createMcpHandler({
    tools: [slowTool],
    security: { token: 'secret', allowedHostnames: [] },
    logger: quietLogger,
  })

  const { res, done } = invoke(handler, {
    headers: { host: '127.0.0.1:3080', authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow' } }),
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  res.destroy()
  await done
  assert.equal(aborted, true)
})
