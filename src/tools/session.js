/**
 * `dsh_session` — discovery, lifecycle, and runtime configuration of live dsh sessions.
 *
 * Listing is deliberately the recommended first call: a warm session already
 * owns a working directory, prompt cache, and conversation state, so reusing it
 * is cheaper and more observable than creating a fresh one.
 */

import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path'

import { isObject } from '../protocol.js'
import {
  assertAllowedKeys,
  argumentsOf,
  invalidArgument,
  readBoolean,
  readEnum,
  readInteger,
  readOptionalString,
  readString,
  readText,
  signalOf,
} from './args.js'
import { toIso } from '../format.js'

const ACTIONS = ['list', 'search', 'create', 'configure', 'catalog', 'workspaces', 'rename', 'fork']

const ALLOWED_KEYS = [
  'action',
  'query',
  'cwd',
  'workspace_id',
  'title',
  'session_id',
  'at_seq',
  'limit',
  'running_only',
  'permission_preset',
  'provider',
  'model',
  'reasoning_effort',
]

/**
 * @param {{ list: Function, search: Function, create: Function, rename: Function, fork: Function, state?: Function, selectModel?: Function, modelCatalog?: Function, resolveAgent?: Function }} controller
 * @param {{ workspaceController?: () => any, workspaceRegistry?: () => any, permissionPresets?: () => any }} [services]
 * @returns {import('../protocol.js').ToolDefinition}
 */
export function createSessionTool(controller, services = {}) {
  return {
    name: 'dsh_session',
    get description() {
      return sessionDescription(services, controller)
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'list (default) | search | create | configure | catalog | workspaces | rename | fork',
        },
        query: {
          type: 'string',
          description: 'Required for action="search"; matched against session content.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory for action="create". Mutually exclusive with workspace_id.',
        },
        workspace_id: {
          type: 'string',
          description: 'Filter for action="list", or target Workspace for action="create" (mutually exclusive with cwd).',
        },
        running_only: {
          type: 'boolean',
          description: 'Optional filter for action="list": return only currently running sessions.',
        },
        title: {
          type: 'string',
          description: 'Optional title for action="create" (applied with a follow-up rename), or the new title for action="rename".',
        },
        session_id: {
          type: 'string',
          description: 'Target session for configure, rename, or fork.',
        },
        permission_preset: {
          type: 'string',
          description: 'Permission preset for create or configure (e.g. "auto", "workspace-write", "danger-full-access").',
        },
        provider: {
          type: 'string',
          description: 'Optional model provider id for create or configure (inferred from catalog if unique for model).',
        },
        model: {
          type: 'string',
          description: 'Model id for create or configure.',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Optional reasoning effort level when setting model.',
        },
        at_seq: {
          type: 'integer',
          minimum: 0,
          description: 'Fork cut: fork after this event sequence. Omit to fork at the current end.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum rows for list/search (default 20, max 50).',
        },
      },
      additionalProperties: false,
    },

    async handler(input, context) {
      const args = argumentsOf(input)
      assertAllowedKeys(args, ALLOWED_KEYS)
      const action = readEnum(args, 'action', ACTIONS, { defaultValue: 'list' })
      const signal = signalOf(context)
      const limit = readInteger(args, 'limit', { defaultValue: 20, min: 1, max: 50 })

      switch (action) {
        case 'list':
          return listSessions(controller, args, signal, limit, services)
        case 'search':
          return searchSessions(controller, args, signal, limit)
        case 'create':
          return createSession(controller, args, services)
        case 'configure':
          return configureSession(controller, args, services)
        case 'catalog':
          return catalogCapabilities(controller, services)
        case 'workspaces':
          return listWorkspaces(services)
        case 'rename':
          return renameSession(controller, args)
        case 'fork':
          return forkSession(controller, args)
        default:
          throw invalidArgument(`unsupported action "${String(action)}"`)
      }
    },
  }
}

/**
 * Optional Workspace and permission services can arrive after this plugin starts;
 * read them on every tools/list instead of freezing the description at construction.
 *
 * @param {{ workspaceController?: () => any, workspaceRegistry?: () => any, permissionPresets?: () => any }} services
 * @param {any} controller
 * @returns {string}
 */
