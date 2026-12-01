import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BRIDGE_SERVER_INFO,
  FALLBACK_TOOLS,
} from '../antigravity-plugin/bridge/antidsh-bridge.mjs'
import { SERVER_INFO } from '../src/protocol.js'
import { createTools } from '../src/tools/index.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('version numbers stay consistent across package, protocol, plugin, and bridge', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const plugin = JSON.parse(readFileSync(join(ROOT, 'antigravity-plugin', 'plugin.json'), 'utf8'))

  assert.equal(pkg.version, '0.3.0')
  assert.equal(SERVER_INFO.version, pkg.version)
  assert.equal(BRIDGE_SERVER_INFO.version, pkg.version)
  assert.equal(plugin.version, pkg.version)
})

test('FALLBACK_TOOLS stays aligned with live createTools schemas', () => {
  const liveTools = createTools({})
  assert.deepEqual(
    FALLBACK_TOOLS.map((tool) => tool.name),
    liveTools.map((tool) => tool.name),
  )

  for (let index = 0; index < liveTools.length; index += 1) {
    const live = liveTools[index]
    const fallback = FALLBACK_TOOLS[index]
    assert.deepEqual(fallback.inputSchema.required ?? [], live.inputSchema.required ?? [])
    assert.deepEqual(
      Object.keys(fallback.inputSchema.properties).sort(),
      Object.keys(live.inputSchema.properties).sort(),
      `property mismatch on ${live.name}`,
    )

    for (const [propName, liveProp] of Object.entries(live.inputSchema.properties)) {
      const fbProp = fallback.inputSchema.properties[propName]
      assert.equal(fbProp.type, liveProp.type, `type mismatch on ${live.name}.${propName}`)
      if (liveProp.enum !== undefined) {
        assert.deepEqual(fbProp.enum, liveProp.enum, `enum mismatch on ${live.name}.${propName}`)
      }
    }
  }
})

test('only the packaged SKILL.md exists and watch shim is present', () => {
  assert.equal(existsSync(join(ROOT, 'skill', 'dsh-worker', 'SKILL.md')), false)
  assert.equal(existsSync(join(ROOT, 'antigravity-plugin', 'skills', 'dsh-worker', 'SKILL.md')), true)
  assert.equal(existsSync(join(ROOT, 'antigravity-plugin', 'bin', 'antidsh-watch.cmd')), true)
  assert.equal(existsSync(join(ROOT, 'antigravity-plugin', 'bridge', 'antidsh-watch.mjs')), true)
})
