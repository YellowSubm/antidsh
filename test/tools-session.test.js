import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSessionTool } from '../src/tools/session.js'

function makeController(overrides = {}) {
  const calls = []
  const controller = {
    async list(request, signal) {
      calls.push(['list', request, signal])
      return overrides.list ?? { items: [] }
    },
    async search(request, signal) {
      calls.push(['search', request, signal])
      return overrides.search ?? { items: [], hasMore: false }
    },
    async create(request) {
      calls.push(['create', request])
      return overrides.create ?? { sessionId: 'created-1' }
    },
    async rename(request) {
      calls.push(['rename', request])
      return overrides.rename ?? { title: request.title, seq: 7 }
    },
    async fork(request) {
      calls.push(['fork', request])
      return overrides.fork ?? { sessionId: 'fork-1' }
    },
  }
  return { controller, calls }
}

const summaries = [
  {
    sessionId: 's-old',
    updatedAt: 1_000,
    running: false,
    agentAvailable: true,
    cwd: 'F:/work/old',
    projections: { kind: 'cached', asOfSeq: 4, values: { title: 'Old session' } },
  },
  {
    sessionId: 's-new',
    updatedAt: 2_000,
    running: true,
    agentAvailable: true,
    projections: { kind: 'cached', asOfSeq: 9, values: { title: 'New session' } },
  },
]

test('dsh_session list maps projections and sorts by updatedAt descending', async () => {
  const { controller, calls } = makeController({ list: { items: summaries } })
  const tool = createSessionTool(controller)
  const result = await tool.handler({ action: 'list' })
  assert.deepEqual(result.map((row) => row.session_id), ['s-new', 's-old'])
  assert.equal(result[0].title, 'New session')
  assert.equal(result[0].last_seq, 9)
  assert.equal(result[0].updated_at, new Date(2_000).toISOString())
  assert.equal(result[1].cwd, 'F:/work/old')
  assert.equal(calls[0][0], 'list')
})

test('dsh_session defaults a missing action to list', async () => {
  const { controller, calls } = makeController({ list: { items: summaries } })
  const tool = createSessionTool(controller)
  const result = await tool.handler({})

  assert.equal(result.length, 2)
  assert.equal(calls[0][0], 'list')
  assert.equal((tool.inputSchema.required ?? []).includes('action'), false)
})

test('dsh_session list respects the limit and rejects out-of-range limits', async () => {
  const { controller } = makeController({ list: { items: summaries } })
  const tool = createSessionTool(controller)
  const result = await tool.handler({ action: 'list', limit: 1 })
  assert.equal(result.length, 1)
  assert.equal(result[0].session_id, 's-new')

  await assert.rejects(
    () => tool.handler({ action: 'list', limit: 51 }),
    (error) => error.code === -32602 && /at most 50/.test(error.message),
  )
})

test('dsh_session search requires a query and forwards it with the signal', async () => {
  const { controller, calls } = makeController({
    search: { items: [{ sessionId: 's1', snippet: 'needle' }], hasMore: true },
  })
  const tool = createSessionTool(controller)
  const signal = new AbortController().signal

  await assert.rejects(
    () => tool.handler({ action: 'search' }, { signal }),
    (error) => error.code === -32602 && /query/.test(error.message),
  )

  const result = await tool.handler({ action: 'search', query: ' needle ' }, { signal })
  assert.equal(result.query, 'needle')
  assert.equal(result.results[0].session_id, 's1')
  assert.equal(result.has_more, true)
  assert.equal(calls.at(-1)[2], signal)
})

test('dsh_session create validates cwd/workspace exclusivity and applies a title with rename', async () => {
  const { controller, calls } = makeController()
  const tool = createSessionTool(controller)

  await assert.rejects(
    () => tool.handler({ action: 'create', cwd: 'F:/work', workspace_id: 'ws1' }),
    (error) => error.code === -32602 && /mutually exclusive/.test(error.message),
  )
  await assert.rejects(
    () => tool.handler({ action: 'create', cwd: 'relative/path' }),
    (error) => error.code === -32602 && /absolute path/.test(error.message),
  )

  const result = await tool.handler({ action: 'create', cwd: 'F:/work', title: 'Named' })
  assert.equal(result.session_id, 'created-1')
  assert.equal(result.title, 'Named')
  assert.deepEqual(calls.map(([name]) => name), ['create', 'rename'])
  assert.deepEqual(calls[0][1], { cwd: 'F:/work' })
  assert.deepEqual(calls[1][1], { sessionId: 'created-1', title: 'Named' })
})

