import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../adapters/dsh/index.js'

// This test file runs in its own process: keep the real audit trail untouched.
process.env.DESK_PILOT_AUDIT_FILE = 'off'

function makeContext() {
  const tools = []
  const cleanups = []
  const ctx = {
    tools: { register: tool => { tools.push(tool); return () => { tools.pop() } } },
    effect: factory => { cleanups.push(factory()) },
  }
  return { ctx, tools, cleanups }
}

test('apply registers one desk tool and help/invalid requests stay local', async () => {
  const { ctx, tools, cleanups } = makeContext()
  apply(ctx)
  assert.equal(tools.length, 1)
  const tool = tools[0]
  assert.equal(tool.name, 'desk')
  assert.equal(tool.parameters.type, 'object')
  assert.equal(tool.parameters.properties.action.enum.includes('help'), true)

  const help = await tool.execute({ action: 'help' })
  assert.equal(help.ok, true)
  assert.equal(help.engine.version, null) // lazy: engine not started by help
  assert.equal(help.help.includes('launch_app'), true)

  const missing = await tool.execute({})
  assert.equal(missing.ok, false)
  assert.equal(missing.error_code, 'invalid_request')
  assert.equal(missing.actionSent, false)

  const refused = await tool.execute({ action: 'click', params: { app: 'notepad', dispatch: 'foreground' } })
  assert.equal(refused.ok, false)
  assert.equal(refused.error_code, 'disallowed_by_background_policy')
  assert.equal(refused.actionSent, false)

  for (const cleanup of cleanups) await cleanup?.()
})

test('execute maps action + params to the policy layer', async () => {
  const { ctx, tools, cleanups } = makeContext()
  apply(ctx)
  const tool = tools[0]

  // No target: refused locally before any win-pilot call.
  const noTarget = await tool.execute({ action: 'type_text', params: { text: 'hello' } })
  assert.equal(noTarget.ok, false)
  assert.equal(noTarget.error_code, 'disallowed_by_background_policy')
  assert.equal(noTarget.field, 'target')

  for (const cleanup of cleanups) await cleanup?.()
})