function sessionDescription(services, controller) {
  const workspaceController = serviceOf(services.workspaceController)
  const workspaceRegistry = serviceOf(services.workspaceRegistry)
  const permissionPresets = serviceOf(services.permissionPresets)
  const canBind = isObject(workspaceController) && typeof workspaceController.create === 'function'
  const canList = isObject(workspaceRegistry) && typeof workspaceRegistry.list === 'function'
  const canConfigurePermissions = isObject(permissionPresets)
    && (typeof permissionPresets.setPreset === 'function' || typeof permissionPresets.set === 'function')
  const hasAutoPreset = canConfigurePermissions && (
    (Array.isArray(permissionPresets.names) && permissionPresets.names.includes('auto'))
    || (typeof permissionPresets.catalog === 'function'
      && Array.isArray(permissionPresets.catalog()?.options)
      && permissionPresets.catalog().options.some((opt) => opt?.value === 'auto'))
  )
  const canSelectModel = typeof controller?.selectModel === 'function'

  return [
    canList
      ? 'List, search, create, configure, rename, or fork dsh sessions, inspect model/permission catalogs, and list registered Workspaces.'
      : 'List, search, create, configure, rename, or fork dsh sessions, and inspect model/permission catalogs.',
    'Call action="list" first and reuse a running or recent session instead of creating a duplicate.',
    canBind
      ? 'action="create" with cwd binds the session to the Workspace for that directory.'
      : 'action="create" with cwd creates the session directly in that directory.',
    canList
      ? 'action="workspaces" lists Workspace id, title, path, and session count.'
      : 'Workspace listing is unavailable on this host.',
    canConfigurePermissions
      ? (hasAutoPreset
          ? 'permission_preset supports live presets including "auto" (Auto Review) in create and configure.'
          : 'permission_preset can be configured in create and configure.')
      : 'Permission preset configuration is unavailable on this host.',
    canSelectModel
      ? 'action="catalog" lists available permission presets and models.'
      : 'Model catalog selection is unavailable on this host.',
    'Every listed session_id can be used with dsh_send, dsh_wait, dsh_inspect, and dsh_control.',
  ].join(' ')
}

/**
 * @param {any} controller
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 * @param {number} limit
 * @param {{ workspaceRegistry?: () => any }} services
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function listSessions(controller, args, signal, limit, services) {
  const workspaceIdFilter = readOptionalString(args, 'workspace_id', { maxLength: 512 })
  const runningOnly = readBoolean(args, 'running_only', false)

  const value = await controller.list({}, signal)
  const items = isObject(value) && Array.isArray(value.items) ? value.items : []
  const index = workspaceIndex(serviceOf(services.workspaceRegistry))

  const mapped = items
    .map((item) => {
      const summary = isObject(item) ? item : {}
      const sessionId = typeof summary.sessionId === 'string' ? summary.sessionId : null
      const workspace = sessionId === null ? undefined : index.get(sessionId)
      return {
        session_id: sessionId,
        title: titleOf(summary) ?? null,
        cwd: typeof summary.cwd === 'string' ? summary.cwd : null,
        workspace_id: workspace?.workspaceId ?? null,
        workspace_title: workspace?.title ?? null,
        permission_preset: permissionPresetOf(summary),
        running: summary.running === true,
        agent_available: summary.agentAvailable === true,
        updated_at: toIso(summary.updatedAt),
        last_seq: lastSeqOf(summary),
        _updatedAt: typeof summary.updatedAt === 'number' ? summary.updatedAt : 0,
      }
    })
    .filter((row) => {
      if (workspaceIdFilter !== undefined && row.workspace_id !== workspaceIdFilter) return false
      if (runningOnly && !row.running) return false
      return true
    })
    .sort((left, right) => right._updatedAt - left._updatedAt)
    .slice(0, limit)
    .map(({ _updatedAt, ...row }) => row)

  if (typeof controller.state === 'function') {
    await Promise.all(mapped.map(async (row) => {
      if (!row.running || typeof row.session_id !== 'string') {
        row.pending_input = []
        return
      }
      try {
        const state = await controller.state({ sessionId: row.session_id }, signal)
        row.pending_input = isObject(state) && Array.isArray(state.pendingInput) ? state.pendingInput : []
      } catch {
        row.pending_input = []
      }
    }))
  }

  return mapped
}

/**
 * @param {any} controller
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 * @param {number} limit
 * @returns {Promise<Record<string, unknown>>}
 */
