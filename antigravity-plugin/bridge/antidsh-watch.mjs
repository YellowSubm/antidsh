#!/usr/bin/env node
/**
 * Event-driven background watcher for `dsh_wait` (single or multi-session).
 *
 * Calls `dsh_wait` over loopback HTTP in bounded slices (default 110s),
 * preserving the caller's initial `after_cursors` across timeout slices so the
 * full turn output is never lost. Exits immediately with a single-line JSON
 * payload as soon as any watched session becomes `idle` or `input-required`,
 * waking an external orchestrator such as Antigravity with zero polling turns.
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PROTOCOL_VERSION, readRuntime } from './antidsh-bridge.mjs'

const DEFAULT_TIMEOUT_SEC = 1800
const DEFAULT_SLICE_SEC = 110
const DEFAULT_RECONNECT_GRACE_SEC = 30
const DEFAULT_MAX_CHARS = 4000

export const WATCH_USAGE = [
  'Usage: antidsh-watch [--timeout <sec>] [--slice <sec>] [--reconnect-grace <sec>] [--max-chars <int>] <session_id[:after_seq]>...',
  'Defaults: --timeout 1800 --slice 110 --reconnect-grace 30 --max-chars 4000',
].join('\n')

/**
 * @param {readonly string[]} argv
 * @returns {{
 *   help?: boolean,
 *   timeoutSec: number,
 *   sliceSec: number,
 *   reconnectGraceSec: number,
 *   maxChars: number,
 *   sessionIds: string[],
 *   afterCursors: Record<string, number>,
 * }}
 */
export function parseWatchArgs(argv) {
  let timeoutSec = DEFAULT_TIMEOUT_SEC
  let sliceSec = DEFAULT_SLICE_SEC
  let reconnectGraceSec = DEFAULT_RECONNECT_GRACE_SEC
  let maxChars = DEFAULT_MAX_CHARS
  /** @type {string[]} */
  const sessionIds = []
  /** @type {Record<string, number>} */
  const afterCursors = Object.create(null)

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--help' || token === '-h') {
      return { help: true, timeoutSec, sliceSec, reconnectGraceSec, maxChars, sessionIds, afterCursors }
    }
    if (token === '--timeout' || token === '--slice' || token === '--reconnect-grace' || token === '--max-chars') {
      const next = argv[index + 1]
      if (next === undefined) throw new Error(`Missing value for ${token}`)
      index += 1
      const parsed = parsePositiveInt(next, token)
      if (token === '--timeout') timeoutSec = clampRange(parsed, 5, 14_400, token)
      else if (token === '--slice') sliceSec = clampRange(parsed, 5, 120, token)
      else if (token === '--reconnect-grace') reconnectGraceSec = clampRange(parsed, 0, 300, token)
      else maxChars = clampRange(parsed, 100, 200_000, token)
      continue
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`)
    }
    const parsedTarget = parseSessionTarget(token)
    if (!sessionIds.includes(parsedTarget.sessionId)) {
      sessionIds.push(parsedTarget.sessionId)
    }
    if (parsedTarget.afterSeq !== undefined) {
      afterCursors[parsedTarget.sessionId] = parsedTarget.afterSeq
    }
  }

  if (sessionIds.length === 0) throw new Error('At least one <session_id[:after_seq]> target is required')
  if (sessionIds.length > 16) throw new Error('At most 16 sessions can be watched at once')
  return { timeoutSec, sliceSec, reconnectGraceSec, maxChars, sessionIds, afterCursors: { ...afterCursors } }
}

/**
 * @param {string} token
 * @returns {{ sessionId: string, afterSeq?: number }}
 */
function parseSessionTarget(token) {
  const lastColon = token.lastIndexOf(':')
  if (lastColon > 0) {
    const suffix = token.slice(lastColon + 1)
    if (/^\d+$/.test(suffix)) {
      const sessionId = token.slice(0, lastColon).trim()
      if (sessionId.length === 0) throw new Error(`Invalid session target: ${token}`)
      const afterSeq = Number(suffix)
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
        throw new Error(`Invalid after_seq in target: ${token}`)
      }
      return { sessionId, afterSeq }
    }
  }
  const sessionId = token.trim()
  if (sessionId.length === 0) throw new Error('Session id must not be empty')
  return { sessionId }
}

function parsePositiveInt(raw, flag) {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} is not a safe integer`)
  return value
}

