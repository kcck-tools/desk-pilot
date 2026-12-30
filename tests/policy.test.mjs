import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ALLOWED_ACTIONS,
  applyResultPolicy,
  hasWindowTarget,
  isChromiumBrowser,
  sanitizeRequest,
} from '../src/policy.js'

test('read-only actions pass through', () => {
  const result = sanitizeRequest({ action: 'list_windows', fields: 'hwnd,title' })
  assert.equal(result.ok, true)
  assert.equal(result.request.action, 'list_windows')
  assert.equal(result.request.fields, 'hwnd,title')
})

test('click with a window target is forced to background dispatch', () => {
  const result = sanitizeRequest({
    action: 'click',
    app: 'notepad',
    element_index: 2,
    snapshot_id: 'snap-1',
    strategy: 'a11y',
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.dispatch, 'background')
  assert.equal(result.request.focus_policy, 'yield')
  assert.equal(result.request.strategy, undefined)
})

test('foreground aliases and activate:true are refused', () => {
  const cases = [
    { action: 'click', app: 'notepad', dispatch: 'foreground' },
    { action: 'click', app: 'notepad', strategy: 'event' },
    { action: 'click', app: 'notepad', focus_policy: 'restore' },
    { action: 'click', app: 'notepad', focus_policy: 'never' },
    { action: 'click', app: 'notepad', recovery: 'foreground_once' },
    { action: 'launch_app', name: 'notepad', activate: true },
  ]
  for (const input of cases) {
    const result = sanitizeRequest(input)
    assert.equal(result.ok, false, `expected refusal for ${JSON.stringify(input)}`)
    assert.equal(result.message.includes('not allowed'), true)
  }
})

test('dangerous actions are not in the allowlist', () => {
  for (const action of [
    'activate_window',
    'minimize_window',
    'task_desktop',
    'move',
    'mouse_down',
    'mouse_up',
    'hold_key',
    'drag',
    'paste',
    'read_clipboard',
    'write_clipboard',
    'browser_activate',
    'browser_request',
    'control_status',
    'hand_off',
    'stop',
    'resume',
  ]) {
    const result = sanitizeRequest({ action, app: 'notepad' })
    assert.equal(result.ok, false, `expected ${action} to be refused`)
  }
  assert.equal(ALLOWED_ACTIONS.includes('click'), true)
  assert.equal(ALLOWED_ACTIONS.includes('browser_state'), true)
})

test('input actions require a window target', () => {
  for (const input of [
    { action: 'click', x: 100, y: 100, expected_name: 'OK' },
    { action: 'type_text', text: 'hello' },
    { action: 'press_key', key: 'enter' },
    { action: 'scroll', direction: 'down' },
    { action: 'set_value', element_index: 2, value: 'x' },
    { action: 'close_window' },
  ]) {
    const result = sanitizeRequest(input)
    assert.equal(result.ok, false, `expected refusal for ${JSON.stringify(input)}`)
    assert.equal(result.field, 'target')
  }
  assert.equal(hasWindowTarget({ app: 'notepad' }), true)
  assert.equal(hasWindowTarget({ hwnd: 42 }), true)
  assert.equal(hasWindowTarget({ window: { hwnd: 42 } }), true)
  assert.equal(hasWindowTarget({ snapshot_id: 's', element_index: 1 }), true)
  assert.equal(hasWindowTarget({ snapshot_id: 's' }), false)
})

test('launch_hidden is allowed without a window target', () => {
  const result = sanitizeRequest({ action: 'launch_hidden', name: 'C:\\Program Files\\DeskPilot\\app.exe', waitMs: 8000 })
  assert.equal(result.ok, true)
  assert.equal(result.request.action, 'launch_hidden')
  assert.equal(result.request.focus_policy, 'yield')
})

test('launch_app is non-activated and only Chromium goes headless', () => {
  const notepad = sanitizeRequest({ action: 'launch_app', name: 'notepad' })
  assert.equal(notepad.ok, true)
  assert.equal(notepad.request.activate, false)
  assert.equal(notepad.request.headless, false)

  const refusedActivate = sanitizeRequest({ action: 'launch_app', name: 'notepad', activate: true })
  assert.equal(refusedActivate.ok, false)
  assert.equal(refusedActivate.field, 'activate')

  const edge = sanitizeRequest({ action: 'launch_app', name: 'msedge', url: 'https://example.com' })
  assert.equal(edge.ok, true)
  assert.equal(edge.request.activate, false)
  assert.equal(edge.request.headless, true)

  const edgePath = sanitizeRequest({ action: 'launch_app', name: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' })
  assert.equal(edgePath.request.headless, true)

  assert.equal(isChromiumBrowser('msedge'), true)
  assert.equal(isChromiumBrowser('C:/Program Files/Google/Chrome/Application/chrome.exe'), true)
  assert.equal(isChromiumBrowser('notepad.exe'), false)
  assert.equal(isChromiumBrowser('explorer'), false)
})

test('browser actions are allowed and do not gain dispatch fields', () => {
  const result = sanitizeRequest({
    action: 'browser_click',
    browser_endpoint: 'ws://127.0.0.1:9222/devtools/browser/x',
    tab_id: 'tab-1',
    browser_element: '@e1',
  })
  assert.equal(result.ok, true)
  assert.equal(result.request.dispatch, undefined)
  assert.equal(result.request.focus_policy, 'yield')
})

test('batch sanitizes every step and rejects the whole batch on one bad step', () => {
  const good = sanitizeRequest({
    actions: [
      { action: 'get_window_state', hwnd: 10, disable_diffing: true },
      { action: 'set_value', hwnd: 10, element_index: 2, value: 'hello', use_last_snapshot: true },
    ],
  })
  assert.equal(good.ok, true)
  assert.equal(good.request.action, 'batch')
  assert.equal(good.request.actions.length, 2)
  assert.equal(good.request.actions[1].dispatch, 'background')
  assert.equal(good.request.actions[1].focus_policy, 'yield')

  const bad = sanitizeRequest({
    actions: [
      { action: 'get_window_state', hwnd: 10 },
      { action: 'click', app: 'notepad', dispatch: 'foreground' },
    ],
  })
  assert.equal(bad.ok, false)

  const tooMany = sanitizeRequest({ actions: Array.from({ length: 21 }, () => ({ action: 'list_windows' })) })
  assert.equal(tooMany.ok, false)
  const empty = sanitizeRequest({ actions: [] })
  assert.equal(empty.ok, false)
})

test('result policy marks focus changes and missing background paths', () => {
  const focus = applyResultPolicy({ ok: true, action: 'set_value', focus_changed: true })
  assert.equal(focus.desk_policy.stopped, true)
  assert.equal(focus.desk_policy.reason, 'foreground_changed')
  assert.equal(focus.retry, 'never')

  const nested = applyResultPolicy({
    ok: true,
    action: 'batch',
    steps: [
      { ok: true, action: 'get_window_state' },
      { ok: true, action: 'set_value', focus_changed: true },
    ],
  })
  assert.equal(nested.desk_policy.stopped, true)

  const unavailable = applyResultPolicy({
    ok: false,
    action: 'click',
    outcome: 'not_executed',
    error_code: 'background_unavailable',
  })
  assert.equal(unavailable.desk_policy.needs_foreground, true)
  assert.equal(unavailable.retry, 'never')

  const clean = applyResultPolicy({ ok: true, action: 'list_windows' })
  assert.equal(clean.desk_policy, undefined)
  assert.equal(clean.retry, undefined)
})

test('element index gets an element_index alias', () => {
  const result = applyResultPolicy({
    ok: true,
    action: 'get_window_state',
    snapshot_id: 's',
    elements: [{ index: 3, name: 'Click Me' }, { element_index: 4, name: 'Other' }],
  })
  assert.equal(result.elements[0].element_index, 3)
  assert.equal(result.elements[1].index, 4)

  const batch = applyResultPolicy({
    ok: true,
    action: 'batch',
    steps: [{ ok: true, action: 'get_window_state', elements: [{ index: 1, name: 'X' }] }],
  })
  assert.equal(batch.steps[0].elements[0].element_index, 1)
})

test('confirmation gate refuses strong target clicks until confirmed', () => {
  const refused = sanitizeRequest({
    action: 'click',
    app: 'notepad',
    element_index: 1,
    snapshot_id: 'snap-1',
    expected_name: '付款',
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'confirmation_required')
  assert.equal(refused.field, 'confirm')
  assert.equal(refused.rule, 'strong_target')

  const confirmed = sanitizeRequest({
    action: 'click',
    app: 'notepad',
    element_index: 1,
    snapshot_id: 'snap-1',
    expected_name: '付款',
    confirm: true,
  })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.confirmUsed, true)
  assert.equal(confirmed.confirmCheck, 'confirmed')
  assert.equal(confirmed.request.confirm, undefined)
})

test('a plain 发送 is not blocked but 发送消息 is', () => {
  const send = sanitizeRequest({
    action: 'click', app: 'wechat', element_index: 1, snapshot_id: 's', expected_name: '发送',
  })
  assert.equal(send.ok, true)
  const sendMessage = sanitizeRequest({
    action: 'click', app: 'wechat', element_index: 1, snapshot_id: 's', expected_name: '发送消息',
  })
  assert.equal(sendMessage.ok, false)
  assert.equal(sendMessage.code, 'confirmation_required')
})

test('weak words only warn and unknown targets pass with an audit warning', () => {
  const weak = sanitizeRequest({
    action: 'click', app: 'notepad', element_index: 1, snapshot_id: 's', expected_name: '确认',
  })
  assert.equal(weak.ok, true)
  assert.equal(weak.confirmCheck, 'weak_target')

  const unknown = sanitizeRequest({ action: 'click', app: 'notepad', element_index: 1, snapshot_id: 's' })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.confirmCheck, 'unknown_target')

  const unknownBatch = sanitizeRequest({
    actions: [
      { action: 'get_window_state', hwnd: 10 },
      { action: 'set_value', hwnd: 10, element_index: 2, value: 'x', use_last_snapshot: true },
    ],
  })
  assert.equal(unknownBatch.ok, true)
  assert.equal(unknownBatch.confirmCheck, 'unknown_target')
})

test('snapshot lookup resolves element names for the gate', () => {
  const options = {
    lookupTarget(step) {
      if (step.snapshot_id === 'snap-x' && step.element_index === 2) return { index: 2, name: 'Delete', role: 'Button' }
      return null
    },
  }
  const clicked = sanitizeRequest({ action: 'click', hwnd: 10, element_index: 2, snapshot_id: 'snap-x' }, options)
  assert.equal(clicked.ok, false)
  assert.equal(clicked.code, 'confirmation_required')
  assert.equal(clicked.rule, 'strong_target')

  const typed = sanitizeRequest({ action: 'set_value', hwnd: 10, element_index: 2, snapshot_id: 'snap-x', value: 'x' }, options)
  assert.equal(typed.ok, true)

  const passwordOptions = { lookupTarget: () => ({ index: 3, name: 'Password', role: 'Edit' }) }
  const secret = sanitizeRequest({ action: 'type_text', hwnd: 10, element_index: 3, snapshot_id: 's', text: 'pw' }, passwordOptions)
  assert.equal(secret.ok, false)
  assert.equal(secret.code, 'confirmation_required')
  assert.equal(secret.rule, 'sensitive_input')
})

test('batch refuses the whole batch when one step needs confirmation', () => {
  const refused = sanitizeRequest({
    actions: [
      { action: 'get_window_state', hwnd: 10, disable_diffing: true },
      { action: 'click', hwnd: 10, element_index: 2, snapshot_id: 's', expected_name: '删除' },
    ],
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'confirmation_required')

  const confirmed = sanitizeRequest({
    confirm: true,
    actions: [
      { action: 'get_window_state', hwnd: 10, disable_diffing: true },
      { action: 'click', hwnd: 10, element_index: 2, snapshot_id: 's', expected_name: '删除' },
    ],
  })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.request.confirm, undefined)
  assert.equal(confirmed.request.actions[1].confirm, undefined)
})

test('structural high-risk actions need confirmation; owned and hidden windows close freely', () => {
  const closeRefused = sanitizeRequest({ action: 'close_window', hwnd: 77 })
  assert.equal(closeRefused.ok, false)
  assert.equal(closeRefused.rule, 'close_window')
  assert.equal(sanitizeRequest({ action: 'close_window', hwnd: 77 }, { isHidden: () => true }).ok, true)
  assert.equal(sanitizeRequest({ action: 'close_window', hwnd: 77 }, { isOwned: () => true }).ok, true)

  for (const key of ['alt+f4', 'ctrl+q', 'ctrl+f4', 'shift+delete']) {
    const result = sanitizeRequest({ action: 'press_key', hwnd: 10, key })
    assert.equal(result.ok, false, key)
    assert.equal(result.rule, 'dangerous_key')
  }
  const ctrlW = sanitizeRequest({ action: 'press_key', hwnd: 10, key: 'ctrl+w' })
  assert.equal(ctrlW.ok, true)
  assert.equal(ctrlW.confirmCheck, 'weak_target')

  assert.equal(sanitizeRequest({ action: 'browser_dialog', browser_endpoint: 'ws://x', tab_id: 't', accept: true }).ok, false)
  assert.equal(sanitizeRequest({ action: 'browser_dialog', browser_endpoint: 'ws://x', tab_id: 't', accept: false }).ok, true)
  assert.equal(sanitizeRequest({ action: 'browser_upload', browser_endpoint: 'ws://x', tab_id: 't', files: ['C:\\x.txt'] }).ok, false)
  assert.equal(sanitizeRequest({ action: 'browser_close', browser_endpoint: 'ws://x', tab_id: 't' }).ok, true)
  assert.equal(sanitizeRequest({ action: 'browser_shutdown', browser_endpoint: 'ws://x' }).ok, true)
})

test('browser text entry on a sensitive element needs confirmation; browser clicks are not gated', () => {
  const options = {
    lookupBrowserTarget: step => (step.browser_element === '@e1' ? { ref: '@e1', name: 'Password', role: 'textbox' } : null),
  }
  const refused = sanitizeRequest({
    action: 'browser_type', browser_endpoint: 'ws://x', tab_id: 't', browser_element: '@e1', text: 'secret',
  }, options)
  assert.equal(refused.ok, false)
  assert.equal(refused.rule, 'sensitive_input')

  const click = sanitizeRequest({
    action: 'browser_click', browser_endpoint: 'ws://x', tab_id: 't', browser_element: '@e1',
  }, options)
  assert.equal(click.ok, true)

  const unknown = sanitizeRequest({
    action: 'browser_type', browser_endpoint: 'ws://x', tab_id: 't', browser_element: '@e9', text: 'x',
  }, options)
  assert.equal(unknown.ok, true)
  assert.equal(unknown.confirmCheck, 'unknown_target')
})

test('result policy redacts values on sensitive elements but keeps names', () => {
  const result = applyResultPolicy({
    ok: true,
    action: 'get_window_state',
    snapshot_id: 's',
    elements: [
      { index: 1, name: 'Password', value: 'hunter2' },
      { index: 2, name: 'Username', value: 'bob' },
      { index: 3, name: 'PIN', role: 'Edit', text: '123456', password: true },
    ],
  })
  assert.equal(result.elements[0].value, '[redacted]')
  assert.equal(result.elements[0].redacted, true)
  assert.equal(result.elements[0].length, 7)
  assert.equal(result.elements[0].name, 'Password')
  assert.equal(result.elements[1].value, 'bob')
  assert.equal(result.elements[1].redacted, undefined)
  assert.equal(result.elements[2].text, '[redacted]')
  assert.equal(result.elements[2].redacted, true)

  const nested = applyResultPolicy({
    ok: true,
    action: 'batch',
    steps: [{ ok: true, action: 'get_window_state', elements: [{ index: 1, name: 'OTP', value: '654321' }] }],
  })
  assert.equal(nested.steps[0].elements[0].value, '[redacted]')
})

test('camelCase automation ids trigger the sensitive gate and redaction', () => {
  const options = { lookupTarget: () => ({ index: 5, name: '', role: 'Edit', automation_id: 'passwordBox' }) }
  const typed = sanitizeRequest({ action: 'type_text', hwnd: 10, element_index: 5, snapshot_id: 's', text: 'secret' }, options)
  assert.equal(typed.ok, false)
  assert.equal(typed.code, 'confirmation_required')
  assert.equal(typed.rule, 'sensitive_input')

  const result = applyResultPolicy({
    ok: true,
    action: 'get_window_state',
    snapshot_id: 's',
    elements: [
      { index: 1, name: '', automation_id: 'txtPassword', value: 'hunter2' },
      { index: 2, name: 'Search', automation_id: 'searchBox', value: 'hello' },
    ],
  })
  assert.equal(result.elements[0].value, '[redacted]')
  assert.equal(result.elements[0].redacted, true)
  assert.equal(result.elements[1].value, 'hello')
})

test('value_preview is redacted on sensitive browser elements', () => {
  const result = applyResultPolicy({
    ok: true,
    action: 'browser_state',
    tab_id: 't',
    elements: [
      { ref: '@e1', name: 'Password', role: 'textbox', value_preview: 'hunter2' },
      { ref: '@e2', name: 'Username', role: 'textbox', value_preview: 'bob' },
    ],
  })
  assert.equal(result.elements[0].value_preview, '[redacted]')
  assert.equal(result.elements[0].redacted, true)
  assert.equal(result.elements[0].length, 7)
  assert.equal(result.elements[1].value_preview, 'bob')
})

test('browser_type honors the element alias used by win-pilot', () => {
  const options = {
    lookupBrowserTarget: step => ((step.browser_element ?? step.element) === '@e1' ? { ref: '@e1', name: 'Password', role: 'textbox' } : null),
  }
  const refused = sanitizeRequest({
    action: 'browser_type', browser_endpoint: 'ws://x', tab_id: 't', element: '@e1', text: 'secret',
  }, options)
  assert.equal(refused.ok, false)
  assert.equal(refused.rule, 'sensitive_input')
})

test('window-level type_text checks the window title for sensitive words', () => {
  const refused = sanitizeRequest({ action: 'type_text', hwnd: 10, window: { title: 'Password Vault' }, text: 'x' })
  assert.equal(refused.ok, false)
  assert.equal(refused.rule, 'sensitive_input')

  const allowed = sanitizeRequest({ action: 'type_text', hwnd: 10, window: { title: 'Notepad' }, text: 'x' })
  assert.equal(allowed.ok, true)

  const noTitle = sanitizeRequest({ action: 'type_text', hwnd: 10, text: 'x' })
  assert.equal(noTitle.ok, true)
})

test('click targets match camelCase automation ids without word boundaries', () => {
  const refused = sanitizeRequest({ action: 'click', hwnd: 10, element_index: 5, snapshot_id: 's' }, {
    lookupTarget: () => ({ index: 5, name: '', role: 'Button', automation_id: 'deleteButton' }),
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'confirmation_required')
  assert.equal(refused.rule, 'strong_target')

  const allowed = sanitizeRequest({ action: 'click', hwnd: 10, element_index: 5, snapshot_id: 's' }, {
    lookupTarget: () => ({ index: 5, name: 'Search', role: 'Button', automation_id: 'searchButton' }),
  })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.confirmCheck, null)

  const display = sanitizeRequest({ action: 'click', hwnd: 10, element_index: 5, snapshot_id: 's' }, {
    lookupTarget: () => ({ index: 5, name: 'Display', role: 'Button', automation_id: 'displayLabel' }),
  })
  assert.equal(display.ok, true)
})