async function searchSessions(controller, args, signal, limit) {
  const query = readString(args, 'query', { required: true, maxLength: 2000 })
  const value = await controller.search({ query }, signal)
  const items = isObject(value) && Array.isArray(value.items) ? value.items : []
  const results = items
    .map((item) => {
      const result = isObject(item) ? item : {}
      return {
        session_id: typeof result.sessionId === 'string' ? result.sessionId : null,
        snippet: typeof result.snippet === 'string' ? result.snippet : '',
      }
    })
    .slice(0, limit)

  return {
    query,
    results,
    count: results.length,
    has_more: isObject(value) && value.hasMore === true,
  }
}

/**
 * @param {any} controller
 * @param {Record<string, unknown>} args
 * @param {{ workspaceController?: () => any, workspaceRegistry?: () => any, permissionPresets?: () => any }} services
 * @returns {Promise<Record<string, unknown>>}
 */
async function createSession(controller, args, services) {
  const cwd = readOptionalString(args, 'cwd', { maxLength: 4096 })
  const requestedWorkspaceId = readOptionalString(args, 'workspace_id', { maxLength: 512 })
  const title = readText(args, 'title', { maxLength: 500 })
  const config = readConfigInputs(args)

  if (cwd !== undefined && requestedWorkspaceId !== undefined) {
    throw invalidArgument('"cwd" and "workspace_id" are mutually exclusive')
  }
  if (cwd !== undefined && !isAbsolute(cwd) && !win32.isAbsolute(cwd)) {
    throw invalidArgument('"cwd" must be an absolute path')
  }

  const registry = serviceOf(services.workspaceRegistry)
  const existingWorkspaces = listRegistryWorkspaces(registry)

  let workspaceId = requestedWorkspaceId
  let workspaceTitle = null
  let resolvedCwd = cwd ?? null
  let workspaceCreated = false
  let nestedParent = null

  if (requestedWorkspaceId !== undefined) {
    const existing = existingWorkspaces.find((ws) => ws.id === requestedWorkspaceId)
    if (existing !== undefined) {
      workspaceTitle = typeof existing.title === 'string' ? existing.title : null
      resolvedCwd = typeof existing.path === 'string' ? existing.path : null
    }
  }

  if (cwd !== undefined) {
    nestedParent = detectNestedWorkspace(cwd, existingWorkspaces)
    const workspaceController = serviceOf(services.workspaceController)
    if (isObject(workspaceController) && typeof workspaceController.create === 'function') {
      const value = await workspaceController.create({ path: cwd })
      const workspace = isObject(value) && isObject(value.workspace) ? value.workspace : null
      if (workspace !== null && typeof workspace.workspaceId === 'string') {
        workspaceId = workspace.workspaceId
        workspaceTitle = typeof workspace.title === 'string' ? workspace.title : null
        workspaceCreated = value.created === true
      }
    }
  }

  /** @type {{ cwd?: string, workspaceId?: string }} */
  const request = {}
  if (workspaceId !== undefined) request.workspaceId = workspaceId
  else if (cwd !== undefined) request.cwd = cwd

  const created = await controller.create(request)
  const createdId = isObject(created) && typeof created.sessionId === 'string' ? created.sessionId : null
  if (createdId === null) throw new Error('session creation did not return a session id')

  let renamed = null
  if (title !== undefined) {
    const value = await controller.rename({ sessionId: createdId, title })
    renamed = isObject(value) && typeof value.title === 'string' ? value.title : title
  }

  const appliedPermission = config.permissionPreset !== undefined
    ? await applyPermissionPreset(controller, services, createdId, config.permissionPreset)
    : undefined
  const appliedModel = config.model !== undefined
    ? await applyModelSelection(controller, createdId, config)
    : undefined

  /** @type {Record<string, unknown>} */
  const response = {
    session_id: createdId,
    title: renamed,
    cwd: resolvedCwd,
    workspace_id: workspaceId ?? null,
    workspace_title: workspaceTitle,
    workspace_created: workspaceCreated,
    next: 'Send the first prompt with dsh_send(mode="queue"), then wait with dsh_wait.',
  }
  if (appliedPermission !== undefined) response.permission_preset = appliedPermission
  if (appliedModel !== undefined) response.model = appliedModel
  if (workspaceCreated && nestedParent !== null) {
    response.warning = `Created a separate Workspace for "${cwd}" inside existing Workspace "${nestedParent.title ?? nestedParent.id}". For parallel git worktrees, prefer creating the session with workspace_id="${nestedParent.id}" and specifying the worktree path in the prompt.`
    response.suggested_workspace_id = nestedParent.id
    response.suggested_workspace_title = nestedParent.title ?? null
  }
  return response
}