function clampRange(value, min, max, flag) {
  if (value < min || value > max) {
    throw new Error(`${flag} must be between ${String(min)} and ${String(max)}`)
  }
  return value
}

/**
 * @param {{
 *   sessionIds: readonly string[],
 *   afterCursors?: Record<string, number>,
 *   timeoutSec?: number,
 *   sliceSec?: number,
 *   reconnectGraceSec?: number,
 *   maxChars?: number,
 *   env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   now?: () => number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 * }} options
 * @returns {Promise<{ exitCode: number, result: Record<string, unknown> }>}
 */
export async function watchSessions(options) {
  const sessionIds = options.sessionIds
  const afterCursors = options.afterCursors ?? {}
  const timeoutMs = (options.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000
  const sliceMs = (options.sliceSec ?? DEFAULT_SLICE_SEC) * 1000
  const reconnectGraceMs = (options.reconnectGraceSec ?? DEFAULT_RECONNECT_GRACE_SEC) * 1000
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const signal = options.signal
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? defaultSleep

  const deadline = now() + timeoutMs
  let disconnectStartedAt = null
  /** @type {string | null} */
  let lastDisconnectReason = null
  let retryDelayMs = 1000
  let rpcId = 0
  /** @type {Record<string, unknown> | null} */
  let lastTimeoutResult = null

  while (true) {
    if (signal?.aborted) {
      return { exitCode: 130, result: { reason: 'aborted' } }
    }
    const remainingMs = deadline - now()
    if (remainingMs <= 0) {
      if (disconnectStartedAt !== null) {
        return {
          exitCode: 2,
          result: {
            reason: 'disconnected',
            error: lastDisconnectReason ?? 'Disconnected until watch timeout',
          },
        }
      }
      return {
        exitCode: 0,
        result: lastTimeoutResult ?? {
          mode: sessionIds.length > 1 ? 'any' : 'single',
          reason: 'timeout',
          session_ids: [...sessionIds],
        },
      }
    }

    const rt = readRuntime(env)
    if (!rt.ok) {
      if (isPermissionErrorCode(rt.code)) {
        return {
          exitCode: 2,
          result: {
            reason: 'permission-denied',
            error: `${rt.reason} (re-run outside sandbox to access local dsh runtime)`,
          },
        }
      }
      const failure = await handleDisconnect(rt.reason)
      if (failure !== null) return failure
      continue
    }

    const requestWaitMs = Math.max(1000, Math.min(sliceMs, remainingMs))
    const toolArgs = sessionIds.length === 1
      ? {
          session_id: sessionIds[0],
          ...(typeof afterCursors[sessionIds[0]] === 'number' ? { after_seq: afterCursors[sessionIds[0]] } : {}),
          timeout_ms: requestWaitMs,
          max_chars: maxChars,
        }
      : {
          session_ids: [...sessionIds],
          ...(Object.keys(afterCursors).length > 0 ? { after_cursors: afterCursors } : {}),
          timeout_ms: requestWaitMs,
          max_chars: maxChars,
        }

    const rpcBody = {
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'tools/call',
      params: { name: 'dsh_wait', arguments: toolArgs },
    }

    let response
    try {
      const timeoutSignal = AbortSignal.timeout(requestWaitMs + 30_000)
      const combinedSignal = signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      /** @type {Record<string, string>} */
      const headers = {
        'content-type': 'application/json',
        'accept': 'application/json',
        'mcp-protocol-version': PROTOCOL_VERSION,
      }
      if (rt.token !== null) headers.authorization = `Bearer ${rt.token}`
      response = await fetchImpl(rt.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(rpcBody),
        signal: combinedSignal,
      })
    } catch (error) {
      if (signal?.aborted) {
        return { exitCode: 130, result: { reason: 'aborted' } }
      }
      const errorCode = extractErrorCode(error)
      const reason = error instanceof Error ? error.message : String(error)
      if (isPermissionErrorCode(errorCode)) {
        return {
          exitCode: 2,
          result: {
            reason: 'permission-denied',
            error: `Cannot reach dsh at ${rt.url} (${errorCode}: ${reason}; re-run outside sandbox)`,
          },
        }
      }
      const failure = await handleDisconnect(`Cannot reach dsh at ${rt.url} (${reason})`)
      if (failure !== null) return failure
      continue
    }

    if (response.status === 401 || response.status === 503) {
      return {
        exitCode: 2,
        result: {
          reason: 'auth-error',
          status: response.status,
          error: `dsh-antidsh-mcp rejected authentication (HTTP ${String(response.status)})`,
        },
      }
    }

    disconnectStartedAt = null
    lastDisconnectReason = null
    retryDelayMs = 1000

    let parsedRpc
    try {
      parsedRpc = await response.json()
    } catch {
      const failure = await handleDisconnect(`Invalid JSON response (HTTP ${String(response.status)}) from ${rt.url}`)
      if (failure !== null) return failure
      continue
    }

    if (parsedRpc?.error) {
      return {
        exitCode: 2,
        result: {
          reason: 'rpc-error',
          error: parsedRpc.error.message ?? 'dsh_wait RPC error',
          code: parsedRpc.error.code ?? null,
        },
      }
    }

    if (parsedRpc?.result?.isError) {
      const msg = parsedRpc.result.content?.[0]?.text ?? 'dsh_wait returned a tool error'
      return {
        exitCode: 2,
        result: {
          reason: 'tool-error',
          error: msg,
        },
      }
    }

    const payload = parseToolPayload(parsedRpc?.result)
    if (payload === null) {
      return {
        exitCode: 2,
        result: { reason: 'tool-error', error: 'dsh_wait returned an unreadable payload' },
      }
    }

    if (payload.reason !== 'timeout') {
      return { exitCode: 0, result: payload }
    }
    lastTimeoutResult = payload
  }

  /**
   * @param {string} reason
   * @returns {Promise<{ exitCode: number, result: Record<string, unknown> } | null>}
   */
  async function handleDisconnect(reason) {
    const current = now()
    if (disconnectStartedAt === null) disconnectStartedAt = current
    lastDisconnectReason = reason
    const graceRemaining = (disconnectStartedAt + reconnectGraceMs) - current
    const totalRemaining = deadline - current
    const waitBudget = Math.min(graceRemaining, totalRemaining)
    if (waitBudget <= 0) {
      return {
        exitCode: 2,
        result: {
          reason: 'disconnected',
          error: reason,
        },
      }
    }
    const pauseMs = Math.min(retryDelayMs, waitBudget)
    retryDelayMs = Math.min(retryDelayMs * 2, 4000)
    await sleep(pauseMs, signal)
    return null
  }
}

