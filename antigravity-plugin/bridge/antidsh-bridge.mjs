#!/usr/bin/env node
/**
 * Zero-config stdio-to-Streamable-HTTP MCP bridge for Antigravity -> dsh.
 *
 * Standalone (Node >= 20 built-ins only) so it can be copied directly inside
 * `~/.gemini/config/plugins/antidsh/bridge/antidsh-bridge.mjs`.
 *
 * On every request, the bridge reads `<DSH_HOME>/antidsh-runtime.json` written
 * by `dsh-antidsh-mcp` inside `dsh Desktop` / `dsh web`, validates that the
 * target is a loopback URL, and forwards the JSON-RPC 2.0 request over HTTP
 * with the persisted Bearer token.
 *
 * - Survives `dsh Desktop` restarts and OS-assigned random port changes with
 *   zero configuration edits or Antigravity restarts.
 * - Keeps Antigravity healthy even when `dsh Desktop` is closed at boot by
 *   serving fallback `initialize`, `ping`, and `tools/list` responses and
 *   reporting a clear actionable tool error on `tools/call`.
 * - Declares `tools.listChanged` and notifies the host when `dsh` comes online
 *   or restarts so cached tool schemas refresh automatically.
 * - Propagates MCP `notifications/cancelled` to abort in-flight HTTP calls
 *   (e.g. a long `dsh_wait`).
 */

import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const PROTOCOL_VERSION = '2025-03-26'
export const BRIDGE_SERVER_INFO = Object.freeze({
  name: 'dsh-antidsh-mcp',
  version: '0.3.0',
})

export const FALLBACK_INSTRUCTIONS = [
  'Reuse a live session with dsh_session(list) before creating one; check dsh_session(catalog) and use create/configure for model or permission_preset (including auto).',
  'dsh_send queues or steers work, dsh_wait watches one or multiple sessions (session_ids) for idle or input-required,',
  'dsh_inspect reads incremental summaries (after_seq), events, or git diffs progressively, and dsh_control cancels, continues, or edits the queue.',
  'If a wait reports input-required, check pending_context and ask the human to respond in the dsh UI.',
].join(' ')

/**
 * Fallback tool definitions used only when `dsh Desktop` / `dsh web` is not
 * yet running during Antigravity startup. Once `dsh` is running, live
 * `tools/list` responses from `dsh-antidsh-mcp` take precedence.
 */
