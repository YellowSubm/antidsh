import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  parseWatchArgs,
  watchSessions,
} from '../antigravity-plugin/bridge/antidsh-watch.mjs'

test('parseWatchArgs parses flags, cursors, and deduplicates session ids', () => {
  const parsed = parseWatchArgs([
    '--timeout', '600',
    '--slice', '90',
    '--reconnect-grace', '15',
    '--max-chars', '2500',
    'session-a:10',
    'session-b',
    'session-a:12',
  ])
  assert.equal(parsed.timeoutSec, 600)
  assert.equal(parsed.sliceSec, 90)
  assert.equal(parsed.reconnectGraceSec, 15)
  assert.equal(parsed.maxChars, 2500)
  assert.deepEqual(parsed.sessionIds, ['session-a', 'session-b'])
  assert.deepEqual(parsed.afterCursors, { 'session-a': 12 })

  assert.equal(parseWatchArgs(['--help']).help, true)
  assert.throws(() => parseWatchArgs([]), /At least one/)
  assert.throws(() => parseWatchArgs(['--bogus', 's1']), /Unknown option/)
  assert.throws(() => parseWatchArgs(['--timeout', '2', 's1']), /between 5 and 14400/)
})

test('watchSessions preserves initial after_cursors across timeout slices until idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antidsh-watch-'))
  try {
    writeFileSync(
      join(dir, 'antidsh-runtime.json'),
      JSON.stringify({ url: 'http://127.0.0.1:42001/antidsh/mcp', token: 'tok-w', pid: 101 }),
      'utf8',
    )

    const requests = []
    let callCount = 0
    const fetchImpl = async (_url, init) => {
      callCount += 1
      const body = JSON.parse(init.body)
      requests.push(body.params.arguments)
      const payload = callCount === 1
        ? { mode: 'any', reason: 'timeout', triggered_session_id: null, sessions: [{ session_id: 's1', cursor: 19 }] }
        : { mode: 'any', reason: 'idle', triggered_session_id: 's2', triggered: { session_id: 's2', reason: 'idle', cursor: 30 } }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    let nowMs = 0
    const outcome = await watchSessions({
      sessionIds: ['s1', 's2'],
      afterCursors: { s1: 10, s2: 20 },
      timeoutSec: 300,
      sliceSec: 110,
      env: { DSH_HOME: dir },
      fetchImpl,
      now: () => {
        nowMs += 10
        return nowMs
      },
    })

    assert.equal(outcome.exitCode, 0)
    assert.equal(outcome.result.reason, 'idle')
    assert.equal(outcome.result.triggered_session_id, 's2')
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0].after_cursors, { s1: 10, s2: 20 })
    assert.deepEqual(requests[1].after_cursors, { s1: 10, s2: 20 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watchSessions recovers from dsh Desktop restart and fails cleanly when grace expires or auth fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antidsh-watch-rt-'))
  try {
    const rtFile = join(dir, 'antidsh-runtime.json')
    writeFileSync(rtFile, JSON.stringify({ url: 'http://127.0.0.1:42001/antidsh/mcp', token: 'old' }), 'utf8')

    let attempt = 0
    let fakeNow = 0
    const sleeps = []
    const fetchImpl = async (url) => {
      attempt += 1
      if (attempt === 1) {
        // Simulate restart onto a new port while sleeping.
        writeFileSync(rtFile, JSON.stringify({ url: 'http://127.0.0.1:43009/antidsh/mcp', token: 'new' }), 'utf8')
        throw new Error('ECONNREFUSED')
      }
      assert.equal(url, 'http://127.0.0.1:43009/antidsh/mcp')
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ reason: 'input-required', pending_input: ['approval'] }) }] } }),
        { status: 200 },
      )
    }

    const recovered = await watchSessions({
      sessionIds: ['s1'],
      afterCursors: { s1: 5 },
      reconnectGraceSec: 30,
      env: { DSH_HOME: dir },
      fetchImpl,
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNow += ms
      },
    })
    assert.equal(recovered.exitCode, 0)
    assert.equal(recovered.result.reason, 'input-required')
    assert.deepEqual(sleeps, [1000])

    const authFail = await watchSessions({
      sessionIds: ['s1'],
      env: { DSH_HOME: dir },
      fetchImpl: async () => new Response('unauthorized', { status: 401 }),
    })
    assert.equal(authFail.exitCode, 2)
    assert.equal(authFail.result.reason, 'auth-error')

    fakeNow = 0
    const expired = await watchSessions({
      sessionIds: ['s1'],
      reconnectGraceSec: 5,
      timeoutSec: 60,
      env: { DSH_HOME: dir },
      fetchImpl: async () => { throw new Error('ECONNREFUSED') },
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms },
    })
    assert.equal(expired.exitCode, 2)
    assert.equal(expired.result.reason, 'disconnected')

    fakeNow = 0
    const timeoutWhileDisconnected = await watchSessions({
      sessionIds: ['s1'],
      reconnectGraceSec: 30,
      timeoutSec: 30,
      env: { DSH_HOME: dir },
      fetchImpl: async () => { throw new Error('ECONNREFUSED') },
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms },
    })
    assert.equal(timeoutWhileDisconnected.exitCode, 2)
    assert.equal(timeoutWhileDisconnected.result.reason, 'disconnected')

    const permissionBlocked = await watchSessions({
      sessionIds: ['s1'],
      reconnectGraceSec: 30,
      timeoutSec: 60,
      env: { DSH_HOME: dir },
      fetchImpl: async () => {
        const cause = Object.assign(new Error('connect EACCES 127.0.0.1'), { code: 'EACCES' })
        throw new TypeError('fetch failed', { cause })
      },
      sleep: async () => { throw new Error('should not sleep on permission-denied') },
    })
    assert.equal(permissionBlocked.exitCode, 2)
    assert.equal(permissionBlocked.result.reason, 'permission-denied')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