test('dsh_session rename and fork forward the required identifiers', async () => {
  const { controller, calls } = makeController()
  const tool = createSessionTool(controller)

  const renamed = await tool.handler({ action: 'rename', session_id: 's1', title: 'New title' })
  assert.equal(renamed.title, 'New title')
  assert.equal(renamed.seq, 7)

  const forked = await tool.handler({ action: 'fork', session_id: 's1', at_seq: 12 })
  assert.equal(forked.session_id, 'fork-1')
  assert.equal(forked.parent_session_id, 's1')
  assert.equal(forked.at_seq, 12)
  assert.deepEqual(calls.at(-1)[1], { sessionId: 's1', atSeq: 12 })
})

test('dsh_session rejects unknown keys instead of ignoring them', async () => {
  const { controller } = makeController()
  const tool = createSessionTool(controller)
  await assert.rejects(
    () => tool.handler({ action: 'list', lmit: 3 }),
    (error) => error.code === -32602 && /unknown argument/.test(error.message),
  )
})

test('dsh_session list resolves workspace membership through the registry', async () => {
  const { controller } = makeController({ list: { items: summaries } })
  const registry = {
    list: () => [{ id: 'ws1', title: 'Alpha', path: 'F:/work', sessionIds: ['s-new'] }],
  }
  const tool = createSessionTool(controller, { workspaceRegistry: () => registry })
  const result = await tool.handler({ action: 'list' })

  assert.equal(result[0].workspace_id, 'ws1')
  assert.equal(result[0].workspace_title, 'Alpha')
  assert.equal(result[1].workspace_id, null)
  assert.equal(result[1].workspace_title, null)
})

test('dsh_session list degrades to null workspace fields without a registry', async () => {
  const { controller } = makeController({ list: { items: summaries } })
  const tool = createSessionTool(controller)
  const result = await tool.handler({ action: 'list' })

  assert.equal(result[0].workspace_id, null)
  assert.equal(result[0].workspace_title, null)
})

test('dsh_session create reuses an existing workspace for cwd', async () => {
  const { controller, calls } = makeController()
  const workspaceCalls = []
  const tool = createSessionTool(controller, {
    workspaceController: () => ({
      async create(request) {
        workspaceCalls.push(request)
        return {
          workspace: { workspaceId: 'ws1', title: 'Alpha', path: 'F:/work', sessionIds: ['s-old'] },
          created: false,
        }
      },
    }),
  })

  const result = await tool.handler({ action: 'create', cwd: 'F:/work' })
  assert.deepEqual(workspaceCalls, [{ path: 'F:/work' }])
  assert.deepEqual(calls[0][1], { workspaceId: 'ws1' })
  assert.equal(result.workspace_id, 'ws1')
  assert.equal(result.workspace_title, 'Alpha')
  assert.equal(result.workspace_created, false)
})

test('dsh_session create reports a newly created workspace', async () => {
  const { controller, calls } = makeController()
  const tool = createSessionTool(controller, {
    workspaceController: () => ({
      async create() {
        return {
          workspace: { workspaceId: 'ws-new', title: 'New', path: 'F:/work/fresh', sessionIds: [] },
          created: true,
        }
      },
    }),
  })

  const result = await tool.handler({ action: 'create', cwd: 'F:/work/fresh' })
  assert.deepEqual(calls[0][1], { workspaceId: 'ws-new' })
  assert.equal(result.workspace_id, 'ws-new')
  assert.equal(result.workspace_created, true)
})

test('dsh_session create falls back to cwd without workspace services', async () => {
  const { controller, calls } = makeController()
  const tool = createSessionTool(controller)
  const result = await tool.handler({ action: 'create', cwd: 'F:/work' })

  assert.deepEqual(calls[0][1], { cwd: 'F:/work' })
  assert.equal(result.workspace_id, null)
  assert.equal(result.workspace_title, null)
  assert.equal(result.workspace_created, false)
})

test('dsh_session create with an explicit workspace_id skips workspace resolution', async () => {
  const { controller, calls } = makeController()
  const workspaceCalls = []
  const tool = createSessionTool(controller, {
    workspaceController: () => ({
      async create(request) {
        workspaceCalls.push(request)
      },
    }),
  })

  const result = await tool.handler({ action: 'create', workspace_id: 'ws-explicit' })
  assert.equal(workspaceCalls.length, 0)
  assert.deepEqual(calls[0][1], { workspaceId: 'ws-explicit' })
  assert.equal(result.workspace_id, 'ws-explicit')
})

test('dsh_session workspaces lists registry entries read-only', async () => {
  const { controller } = makeController()
  const registry = {
    list: () => [{ id: 'ws1', title: 'Alpha', path: 'F:/work', sessionIds: ['a', 'b'] }],
  }
  const tool = createSessionTool(controller, { workspaceRegistry: () => registry })
  const result = await tool.handler({ action: 'workspaces' })

  assert.deepEqual(result.workspaces, [
    { workspace_id: 'ws1', title: 'Alpha', path: 'F:/work', session_count: 2 },
  ])
  assert.equal(result.count, 1)
})