export const FALLBACK_TOOLS = Object.freeze([
  {
    name: 'dsh_session',
    description: 'List, search, create, configure, rename, or fork dsh sessions, inspect model/permission catalogs, and list registered Workspaces. Call action="list" first and reuse a running or recent session instead of creating a duplicate.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'create', 'configure', 'catalog', 'workspaces', 'rename', 'fork'], description: 'list (default) | search | create | configure | catalog | workspaces | rename | fork' },
        query: { type: 'string', description: 'Required for action="search"; matched against session content.' },
        cwd: { type: 'string', description: 'Absolute working directory for action="create". Mutually exclusive with workspace_id.' },
        workspace_id: { type: 'string', description: 'Filter for action="list", or target Workspace for action="create" (mutually exclusive with cwd).' },
        running_only: { type: 'boolean', description: 'Optional filter for action="list": return only currently running sessions.' },
        title: { type: 'string', description: 'Optional title for action="create" (applied with a follow-up rename), or the new title for action="rename".' },
        session_id: { type: 'string', description: 'Target session for configure, rename, or fork.' },
        permission_preset: { type: 'string', description: 'Permission preset for create or configure (e.g. "auto", "workspace-write", "danger-full-access").' },
        provider: { type: 'string', description: 'Optional model provider id for create or configure (inferred from catalog if unique for model).' },
        model: { type: 'string', description: 'Model id for create or configure.' },
        reasoning_effort: { type: 'string', description: 'Optional reasoning effort level when setting model.' },
        at_seq: { type: 'integer', minimum: 0, description: 'Fork cut: fork after this event sequence. Omit to fork at the current end.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum rows for list/search (default 20, max 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_send',
    description: 'Send a prompt to an existing dsh session. mode="queue" adds it to the input queue; mode="steer" redirects the running turn.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id from dsh_session(list).' },
        prompt: { type: 'string', description: 'Prompt text; must not be blank.' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) or steer (interrupt the current turn).' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000, description: '0 returns immediately (default); 1000..25000 waits briefly for a snapshot.' },
      },
      required: ['session_id', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_wait',
    description: 'Wait for one session (session_id) or multiple sessions (session_ids) to become idle, need human input, or reach a timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Single target session id. Mutually exclusive with session_ids.' },
        session_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16, description: 'Watch multiple sessions and return as soon as any becomes idle or needs input. Mutually exclusive with session_id.' },
        after_seq: { type: 'integer', minimum: 0, description: 'Single-session mode: only consider output after this cursor. Omit to use the current end.' },
        after_cursors: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 }, description: 'Multi-session mode: per-session cursor map (session_id -> after_seq).' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Maximum wait in milliseconds (default 45000).' },
        max_chars: { type: 'integer', minimum: 100, maximum: 200000, description: 'Character budget for the latest assistant text (default 4000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_inspect',
    description: 'Inspect a dsh session without changing it: summary (state, model, permission_preset, pending_context, steps, usage, cache hit rate), events (paged with next_before_seq), or diff (read-only git status/diff).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id.' },
        view: { type: 'string', enum: ['summary', 'events', 'diff'], description: 'summary (default) | events | diff' },
        after_seq: { type: 'integer', minimum: 0, description: 'summary: only return recent_steps, latest_reply, and failure strictly after this sequence.' },
        before_seq: { type: 'integer', minimum: 0, description: 'events: page strictly before this sequence. Use next_before_seq from a previous call.' },
        through_seq: { type: 'integer', minimum: 0, description: 'events: inclusive cut-off sequence. Omit for the current end.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'events: number of events per page (default 12, max 50).' },
        path: { type: 'string', description: 'diff: repository-relative file path for a single-file diff.' },
        cwd: { type: 'string', description: 'diff: optional absolute directory override (useful when the session works in a git worktree).' },
        max_chars: { type: 'integer', minimum: 200, maximum: 50000, description: 'Character budget for text sections (default 6000).' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_control',
    description: 'Control a dsh session: cancel the running turn, continue after a pause, or edit/remove/steer a queued item.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id.' },
        action: { type: 'string', enum: ['cancel', 'continue', 'queue_edit', 'queue_remove', 'queue_steer'], description: 'cancel | continue | queue_edit | queue_remove | queue_steer' },
        item_id: { type: 'string', description: 'Queued input item id, required for queue_edit, queue_remove, and queue_steer.' },
        text: { type: 'string', description: 'Replacement prompt text, required for queue_edit.' },
      },
      required: ['session_id', 'action'],
      additionalProperties: false,
    },
  },
])

const DEFAULT_FETCH_TIMEOUT_MS = 170_000
const IPV4_LOOPBACK = /^127\./

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveRuntimeFile(env = process.env) {
  const override = typeof env?.ANTIDSH_RUNTIME_FILE === 'string' ? env.ANTIDSH_RUNTIME_FILE.trim() : ''
  if (override.length > 0) return override
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(dshHome, 'antidsh-runtime.json')
}

/**
 * Verify that an endpoint URL uses HTTP(S) on a loopback address so the bridge
 * never sends local Bearer tokens to a remote host.
 *
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return false
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const bare = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (bare === 'localhost') return true
  const family = isIP(bare)
  if (family === 4) return IPV4_LOOPBACK.test(bare)
  if (family === 6) {
    if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true
    if (bare.startsWith('::ffff:')) {
      const mapped = bare.slice('::ffff:'.length)
      return isIP(mapped) === 4 && IPV4_LOOPBACK.test(mapped)
    }
  }
  return false
}

/**
 * Resolve the live dsh MCP endpoint from explicit env overrides or the
 * runtime discovery file written by `dsh-antidsh-mcp`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: true, url: string, token: string | null, pid: number | null, source: 'env' | 'runtime-file', filePath?: string } | { ok: false, reason: string, filePath: string }}
 */
