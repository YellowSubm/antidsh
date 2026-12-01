/**
 * `dsh_wait` — block until a session reaches a decision point.
 *
 * This is the only tool that intentionally holds an HTTP request open for a
 * long time. The request-body timeout does not cover the response, and the
 * client's abort signal is propagated into the controller call so an
 * Antigravity-side cancellation stops the wait instead of leaking it.
 */

import { isObject } from '../protocol.js'
import {
  assertAllowedKeys,
  argumentsOf,
  invalidArgument,
  readInteger,
  readIntegerMap,
  readString,
  readStringArray,
  signalOf,
} from './args.js'
import { compactWait, extractFailure, extractPendingContext } from '../format.js'

const ALLOWED_KEYS = ['session_id', 'session_ids', 'after_seq', 'after_cursors', 'timeout_ms', 'max_chars']
const DEFAULT_TIMEOUT_MS = 45_000
const MAX_TIMEOUT_MS = 120_000

/**
 * @param {any} controller
 * @returns {import('../protocol.js').ToolDefinition}
 */
export function createWaitTool(controller) {
  return {
    name: 'dsh_wait',
    description: [
      'Wait for one session (session_id) or multiple sessions (session_ids) to become idle, need human input, or reach a timeout.',
      'Returns the newest assistant text (truncated), tool calls, token usage delta, pending_context, a structured failure diagnosis, and the cursor to pass to the next wait.',
      'reason="idle" means a turn finished; "input-required" means a human must answer in the dsh UI; "timeout" means work is still in progress.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Single target session id. Mutually exclusive with session_ids.',
        },
        session_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 16,
          description: 'Watch multiple sessions and return as soon as any becomes idle or needs input. Mutually exclusive with session_id.',
        },
        after_seq: {
          type: 'integer',
          minimum: 0,
          description: 'Single-session mode: only consider output after this cursor. Omit to use the current end.',
        },
        after_cursors: {
          type: 'object',
          additionalProperties: { type: 'integer', minimum: 0 },
          description: 'Multi-session mode: per-session cursor map (session_id -> after_seq).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 120000,
          description: 'Maximum wait in milliseconds (default 45000).',
        },
        max_chars: {
          type: 'integer',
          minimum: 100,
          maximum: 200000,
          description: 'Character budget for the latest assistant text (default 4000).',
        },
      },
      additionalProperties: false,
    },

    async handler(input, context) {
      const args = argumentsOf(input)
      assertAllowedKeys(args, ALLOWED_KEYS)

      const sessionId = readString(args, 'session_id', { maxLength: 512 })
      const sessionIds = readStringArray(args, 'session_ids', {
        minItems: 1,
        maxItems: 16,
        maxItemLength: 512,
        deduplicate: true,
      })

      if (sessionId !== undefined && sessionIds !== undefined) {
        throw invalidArgument('"session_id" and "session_ids" are mutually exclusive')
      }
      if (sessionId === undefined && sessionIds === undefined) {
        throw invalidArgument('either "session_id" or "session_ids" is required')
      }

      const afterSeq = readInteger(args, 'after_seq', { min: 0 })
      const afterCursors = readIntegerMap(args, 'after_cursors', {
        min: 0,
        ...(sessionIds !== undefined ? { allowedKeys: new Set(sessionIds) } : {}),
      })

      if (sessionId !== undefined && afterCursors !== undefined) {
        throw invalidArgument('"after_cursors" can only be used with "session_ids"')
      }
      if (sessionIds !== undefined && afterSeq !== undefined) {
        throw invalidArgument('"after_seq" can only be used with "session_id"; use "after_cursors" for "session_ids"')
      }

      const timeoutMs = readInteger(args, 'timeout_ms', {
        defaultValue: DEFAULT_TIMEOUT_MS,
        min: 1000,
        max: MAX_TIMEOUT_MS,
      })
      const maxChars = readInteger(args, 'max_chars', {
        defaultValue: 4000,
        min: 100,
        max: 200_000,
      })

      const signal = signalOf(context)
      if (sessionIds !== undefined) {
        return waitAny(controller, signal, sessionIds, afterCursors ?? {}, { timeoutMs, maxChars })
      }

      /** @type {Record<string, unknown>} */
      const request = { sessionId, timeoutMs, maxMessages: 10 }
      if (afterSeq !== undefined) request.afterSeq = afterSeq

      const waited = await controller.wait(request, signal)
      const compact = compactWait(waited, { maxChars })
      await enrichWaitCompact(controller, signal, sessionId, compact)
      return {
        session_id: sessionId,
        timeout_ms: timeoutMs,
        ...compact,
      }
    },
  }
}

/**
 * Race `controller.wait` across multiple sessions until the first reaches a
 * decision point (`idle` or `input-required`), then cancel the remaining
 * listeners cleanly without affecting running agents.
 *
 * @param {any} controller
 * @param {AbortSignal} signal
 * @param {readonly string[]} sessionIds
 * @param {Record<string, number>} afterCursors
 * @param {{ timeoutMs: number, maxChars: number }} options
 * @returns {Promise<Record<string, unknown>>}
 */