/**
 * @param {any} controller
 * @param {Record<string, unknown>} args
 * @param {{ permissionPresets?: () => any }} services
 * @returns {Promise<Record<string, unknown>>}
 */
async function configureSession(controller, args, services) {
  const sessionId = readString(args, 'session_id', { required: true, maxLength: 512 })
  const config = readConfigInputs(args)
  if (config.permissionPreset === undefined && config.model === undefined) {
    throw invalidArgument('action="configure" requires "permission_preset" and/or "model"')
  }

  const appliedPermission = config.permissionPreset !== undefined
    ? await applyPermissionPreset(controller, services, sessionId, config.permissionPreset)
    : undefined
  const appliedModel = config.model !== undefined
    ? await applyModelSelection(controller, sessionId, config)
    : undefined

  /** @type {Record<string, unknown>} */
  const result = { session_id: sessionId }
  if (appliedPermission !== undefined) result.permission_preset = appliedPermission
  if (appliedModel !== undefined) result.model = appliedModel
  return result
}

/**
 * @param {any} controller
 * @param {{ permissionPresets?: () => any }} services
 * @returns {Promise<Record<string, unknown>>}
 */
async function catalogCapabilities(controller, services) {
  const permissionPresets = serviceOf(services.permissionPresets)
  let permissions = {
    available: false,
    default_preset: null,
    auto_available: false,
    options: [],
  }
  if (isObject(permissionPresets) && typeof permissionPresets.catalog === 'function') {
    const raw = permissionPresets.catalog()
    const options = isObject(raw) && Array.isArray(raw.options)
      ? raw.options.map((opt) => ({
          value: opt.value,
          name: opt.name ?? opt.value,
          ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
        }))
      : []
    permissions = {
      available: true,
      default_preset: isObject(raw) && typeof raw.defaultPreset === 'string' ? raw.defaultPreset : null,
      auto_available: options.some((opt) => opt.value === 'auto'),
      options,
    }
  }

  let models = {
    available: false,
    default_selection: null,
    groups: [],
  }
  if (typeof controller?.modelCatalog === 'function') {
    try {
      const raw = await controller.modelCatalog()
      const groups = isObject(raw) && Array.isArray(raw.groups)
        ? raw.groups.map((group) => ({
            provider: group.id,
            name: group.name ?? group.id,
            models: Array.isArray(group.models)
              ? group.models.map((m) => ({
                  id: m.id,
                  name: m.name ?? m.id,
                  ...(m.reasoning?.efforts ? { reasoning_efforts: m.reasoning.efforts } : {}),
                  ...(m.reasoning?.defaultEffort ? { default_reasoning_effort: m.reasoning.defaultEffort } : {}),
                }))
              : [],
          }))
        : []
      models = {
        available: true,
        default_selection: isObject(raw) ? (raw.defaultSelection ?? null) : null,
        groups,
      }
    } catch {
      models = { available: false, default_selection: null, groups: [] }
    }
  }

  return { permissions, models }
}

/**
 * @param {Record<string, unknown>} args
 * @returns {{ permissionPreset: string | undefined, provider: string | undefined, model: string | undefined, reasoningEffort: string | undefined }}
 */
function readConfigInputs(args) {
  const permissionPreset = readOptionalString(args, 'permission_preset', { maxLength: 128 })
  const provider = readOptionalString(args, 'provider', { maxLength: 128 })
  const model = readOptionalString(args, 'model', { maxLength: 256 })
  const reasoningEffort = readOptionalString(args, 'reasoning_effort', { maxLength: 64 })
  if ((provider !== undefined || reasoningEffort !== undefined) && model === undefined) {
    throw invalidArgument('"model" is required when "provider" or "reasoning_effort" is specified')
  }
  return { permissionPreset, provider, model, reasoningEffort }
}

/**
 * @param {any} controller
 * @param {{ permissionPresets?: () => any }} services
 * @param {string} sessionId
 * @param {string} preset
 * @returns {Promise<string>}
 */