test('dsh_session workspaces degrades to an empty list without a registry', async () => {
  const { controller } = makeController()
  const tool = createSessionTool(controller)
  const result = await tool.handler({ action: 'workspaces' })

  assert.deepEqual(result, { workspaces: [], count: 0 })
})

test('dsh_session descriptions track the available Workspace capabilities', () => {
  const { controller } = makeController()
  const plain = createSessionTool(controller)
  assert.match(plain.description, /creates the session directly in that directory/)
  assert.match(plain.description, /Workspace listing is unavailable/)
  assert.doesNotMatch(plain.description, /binds the session to the Workspace/)

  const bound = createSessionTool(controller, { workspaceController: () => ({ async create() {} }) })
  assert.match(bound.description, /binds the session to the Workspace/)
  assert.match(bound.description, /Workspace listing is unavailable/)

  const full = createSessionTool(controller, {
    workspaceController: () => ({ async create() {} }),
    workspaceRegistry: () => ({ list: () => [] }),
  })
  assert.match(full.description, /action="workspaces" lists/)
})

test('dsh_session description reflects Workspace services that start later', () => {
  const { controller } = makeController()
  let workspaceController
  let workspaceRegistry
  const tool = createSessionTool(controller, {
    workspaceController: () => workspaceController,
    workspaceRegistry: () => workspaceRegistry,
  })
  assert.match(tool.description, /creates the session directly in that directory/)
  assert.match(tool.description, /Workspace listing is unavailable/)

  workspaceController = { async create() {} }
  workspaceRegistry = { list: () => [] }

  assert.match(tool.description, /binds the session to the Workspace/)
  assert.match(tool.description, /action="workspaces" lists/)
  assert.doesNotMatch(tool.description, /Workspace listing is unavailable/)
})

test('dsh_session list filters by workspace_id and running_only and reports permission_preset and pending_input', async () => {
  const { controller } = makeController({
    list: {
      items: [
        {
          sessionId: 's-1',
          updatedAt: 3_000,
          running: true,
          agentAvailable: true,
          cwd: 'F:/repo',
          projections: { kind: 'cached', asOfSeq: 12, values: { title: 'One', permissions: { currentValue: 'auto' } } },
        },
        {
          sessionId: 's-2',
          updatedAt: 2_000,
          running: false,
          agentAvailable: true,
          cwd: 'F:/repo',
          projections: { kind: 'cached', asOfSeq: 8, values: { title: 'Two', permissions: { currentValue: 'workspace-write' } } },
        },
        {
          sessionId: 's-3',
          updatedAt: 1_000,
          running: true,
          agentAvailable: true,
          cwd: 'F:/other',
          projections: { kind: 'cached', asOfSeq: 4, values: { title: 'Three' } },
        },
      ],
    },
  })
  controller.state = async ({ sessionId }) => ({
    cursor: 12,
    active: true,
    running: true,
    pendingInput: sessionId === 's-1' ? ['approval'] : [],
  })

  const registry = {
    list: () => [
      { id: 'ws-main', title: 'Main', path: 'F:/repo', sessionIds: ['s-1', 's-2'] },
      { id: 'ws-other', title: 'Other', path: 'F:/other', sessionIds: ['s-3'] },
    ],
  }

  const tool = createSessionTool(controller, { workspaceRegistry: () => registry })
  const rows = await tool.handler({ action: 'list', workspace_id: 'ws-main', running_only: true })

  assert.equal(rows.length, 1)
  assert.equal(rows[0].session_id, 's-1')
  assert.equal(rows[0].permission_preset, 'auto')
  assert.deepEqual(rows[0].pending_input, ['approval'])
})

test('dsh_session create with workspace_id populates workspace_title and cwd, and warns on nested worktree cwd', async () => {
  const { controller } = makeController()
  const registry = {
    list: () => [{ id: 'ws-main', title: 'MainRepo', path: 'F:/app/repo', sessionIds: [] }],
  }
  const toolWithRegistry = createSessionTool(controller, {
    workspaceRegistry: () => registry,
    workspaceController: () => ({
      async create(request) {
        return {
          workspace: { workspaceId: 'ws-nested', title: 'worktree-1', path: request.path, sessionIds: [] },
          created: true,
        }
      },
    }),
  })

  const byWs = await toolWithRegistry.handler({ action: 'create', workspace_id: 'ws-main' })
  assert.equal(byWs.workspace_id, 'ws-main')
  assert.equal(byWs.workspace_title, 'MainRepo')
  assert.equal(byWs.cwd, 'F:/app/repo')

  const nested = await toolWithRegistry.handler({ action: 'create', cwd: 'F:/app/repo/.worktree-1' })
  assert.equal(nested.workspace_created, true)
  assert.equal(nested.suggested_workspace_id, 'ws-main')
  assert.equal(nested.suggested_workspace_title, 'MainRepo')
  assert.match(nested.warning, /workspace_id="ws-main"/)
})