export function readRuntime(env = process.env) {
  const envUrl = typeof env?.ANTIDSH_MCP_URL === 'string' ? env.ANTIDSH_MCP_URL.trim() : ''
  const filePath = resolveRuntimeFile(env)
  if (envUrl.length > 0) {
    if (!isLoopbackUrl(envUrl)) {
      return { ok: false, reason: `ANTIDSH_MCP_URL must be a loopback http(s) URL (got "${envUrl}")`, filePath }
    }
    const envToken = typeof env?.ANTIDSH_MCP_TOKEN === 'string' && env.ANTIDSH_MCP_TOKEN.trim().length > 0
      ? env.ANTIDSH_MCP_TOKEN.trim()
      : null
    return { ok: true, url: envUrl, token: envToken, pid: null, source: 'env' }
  }

  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        reason: `Runtime discovery file not found at ${filePath}. Open dsh Desktop (or dsh web) with dsh-antidsh-mcp v0.2+ enabled.`,
        filePath,
      }
    }
    return {
      ok: false,
      code: typeof error?.code === 'string' ? error.code : undefined,
      reason: `Could not read runtime discovery file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
    }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `Runtime discovery file ${filePath} is not valid JSON.`, filePath }
  }

  if (!isLoopbackUrl(parsed?.url)) {
    return {
      ok: false,
      reason: `Runtime discovery file ${filePath} contains an invalid or non-loopback endpoint URL.`,
      filePath,
    }
  }

  const token = typeof parsed.token === 'string' && parsed.token.trim().length > 0
    ? parsed.token.trim()
    : null
  const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) ? parsed.pid : null
  return { ok: true, url: parsed.url, token, pid, source: 'runtime-file', filePath }
}

/**
 * Create a testable JSON-RPC message handler that bridges MCP messages to the
 * live dsh HTTP endpoint.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   onNotify?: (notification: Record<string, unknown>) => void,
 * }} [options]
 */
export function createBridgeHandler(options = {}) {
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const onNotify = typeof options.onNotify === 'function' ? options.onNotify : null
  /** @type {Map<string | number, AbortController>} */
  const inFlight = new Map()
  let servedFallbackTools = false
  /** @type {string | null} */
  let lastRuntimeKey = null

  function emitToolsListChanged() {
    onNotify?.({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  }

  function recordLiveRuntime(rt, forceNotifyIfFallback) {
    const runtimeKey = `${rt.url}|${rt.pid ?? ''}`
    const switched = lastRuntimeKey !== null && lastRuntimeKey !== runtimeKey
    if ((forceNotifyIfFallback && servedFallbackTools) || switched) {
      servedFallbackTools = false
      lastRuntimeKey = runtimeKey
      emitToolsListChanged()
      return true
    }
    lastRuntimeKey = runtimeKey
    if (forceNotifyIfFallback) servedFallbackTools = false
    return false
  }

  function checkOnlineTransition() {
    const rt = readRuntime(env)
    if (!rt.ok) return false
    return recordLiveRuntime(rt, true)
  }

  /**
   * @param {unknown} message
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async function handleMessage(message) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Message must be a JSON-RPC 2.0 object' },
      }
    }

    const method = typeof message.method === 'string' ? message.method : ''
    const hasId = message.id !== undefined && message.id !== null

    if (method === 'notifications/cancelled') {
      const targetId = message.params?.requestId
      if (targetId !== undefined && inFlight.has(targetId)) {
        inFlight.get(targetId).abort()
        inFlight.delete(targetId)
      }
      return null
    }

    if (method.startsWith('notifications/') || !hasId) {
      const rt = readRuntime(env)
      if (rt.ok) {
        try {
          await postJsonRpc(rt, message, { fetchImpl, timeoutMs: 5_000 })
        } catch {
          // Ignore notification delivery errors when dsh is offline.
        }
      }
      return null
    }

    const id = message.id
    const rt = readRuntime(env)

    if (!rt.ok) {
      if (method === 'tools/list') servedFallbackTools = true
      return offlineFallback(id, method, rt.reason)
    }

    const controller = new AbortController()
    inFlight.set(id, controller)
    try {
      const response = await postJsonRpc(rt, message, {
        fetchImpl,
        timeoutMs,
        signal: controller.signal,
      })
      if (response.status === 202) return null
      if (response.status === 401 || response.status === 503) {
        const detail = await safeReadText(response)
        return toolOrRpcError(id, method, `dsh-antidsh-mcp rejected authentication (HTTP ${response.status}). Restart dsh Desktop to refresh ${rt.filePath ?? 'runtime file'}. ${detail}`.trim())
      }
      const text = await response.text()
      if (text.trim().length === 0) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: `Empty HTTP ${response.status} response from dsh MCP endpoint` },
        }
      }
      const parsed = JSON.parse(text)
      if (method === 'initialize' && parsed?.result && typeof parsed.result === 'object') {
        parsed.result.capabilities = {
          ...(parsed.result.capabilities ?? {}),
          tools: { ...(parsed.result.capabilities?.tools ?? {}), listChanged: true },
        }
      }
      if (method === 'tools/list') {
        servedFallbackTools = false
        lastRuntimeKey = `${rt.url}|${rt.pid ?? ''}`
      } else {
        recordLiveRuntime(rt, true)
      }
      return parsed
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32800, message: 'Request cancelled' },
        }
      }
      const reason = `Cannot reach dsh at ${rt.url} (${error instanceof Error ? error.message : String(error)}). Open or restart dsh Desktop (with dsh-antidsh-mcp v0.2+ enabled) and retry.`
      if (method === 'tools/list') servedFallbackTools = true
      return offlineFallback(id, method, reason)
    } finally {
      inFlight.delete(id)
    }
  }

  function abortAll() {
    for (const controller of inFlight.values()) controller.abort()
    inFlight.clear()
  }

  return { handleMessage, abortAll, checkOnlineTransition }
}

/**
 * @param {{ url: string, token: string | null }} runtime
 * @param {unknown} payload
 * @param {{ fetchImpl: typeof fetch, timeoutMs: number, signal?: AbortSignal }} options
 * @returns {Promise<Response>}
 */
async function postJsonRpc(runtime, payload, options) {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal !== undefined
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal

  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    'accept': 'application/json',
    'mcp-protocol-version': PROTOCOL_VERSION,
  }
  if (runtime.token !== null) {
    headers.authorization = `Bearer ${runtime.token}`
  }

  return options.fetchImpl(runtime.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  })
}

/**
 * Keep Antigravity's MCP session alive even if dsh Desktop is not open yet.
 *
 * @param {string | number} id
 * @param {string} method
 * @param {string} reason
 * @returns {Record<string, unknown>}
 */
function offlineFallback(id, method, reason) {
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: BRIDGE_SERVER_INFO,
        instructions: FALLBACK_INSTRUCTIONS,
      },
    }
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: FALLBACK_TOOLS } }
  }
  return toolOrRpcError(id, method, reason)
}

/**
 * @param {string | number} id
 * @param {string} method
 * @param {string} message
 * @returns {Record<string, unknown>}
 */
function toolOrRpcError(id, method, message) {
  if (method === 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: message }],
      },
    }
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32000, message },
  }
}

/**
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function safeReadText(response) {
  try {
    return (await response.text()).slice(0, 300)
  } catch {
    return ''
  }
}

function startStdioBridge() {
  const writeLine = (payload) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  const bridge = createBridgeHandler({ onNotify: writeLine })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const onlineMonitor = setInterval(() => {
    bridge.checkOnlineTransition()
  }, 5_000)
  onlineMonitor.unref()

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return

    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      writeLine({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }

    void bridge.handleMessage(message)
      .then((response) => {
        if (response !== null) writeLine(response)
      })
      .catch((error) => {
        process.stderr.write(`[antidsh-bridge] unexpected error: ${error instanceof Error ? error.message : String(error)}\n`)
        if (message?.id !== undefined && message?.id !== null) {
          writeLine({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: 'Bridge internal error' },
          })
        }
      })
  })

  const shutdown = () => {
    clearInterval(onlineMonitor)
    bridge.abortAll()
  }
  rl.once('close', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMain) {
  startStdioBridge()
}