async function applyPermissionPreset(controller, services, sessionId, preset) {
  const permissionPresets = serviceOf(services.permissionPresets)
  const hasSetPreset = isObject(permissionPresets) && typeof permissionPresets.setPreset === 'function'
  const hasDirectSet = isObject(permissionPresets) && typeof permissionPresets.set === 'function'
  if (!hasSetPreset && !hasDirectSet) {
    throw new Error('Permission preset service is unavailable on this host')
  }
  let resolved = null
  if (typeof controller?.resolveAgent === 'function') {
    resolved = await controller.resolveAgent(sessionId)
    if (isObject(resolved) && resolved.error !== undefined) {
      throw resolved.error instanceof Error ? resolved.error : new Error(String(resolved.error?.message ?? 'Failed to attach session'))
    }
  }
  if (hasSetPreset) {
    const result = await permissionPresets.setPreset({ sessionId, preset })
    return isObject(result) && typeof result.currentValue === 'string' ? result.currentValue : preset
  }
  const sessions = serviceOf(services.sessions)
  const session = (isObject(resolved) && isObject(resolved.agent) ? resolved.agent.session : undefined)
    ?? (isObject(sessions) && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined)
  if (!isObject(session)) {
    throw new Error(`No live session "${sessionId}" available for permission preset switch`)
  }
  await permissionPresets.set(session, preset)
  if (typeof permissionPresets.current === 'function') {
    const current = permissionPresets.current(session)
    if (typeof current === 'string') return current
  }
  return preset
}

/**
 * @param {any} controller
 * @param {string} sessionId
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} config
 * @returns {Promise<Record<string, unknown>>}
 */
async function applyModelSelection(controller, sessionId, config) {
  if (typeof controller?.selectModel !== 'function') {
    throw new Error('Model selection is unavailable on this host')
  }
  let provider = config.provider
  if (provider === undefined) {
    if (typeof controller.modelCatalog !== 'function') {
      throw invalidArgument('"provider" is required when modelCatalog is unavailable')
    }
    const catalog = await controller.modelCatalog()
    const groups = isObject(catalog) && Array.isArray(catalog.groups) ? catalog.groups : []
    const matches = groups
      .filter((group) => Array.isArray(group.models) && group.models.some((m) => m.id === config.model))
      .map((group) => group.id)
    if (matches.length === 0) {
      throw invalidArgument(`model "${config.model}" was not found in modelCatalog; specify "provider" explicitly`)
    }
    if (matches.length > 1) {
      throw invalidArgument(`model "${config.model}" exists under multiple providers (${matches.join(', ')}); specify "provider" explicitly`)
    }
    provider = matches[0]
  }

  /** @type {Record<string, unknown>} */
  const request = { sessionId, provider, model: config.model }
  if (config.reasoningEffort !== undefined) request.reasoningEffort = config.reasoningEffort
  const value = await controller.selectModel(request)
  return isObject(value) && isObject(value.selected)
    ? value.selected
    : {
        provider,
        model: config.model,
        ...(config.reasoningEffort !== undefined ? { reasoningEffort: config.reasoningEffort } : {}),
      }
}

/**
 * @param {{ workspaceRegistry?: () => any }} services
 * @returns {{ workspaces: Array<Record<string, unknown>>, count: number }}
 */
function listWorkspaces(services) {
  const workspaces = listRegistryWorkspaces(serviceOf(services.workspaceRegistry))
  const rows = workspaces.map((workspace) => ({
    workspace_id: typeof workspace.id === 'string' ? workspace.id : null,
    title: typeof workspace.title === 'string' ? workspace.title : null,
    path: typeof workspace.path === 'string' ? workspace.path : null,
    session_count: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
  }))
  return { workspaces: rows, count: rows.length }
}

/**
 * @param {any} registry
 * @returns {Array<Record<string, any>>}
 */
function listRegistryWorkspaces(registry) {
  if (!isObject(registry) || typeof registry.list !== 'function') return []
  const workspaces = registry.list()
  return Array.isArray(workspaces) ? workspaces.filter((ws) => isObject(ws)) : []
}

/**
 * Detect whether `cwd` is a subdirectory of an existing Workspace or a linked
 * git worktree whose parent repo already belongs to an existing Workspace.
 *
 * @param {string} cwd
 * @param {readonly Record<string, any>[]} workspaces
 * @returns {{ id: string, title: string | null, path: string } | null}
 */