async function waitAny(controller, signal, sessionIds, afterCursors, options) {
  const raceAbort = new AbortController()
  const waitSignal = AbortSignal.any([signal, raceAbort.signal])
  /** @type {Map<string, unknown>} */
  const timeoutResults = new Map()
  let settled = false

  /** @type {Promise<{ kind: 'triggered', sessionId: string, value: unknown } | { kind: 'timeout' }>} */
  let resolveRace
  /** @type {(error: unknown) => void} */
  let rejectRace
  const racePromise = new Promise((resolve, reject) => {
    resolveRace = resolve
    rejectRace = reject
  })

  const tasks = sessionIds.map((sessionId) => {
    /** @type {Record<string, unknown>} */
    const request = { sessionId, timeoutMs: options.timeoutMs, maxMessages: 10 }
    if (typeof afterCursors[sessionId] === 'number') request.afterSeq = afterCursors[sessionId]
    return Promise.resolve()
      .then(() => controller.wait(request, waitSignal))
      .then((value) => {
        if (settled) return
        const reason = isObject(value) && typeof value.reason === 'string' ? value.reason : 'timeout'
        if (reason !== 'timeout') {
          settled = true
          raceAbort.abort()
          resolveRace({ kind: 'triggered', sessionId, value })
          return
        }
        timeoutResults.set(sessionId, value)
        if (timeoutResults.size === sessionIds.length) {
          settled = true
          resolveRace({ kind: 'timeout' })
        }
      })
      .catch((error) => {
        if (settled || raceAbort.signal.aborted) return
        settled = true
        raceAbort.abort()
        rejectRace(error)
      })
  })

  let outcome
  try {
    outcome = await racePromise
  } finally {
    raceAbort.abort()
    await Promise.allSettled(tasks)
  }

  if (outcome.kind === 'triggered') {
    const compact = compactWait(outcome.value, { maxChars: options.maxChars })
    await enrichWaitCompact(controller, signal, outcome.sessionId, compact)
    const others = await readSiblingStates(
      controller,
      signal,
      sessionIds.filter((id) => id !== outcome.sessionId),
    )
    return {
      mode: 'any',
      timeout_ms: options.timeoutMs,
      reason: compact.reason,
      triggered_session_id: outcome.sessionId,
      triggered: {
        session_id: outcome.sessionId,
        ...compact,
      },
      others,
    }
  }

  const perSessionMaxChars = Math.min(options.maxChars, 1000)
  const sessions = sessionIds.map((sessionId) => {
    const compact = compactWait(timeoutResults.get(sessionId), { maxChars: perSessionMaxChars })
    return {
      session_id: sessionId,
      cursor: compact.cursor,
      active: compact.active,
      running: compact.running,
      pending_input: compact.pending_input,
      queue_length: compact.queue_length,
      latest_seq: compact.latest_seq,
      latest_reply_kind: compact.latest_reply_kind,
      latest_text: compact.latest_text,
    }
  })
  return {
    mode: 'any',
    timeout_ms: options.timeoutMs,
    reason: 'timeout',
    triggered_session_id: null,
    triggered: null,
    sessions,
  }
}

/**
 * @param {any} controller
 * @param {AbortSignal} signal
 * @param {readonly string[]} sessionIds
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function readSiblingStates(controller, signal, sessionIds) {
  if (sessionIds.length === 0 || typeof controller.state !== 'function') return []
  return Promise.all(sessionIds.map(async (sessionId) => {
    try {
      const state = await controller.state({ sessionId }, signal)
      const running = isObject(state) && state.running === true
      const pendingInput = isObject(state) && Array.isArray(state.pendingInput) ? state.pendingInput : []
      return {
        session_id: sessionId,
        active: isObject(state) && state.active === true,
        running,
        cursor: isObject(state) && typeof state.cursor === 'number' ? state.cursor : null,
        pending_input: pendingInput,
        ready: !running || pendingInput.length > 0,
      }
    } catch {
      return {
        session_id: sessionId,
        active: false,
        running: false,
        cursor: null,
        pending_input: [],
        ready: false,
      }
    }
  }))
}

/**
 * Wait output only carries assistant messages, so an idle or input-required
 * turn may need one events read to expose a terminal failure or the pending
 * tool call that triggered approval.
 *
 * @param {any} controller
 * @param {AbortSignal} signal
 * @param {string} sessionId
 * @param {Record<string, unknown>} compact
 * @returns {Promise<void>}
 */
async function enrichWaitCompact(controller, signal, sessionId, compact) {
  const needsFailure = compact.failure === null && compact.reason === 'idle'
  const needsPending = compact.reason === 'input-required'
    && compact.pending_context === null
    && Array.isArray(compact.pending_input)
    && compact.pending_input.length > 0
  if ((!needsFailure && !needsPending) || typeof controller.events !== 'function') return

  /** @type {Record<string, unknown>} */
  const request = { address: { kind: 'session', sessionId }, maxMessages: 20 }
  if (typeof compact.cursor === 'number') request.beforeSeq = compact.cursor + 1
  try {
    const page = await controller.events(request, signal)
    const records = isObject(page) && Array.isArray(page.records) ? page.records : []
    if (needsFailure) compact.failure = extractFailure(records)
    if (needsPending) {
      compact.pending_context = extractPendingContext(records, /** @type {unknown[]} */ (compact.pending_input))
    }
  } catch {
    // Non-fatal enrichment failure; keep the primary wait summary.
  }
}
