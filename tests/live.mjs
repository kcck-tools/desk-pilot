/**
 * Live smoke for the engine adapter (read-only plus a self-launched Notepad).
 * Run: npm run smoke
 */
import assert from 'node:assert/strict'
import { closeRuntime, executeDesk, findWinPilot, getEngineInfo } from '../src/engine.js'

const summary = {}
let hwnd = null

async function windows() {
  const result = await executeDesk({ action: 'list_windows', fields: 'hwnd,title,foreground,pid,process_name' })
  assert.equal(result.ok, true, `list_windows failed: ${result.message || JSON.stringify(result)}`)
  return result
}

try {
  const dir = findWinPilot()
  assert.ok(dir, 'win-pilot package not found')
  summary.winpilot = { ...getEngineInfo(), located: true }

  const before = await windows()
  const list = before.windows || before.items || before.result?.windows || []
  assert.ok(Array.isArray(list) && list.length > 0, 'list_windows returned no windows')
  summary.list_windows = { count: list.length, elapsed_ms: before.timing?.elapsed_ms ?? null }
  const foregroundBefore = list.find(w => w.foreground === true)?.hwnd ?? null
  summary.foreground_before = foregroundBefore

  const refused = await executeDesk({
    action: 'click',
    app: 'notepad',
    dispatch: 'foreground',
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.error_code, 'disallowed_by_background_policy')
  assert.equal(refused.actionSent, false)
  summary.policy_refusal = {
    error_code: refused.error_code,
    actionSent: refused.actionSent,
    message: refused.message,
  }

  const launched = await executeDesk({ action: 'launch_app', name: 'notepad' })
  assert.equal(launched.ok, true, `launch_app failed: ${launched.message || JSON.stringify(launched)}`)
  summary.launch = {
    ok: launched.ok,
    pid: launched.pid ?? null,
    window_foreground: launched.window?.foreground ?? null,
    focus_changed: launched.focus_changed ?? false,
  }
  const afterLaunch = await windows()
  const afterLaunchList = afterLaunch.windows || afterLaunch.items || afterLaunch.result?.windows || []
  summary.foreground_after_launch = afterLaunchList.find(w => w.foreground === true)?.hwnd ?? null

  // Find the new Notepad window (or trust the launch result's window).
  hwnd = launched.window?.hwnd ?? launched.hwnd ?? null
  if (!hwnd) {
    for (let attempt = 0; attempt < 20 && !hwnd; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 250))
      const current = await windows()
      const items = current.windows || current.items || current.result?.windows || []
      const match = items.find(w => /notepad|记事本/i.test(`${w.process_name || ''} ${w.title || ''}`))
      if (match) hwnd = match.hwnd
    }
  }
  assert.ok(hwnd, 'Notepad window not found after launch')
  summary.notepad_hwnd = hwnd

  const state = await executeDesk({ action: 'get_window_state', hwnd, disable_diffing: true })
  assert.equal(state.ok, true, `get_window_state failed: ${state.message || JSON.stringify(state)}`)
  summary.window_state = {
    ok: state.ok,
    snapshot_id: state.snapshot_id ?? null,
    elements: state.elements?.length ?? state.element_count ?? null,
    focus_changed: state.focus_changed ?? false,
    screenshot: state.screenshot?.path ?? null,
  }

  const shot = await executeDesk({ action: 'screenshot', window: { hwnd } })
  summary.screenshot = {
    ok: shot.ok,
    path: shot.screenshot?.path ?? shot.path ?? null,
    error_code: shot.error_code ?? null,
    focus_changed: shot.focus_changed ?? false,
  }

  const after = await windows()
  const afterList = after.windows || after.items || after.result?.windows || []
  const foregroundAfter = afterList.find(w => w.foreground === true)?.hwnd ?? null
  summary.foreground_after = foregroundAfter
  summary.foreground_unchanged_shell = foregroundBefore === foregroundAfter
  summary.notepad_was_foreground = foregroundAfter === hwnd
  summary.action_focus_flags = {
    launch: launched.focus_changed ?? false,
    get_window_state: state.focus_changed ?? false,
    screenshot: shot.focus_changed ?? false,
  }

  const closed = await executeDesk({ action: 'close_window', hwnd })
  summary.close = { ok: closed.ok, error_code: closed.error_code ?? null, focus_changed: closed.focus_changed ?? false }
  hwnd = null
} catch (error) {
  summary.error = error?.stack || String(error)
  console.error(JSON.stringify(summary, null, 2))
  process.exitCode = 1
} finally {
  if (hwnd) {
    try { await executeDesk({ action: 'close_window', hwnd }) } catch { /* best effort */ }
  }
  try { await closeRuntime() } catch { /* best effort */ }
  if (!summary.error) console.log(JSON.stringify(summary, null, 2))
}