test('dsh_session supports catalog, create with auto preset/model, and configure on existing sessions', async () => {
  const { controller, calls } = makeController()
  const presetCalls = []
  controller.resolveAgent = async (sessionId) => {
    calls.push(['resolveAgent', sessionId])
    return { agent: { id: sessionId } }
  }
  controller.modelCatalog = async () => ({
    defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
    groups: [
      {
        id: 'deepseek-account',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: ['low', 'max'], defaultEffort: 'max' } }],
      },
    ],
  })
  controller.selectModel = async (req) => {
    calls.push(['selectModel', req])
    return { selected: { provider: req.provider, model: req.model, ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}) } }
  }

  const permissionPresets = {
    names: ['workspace-write', 'danger-full-access', 'auto'],
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [
        { value: 'workspace-write', name: 'Workspace Write' },
        { value: 'auto', name: 'Auto' },
      ],
    }),
    setPreset: (req) => {
      presetCalls.push(req)
      return { currentValue: req.preset }
    },
  }

  const tool = createSessionTool(controller, { permissionPresets: () => permissionPresets })
  assert.match(tool.description, /"auto" \(Auto Review\)/)

  const cat = await tool.handler({ action: 'catalog' })
  assert.equal(cat.permissions.auto_available, true)
  assert.equal(cat.permissions.default_preset, 'workspace-write')
  assert.equal(cat.models.groups[0].models[0].id, 'deepseek-flash')

  const created = await tool.handler({
    action: 'create',
    cwd: 'F:/work',
    permission_preset: 'auto',
    model: 'deepseek-flash',
    reasoning_effort: 'high',
  })
  assert.equal(created.permission_preset, 'auto')
  assert.deepEqual(created.model, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
  assert.deepEqual(presetCalls[0], { sessionId: 'created-1', preset: 'auto' })

  const configured = await tool.handler({
    action: 'configure',
    session_id: 's-existing',
    permission_preset: 'auto',
  })
  assert.equal(configured.permission_preset, 'auto')
  assert.ok(calls.some(([name, id]) => name === 'resolveAgent' && id === 's-existing'))
  assert.deepEqual(presetCalls[1], { sessionId: 's-existing', preset: 'auto' })

  await assert.rejects(
    () => tool.handler({ action: 'configure', session_id: 's-existing' }),
    (error) => error.code === -32602 && /requires "permission_preset" and\/or "model"/.test(error.message),
  )
  await assert.rejects(
    () => tool.handler({ action: 'create', cwd: 'F:/work', provider: 'deepseek-account' }),
    (error) => error.code === -32602 && /"model" is required/.test(error.message),
  )
})

test('dsh_session falls back to permissionPresets.set(session, preset) when setPreset is absent', async () => {
  const liveSession = { id: 's-legacy' }
  const fallbackSession = { id: 's-registry' }
  const setCalls = []
  let activePreset = 'workspace-write'

  const { controller } = makeController()
  controller.resolveAgent = async (sessionId) => (
    sessionId === 's-legacy' ? { agent: { session: liveSession } } : {}
  )

  const permissionPresets = {
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [
        { value: 'workspace-write', name: 'Workspace Write' },
        { value: 'auto', name: 'Auto' },
      ],
    }),
    set: (session, preset) => {
      setCalls.push([session, preset])
      activePreset = preset
    },
    current: () => activePreset,
  }
  const sessions = {
    get: (id) => (id === 's-registry' ? fallbackSession : undefined),
  }

  const tool = createSessionTool(controller, {
    permissionPresets: () => permissionPresets,
    sessions: () => sessions,
  })
  assert.match(tool.description, /"auto" \(Auto Review\)/)

  const res1 = await tool.handler({
    action: 'configure',
    session_id: 's-legacy',
    permission_preset: 'auto',
  })
  assert.equal(res1.permission_preset, 'auto')
  assert.equal(setCalls[0][0], liveSession)
  assert.equal(setCalls[0][1], 'auto')

  const res2 = await tool.handler({
    action: 'configure',
    session_id: 's-registry',
    permission_preset: 'workspace-write',
  })
  assert.equal(res2.permission_preset, 'workspace-write')
  assert.equal(setCalls[1][0], fallbackSession)
  assert.equal(setCalls[1][1], 'workspace-write')
})