function extractErrorCode(error) {
  if (!error || typeof error !== 'object') return null
  if (typeof error.code === 'string') return error.code
  const cause = error.cause
  if (cause && typeof cause === 'object' && typeof cause.code === 'string') return cause.code
  return null
}

function isPermissionErrorCode(code) {
  return code === 'EACCES' || code === 'EPERM'
}

function parseToolPayload(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent
  }
  const text = result?.content?.[0]?.text
  if (typeof text !== 'string') return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function defaultSleep(ms, signal) {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolvePromise()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function main() {
  let parsed
  try {
    parsed = parseWatchArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${WATCH_USAGE}\n`)
    process.exitCode = 1
    return
  }
  if (parsed.help) {
    process.stdout.write(`${WATCH_USAGE}\n`)
    process.exitCode = 0
    return
  }

  const abort = new AbortController()
  const stop = () => abort.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  const outcome = await watchSessions({
    sessionIds: parsed.sessionIds,
    afterCursors: parsed.afterCursors,
    timeoutSec: parsed.timeoutSec,
    sliceSec: parsed.sliceSec,
    reconnectGraceSec: parsed.reconnectGraceSec,
    maxChars: parsed.maxChars,
    signal: abort.signal,
  })
  process.stdout.write(`${JSON.stringify(outcome.result)}\n`)
  process.exitCode = outcome.exitCode
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMain) {
  void main()
}
