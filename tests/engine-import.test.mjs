import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  executeDesk,
  closeRuntime,
  getEngineInfo,
  findWinPilot,
  winPilotCandidates,
} from '../src/engine.js'
import { HiddenDesktop, resolveHiddenDesktopName } from '../src/hidden.js'
import { SnapshotIndex } from '../src/snapshot-index.js'
import { OwnedWindows } from '../src/owned-windows.js'

// Audit trail writes are disabled for the test run so tests never touch the real audit file.
process.env.DESK_PILOT_AUDIT_FILE = 'off'

test('shared engine API is importable without DSH context', () => {
  for (const fn of [executeDesk, closeRuntime, getEngineInfo, findWinPilot, winPilotCandidates]) {
    assert.equal(typeof fn, 'function')
  }
})

test('executeDesk rejects foreground dispatch before starting the runtime', async () => {
  const result = await executeDesk({ action: 'click', hwnd: 123, dispatch: 'foreground' })
  assert.equal(result.ok, false)
  assert.equal(result.error_code, 'disallowed_by_background_policy')
  assert.equal(result.actionSent, false)
  assert.equal(result.outcome, 'not_executed')
})

test('hidden desktop names default to an isolated per-process suffix', () => {
  const a = resolveHiddenDesktopName({ env: {}, pid: 4242, suffix: 'abc12345' })
  assert.equal(a, 'DeskPilotHidden-4242-abc12345')
  const b = resolveHiddenDesktopName({ env: {}, pid: 4243, suffix: 'abc12345' })
  assert.notEqual(a, b)
})

test('DESK_PILOT_HIDDEN_DESKTOP overrides and validates the name', () => {
  assert.equal(
    resolveHiddenDesktopName({ env: { DESK_PILOT_HIDDEN_DESKTOP: 'SharedHidden' }, pid: 1, suffix: 'x' }),
    'SharedHidden',
  )
  assert.throws(
    () => resolveHiddenDesktopName({ env: { DESK_PILOT_HIDDEN_DESKTOP: 'WinSta0\\Bad' } }),
    /1-64 characters/,
  )
})

test('HiddenDesktop exposes its resolved desktop name', () => {
  assert.equal(new HiddenDesktop({ desktopName: 'ExplicitHidden' }).desktopName, 'ExplicitHidden')
  assert.equal(new HiddenDesktop({ env: { DESK_PILOT_HIDDEN_DESKTOP: 'EnvHidden' } }).desktopName, 'EnvHidden')
})

test('executeDesk returns confirmation_required for dangerous actions without starting the runtime', async () => {
  const result = await executeDesk({
    action: 'click',
    app: 'notepad',
    element_index: 1,
    snapshot_id: 's',
    expected_name: '付款',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error_code, 'confirmation_required')
  assert.equal(result.retry, 'after_confirmation')
  assert.equal(result.actionSent, false)
  assert.equal(result.outcome, 'not_executed')
  assert.equal(result.field, 'confirm')
  assert.equal(result.rule, 'strong_target')
})

test('background-policy refusals keep disallowed_by_background_policy and retry never', async () => {
  const result = await executeDesk({
    action: 'click',
    app: 'notepad',
    expected_name: '付款',
    dispatch: 'foreground',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error_code, 'disallowed_by_background_policy')
  assert.equal(result.retry, 'never')
  assert.equal(result.actionSent, false)
})

test('snapshot index remembers identity fields only', () => {
  const index = new SnapshotIndex()
  index.rememberResult({
    ok: true,
    action: 'get_window_state',
    snapshot_id: 'snap-1',
    elements: [{ index: 2, name: 'Delete', role: 'Button', value: 'secret-value' }],
  })
  assert.deepEqual(index.lookupSnapshot('snap-1', 2), { index: 2, name: 'Delete', role: 'Button' })
  const identity = index.lookupSnapshot('snap-1', 2)
  assert.equal('value' in identity, false)

  index.rememberResult({
    ok: true,
    action: 'browser_state',
    tab_id: 'tab-1',
    elements: [{ ref: '@e1', name: 'Password', role: 'textbox' }],
  })
  assert.equal(index.lookupBrowser({ tabId: 'tab-1', ref: '@e1' }).name, 'Password')
  assert.equal(index.lookupBrowser({ tabId: 'tab-1', ref: '@e2' }), null)
})

test('audit trail records the call without plaintext values', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pilot-audit-'))
  const file = path.join(dir, 'audit.jsonl')
  const previous = process.env.DESK_PILOT_AUDIT_FILE
  process.env.DESK_PILOT_AUDIT_FILE = file
  try {
    const result = await executeDesk({
      actions: [
        { action: 'type_text', hwnd: 10, element_index: 2, snapshot_id: 's', text: 'topsecret' },
        { action: 'click', hwnd: 10, element_index: 3, snapshot_id: 's', expected_name: '付款' },
      ],
    })
    assert.equal(result.ok, false)
    assert.equal(result.error_code, 'confirmation_required')
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    const entry = JSON.parse(lines[0])
    assert.equal(entry.action, 'batch')
    assert.equal(entry.error_code, 'confirmation_required')
    assert.equal(entry.confirm_check, 'required')
    assert.equal(entry.confirm_used, false)
    assert.equal(typeof entry.pid, 'number')
    assert.equal(entry.steps.length, 2)
    assert.equal(entry.steps[0].action, 'type_text')
    assert.equal(entry.steps[0].element_index, 2)
    assert.equal(lines[0].includes('topsecret'), false)
    assert.equal(lines[0].includes('expected_name'), false)
  } finally {
    process.env.DESK_PILOT_AUDIT_FILE = previous ?? 'off'
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('owned windows expire and are forgotten after close_window succeeds', () => {
  let now = 1000
  const owned = new OwnedWindows({ ttlMs: 500, max: 2, now: () => now })
  owned.remember(11)
  owned.remember(12)
  owned.remember(13)
  assert.equal(owned.isOwned(11), false) // evicted by max
  assert.equal(owned.isOwned(12), true)
  assert.equal(owned.isOwned(13), true)

  now += 600
  assert.equal(owned.isOwned(12), false) // TTL expired

  owned.remember(21)
  owned.forgetClosed({ action: 'close_window', hwnd: 21 }, { ok: true })
  assert.equal(owned.isOwned(21), false)

  owned.remember(31)
  owned.forgetClosed({ action: 'close_window', hwnd: 31 }, { ok: false })
  assert.equal(owned.isOwned(31), true)

  owned.remember(41)
  owned.remember(42)
  owned.forgetClosed(
    { action: 'batch', actions: [{ action: 'list_windows' }, { action: 'close_window', hwnd: 41 }, { action: 'close_window', hwnd: 42 }] },
    { ok: true, steps: [{ ok: true }, { ok: true }, { ok: false }] },
  )
  assert.equal(owned.isOwned(41), false)
  assert.equal(owned.isOwned(42), true)
})