function detectNestedWorkspace(cwd, workspaces) {
  if (workspaces.length === 0) return null
  const normalizedCwd = normalizePathForCompare(cwd)
  const gitRoot = linkedWorktreeMainRoot(cwd)
  const normalizedGitRoot = gitRoot === null ? null : normalizePathForCompare(gitRoot)

  for (const workspace of workspaces) {
    if (typeof workspace.id !== 'string' || typeof workspace.path !== 'string') continue
    const wsNorm = normalizePathForCompare(workspace.path)
    if (wsNorm === normalizedCwd) return null
    if (normalizedCwd.startsWith(`${wsNorm}/`)) {
      return { id: workspace.id, title: typeof workspace.title === 'string' ? workspace.title : null, path: workspace.path }
    }
    if (normalizedGitRoot !== null && (normalizedGitRoot === wsNorm || normalizedGitRoot.startsWith(`${wsNorm}/`) || wsNorm.startsWith(`${normalizedGitRoot}/`))) {
      return { id: workspace.id, title: typeof workspace.title === 'string' ? workspace.title : null, path: workspace.path }
    }
  }
  return null
}

/**
 * @param {string} cwd
 * @returns {string | null}
 */
function linkedWorktreeMainRoot(cwd) {
  try {
    const dotGit = join(cwd, '.git')
    if (!statSync(dotGit).isFile()) return null
    const content = readFileSync(dotGit, 'utf8')
    const match = content.match(/^gitdir:\s*(.+)$/m)
    if (!match) return null
    const resolvedGitDir = resolve(cwd, match[1].trim())
    const normalized = resolvedGitDir.replaceAll('\\', '/')
    const marker = '/.git/worktrees/'
    const idx = normalized.toLowerCase().lastIndexOf(marker)
    if (idx <= 0) return null
    return dirname(dirname(normalized.slice(0, idx + '/.git'.length)))
  } catch {
    return null
  }
}

/**
 * @param {string} targetPath
 * @returns {string}
 */
function normalizePathForCompare(targetPath) {
  let normalized = targetPath.replaceAll('\\', '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

/**
 * @param {any} registry
 * @returns {Map<string, { workspaceId: string | null, title: string | null }>}
 */
function workspaceIndex(registry) {
  const index = new Map()
  for (const workspace of listRegistryWorkspaces(registry)) {
    if (!Array.isArray(workspace.sessionIds)) continue
    const entry = {
      workspaceId: typeof workspace.id === 'string' ? workspace.id : null,
      title: typeof workspace.title === 'string' ? workspace.title : null,
    }
    for (const sessionId of workspace.sessionIds) {
      if (typeof sessionId === 'string') index.set(sessionId, entry)
    }
  }
  return index
}

/**
 * @param {(() => any) | undefined} read
 * @returns {any}
 */
function serviceOf(read) {
  return typeof read === 'function' ? read() : undefined
}

/**
 * @param {any} controller
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
async function renameSession(controller, args) {
  const sessionId = readString(args, 'session_id', { required: true, maxLength: 512 })
  const title = readText(args, 'title', { required: true, maxLength: 500 })
  const value = await controller.rename({ sessionId, title })
  return {
    session_id: sessionId,
    title: isObject(value) && typeof value.title === 'string' ? value.title : title,
    seq: isObject(value) && typeof value.seq === 'number' ? value.seq : null,
  }
}

/**
 * @param {any} controller
 * @param {Record<string, unknown>} args
 * @returns {Promise<Record<string, unknown>>}
 */
async function forkSession(controller, args) {
  const sessionId = readString(args, 'session_id', { required: true, maxLength: 512 })
  const atSeq = readInteger(args, 'at_seq', { min: 0 })
  /** @type {{ sessionId: string, atSeq?: number }} */
  const request = { sessionId }
  if (atSeq !== undefined) request.atSeq = atSeq
  const value = await controller.fork(request)
  const forkedId = isObject(value) && typeof value.sessionId === 'string' ? value.sessionId : null
  return {
    session_id: forkedId,
    parent_session_id: sessionId,
    at_seq: atSeq ?? null,
  }
}

/**
 * @param {Record<string, unknown>} summary
 * @returns {string | undefined}
 */
function titleOf(summary) {
  const projections = summary.projections
  if (isObject(projections) && isObject(projections.values)) {
    const title = projections.values.title
    if (typeof title === 'string' && title.length > 0) return title
  }
  return undefined
}

/**
 * @param {Record<string, unknown>} summary
 * @returns {string | null}
 */
function permissionPresetOf(summary) {
  const projections = summary.projections
  if (isObject(projections) && isObject(projections.values) && isObject(projections.values.permissions)) {
    const value = projections.values.permissions.currentValue
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

/**
 * @param {Record<string, unknown>} summary
 * @returns {number | null}
 */
function lastSeqOf(summary) {
  if (isObject(summary.projections) && typeof summary.projections.asOfSeq === 'number') {
    return summary.projections.asOfSeq
  }
  return null
}
