/**
 * desk-pilot policy: pure functions, no I/O.
 *
 * The engine is win-pilot 0.7.x, which already supports background dispatch.
 * This layer is what makes the tool "background only" by construction:
 * foreground requests are refused before anything is sent, every input action
 * must name a window target, and focus changes stop the call.
 *
 * It also carries the confirmation gate: destructive or sensitive actions
 * without a top-level `confirm: true` are refused locally with
 * `confirmation_required` before win-pilot sees them. The gate is a speed bump,
 * not a human approval — `confirm: true` must only be added after the user
 * explicitly agreed in the current conversation.
 */

/** Actions the `desk` tool accepts. `help` is handled locally and never sent. */
export const TOOL_ACTIONS = Object.freeze([
  'help',
  'list_apps', 'list_windows', 'get_window', 'get_window_state', 'elements', 'screenshot', 'ocr', 'wait',
  'click', 'double_click', 'set_value', 'type_text', 'press_key', 'scroll', 'select_text',
  'perform_secondary_action', 'launch_app', 'launch_hidden', 'close_window', 'get_app_identity',
  'browser_open', 'browser_navigate', 'browser_tabs', 'browser_state', 'browser_observe',
  'browser_read', 'browser_click', 'browser_click_point', 'browser_click_text', 'browser_type',
  'browser_replace', 'browser_key', 'browser_scroll', 'browser_scroll_to_text', 'browser_wait',
  'browser_screenshot', 'browser_back', 'browser_forward', 'browser_reload', 'browser_hover',
  'browser_select', 'browser_upload', 'browser_frames', 'browser_close', 'browser_shutdown',
  'browser_claim_tab', 'browser_finalize', 'browser_dialog', 'browser_filechooser',
  'browser_history', 'browser_downloads', 'browser_events',
])

/** Actions that can be sent to win-pilot (help/batch are protocol-level). */
export const ALLOWED_ACTIONS = Object.freeze(TOOL_ACTIONS.filter(a => a !== 'help'))

const ALLOWED = new Set(ALLOWED_ACTIONS)

/** Input actions that must carry a concrete target so they never hit the user's focused window. */
const TARGETED_ACTIONS = new Set([
  'click', 'double_click', 'set_value', 'type_text', 'press_key', 'scroll', 'select_text',
  'perform_secondary_action', 'close_window', 'ocr',
])

/** Actions whose dispatch is forced to the background path. */
const DISPATCH_ACTIONS = new Set([
  'click', 'double_click', 'set_value', 'type_text', 'press_key', 'scroll', 'select_text',
  'perform_secondary_action',
])

const MAX_BATCH_ACTIONS = 20

/** Desktop click-like actions whose target name is checked by the confirmation gate. */
const CLICK_GATE_ACTIONS = new Set(['click', 'double_click', 'perform_secondary_action'])

/** Desktop text-entry actions checked against the sensitive-target list. */
const INPUT_GATE_ACTIONS = new Set(['type_text', 'set_value'])

/** Browser text-entry actions checked against the sensitive-target list. */
const BROWSER_INPUT_GATE_ACTIONS = new Set(['browser_type', 'browser_replace'])

/**
 * Confirmation vocabularies (final, 2026-12-28).
 * Strong words really block; weak words only leave a warning.
 * A plain “发送” (and English "send") is intentionally NOT strong — only
 * “发送消息” is.
 */
const STRONG_TARGET_CJK = /(付款|支付|转账|购买|下单|删除|清空|注销|卸载|登录|授权|安装|发送消息)/
const STRONG_TARGET_EN = /\b(?:pay|buy|purchase|transfer|delete|remove|uninstall|install|log\s*in|sign\s*in|authorize)\b/i
const WEAK_TARGET_CJK = /(确认|确定|允许|继续)/
const WEAK_TARGET_EN = /\b(?:ok|confirm|allow|continue)\b/i
const SENSITIVE_TARGET = /(密码|验证码|令牌|密钥|私钥|卡号|\botp\b|\bpassword\b|\bpasscode\b|\bsecret\b|\btoken\b|\bapi\s*key\b|\bprivate\s*key\b|\bcredit\s*card\b|\bone[- ]time\s*code\b)/i
// UIA AutomationId is often camelCase (passwordBox / txtPassword); match
// without word boundaries so those still trigger the gate and redaction.
const SENSITIVE_AUTOMATION = /(密码|验证码|令牌|密钥|私钥|卡号|otp|password|passwd|passcode|secret|token|api[_\s]?key|private[_\s]?key|credit[_\s]?card|cardnumber|one[-_ ]?time[-_ ]?code)/i
// Click targets are also identified by AutomationId (deleteButton / btnPay);
// match strong words on ids without word boundaries, leaving name matching as-is.
const STRONG_AUTOMATION_EN = /(?:pay|buy|purchase|transfer|delete|remove|uninstall|install|log_?in|sign_?in|authorize)/i

function isSensitiveName(text) {
  return typeof text === 'string' && text.trim() !== '' && SENSITIVE_TARGET.test(text)
}

function isSensitiveAutomation(text) {
  return typeof text === 'string' && text.trim() !== '' && SENSITIVE_AUTOMATION.test(text)
}

function isStrongAutomation(text) {
  if (typeof text !== 'string' || !text.trim()) return false
  return STRONG_TARGET_CJK.test(text) || STRONG_AUTOMATION_EN.test(text)
}

function fail(message, field) {
  return { ok: false, message, ...(field ? { field } : {}) }
}

/** A window target: explicit app/hwnd/window/identity, or an element from a snapshot. */
export function hasWindowTarget(step) {
  if (!step || typeof step !== 'object') return false
  if (step.app !== undefined && step.app !== null && step.app !== '') return true
  if (step.hwnd !== undefined && step.hwnd !== null) return true
  if (step.window && typeof step.window === 'object' && Object.keys(step.window).length > 0) return true
  if (step.identity_key !== undefined && step.identity_key !== null && step.identity_key !== '') return true
  if (step.snapshot_id && step.element_index !== undefined && step.element_index !== null) return true
  return false
}

/** Chromium-family executables / names whose launch must stay headless. */
export function isChromiumBrowser(name) {
  if (typeof name !== 'string' || !name.trim()) return false
  const cleaned = name.trim().replace(/^"|"$/g, '').replace(/\//g, '\\')
  const base = cleaned.split('\\').pop().toLowerCase().replace(/\.exe$/, '')
  return /^(msedge|chrome|chromium|brave|vivaldi|chrome_proxy|msedge_proxy)$/.test(base)
}

function forbiddenPolicyField(step) {
  if (step.dispatch === 'foreground') return 'dispatch'
  if (step.strategy === 'event') return 'strategy'
  if (step.activate === true) return 'activate'
  if (step.focus_policy !== undefined && step.focus_policy !== 'yield') return 'focus_policy'
  if (step.recovery !== undefined && step.recovery !== 'none') return 'recovery'
  return null
}

function sanitizeStep(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(`step ${index}: must be an object`)
  const action = raw.action
  if (typeof action !== 'string' || !ALLOWED.has(action)) {
    return fail(`step ${index}: action "${String(action)}" is not allowed in background-only mode`, 'action')
  }
  const forbidden = forbiddenPolicyField(raw)
  if (forbidden) return fail(`step ${index}: field "${forbidden}" is not allowed in background-only mode`, forbidden)
  const step = { ...raw }

  // Policy aliases never survive; the engine must not see them.
  delete step.strategy
  delete step.recovery
  delete step.confirm
  // desk-pilot local display option; read by the engine from the raw request.
  delete step.maxDim

  if (TARGETED_ACTIONS.has(action) && !hasWindowTarget(step)) {
    return fail(`step ${index}: "${action}" requires a window target (app/hwnd/window/identity_key, or snapshot_id + element_index) so it cannot act on the user's focused window`, 'target')
  }

  if (action === 'launch_app') {
    step.activate = false
    // win-pilot's headless flag is only valid for Chromium; force it for browsers
    // and clear it for every other app (otherwise launch_app notepad fails).
    step.headless = isChromiumBrowser(step.name)
  }

  if (DISPATCH_ACTIONS.has(action)) step.dispatch = 'background'
  step.focus_policy = 'yield'
  return { ok: true, value: step }
}

// ---------------------------------------------------------------------------
// Confirmation gate
// ---------------------------------------------------------------------------

function matchTarget(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  if (STRONG_TARGET_CJK.test(text) || STRONG_TARGET_EN.test(text)) return 'strong'
  if (WEAK_TARGET_CJK.test(text) || WEAK_TARGET_EN.test(text)) return 'weak'
  return null
}

function hwndOfStep(step) {
  if (!step || typeof step !== 'object') return null
  const raw = step.hwnd ?? step.window?.hwnd ?? step.window?.id ?? step.window?.handle
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function keyTokens(step) {
  const raw = step?.key ?? step?.keys
  if (raw === undefined || raw === null) return []
  const parts = Array.isArray(raw) ? raw : [raw]
  const tokens = []
  for (const part of parts) {
    for (const token of String(part || '').toLowerCase().split(/[+\-\s_]+/)) {
      if (token) tokens.push(token)
    }
  }
  return tokens
}

function hasCombo(tokens, combo) {
  return combo.every(token => tokens.includes(token))
}

function explicitTargetName(step) {
  for (const field of ['expected_name', 'name', 'perform']) {
    const value = step[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function targetLookup(step, options) {
  if (typeof options.lookupTarget !== 'function') return null
  try {
    const info = options.lookupTarget(step)
    return info && typeof info === 'object' ? info : null
  } catch {
    return null
  }
}

function targetNameOf(step, options) {
  const explicit = explicitTargetName(step)
  if (explicit) return { known: true, name: explicit, id: '' }
  const hasElement = step.element_index !== undefined && step.element_index !== null
  if (hasElement) {
    const info = targetLookup(step, options)
    if (info) {
      const name = typeof info.name === 'string' ? info.name : ''
      const id = typeof info.automation_id === 'string' ? info.automation_id : ''
      return { known: true, name, id }
    }
    return { known: false, name: '', id: '' }
  }
  if ((step.x !== undefined && step.x !== null) || (step.y !== undefined && step.y !== null)) {
    return { known: false, name: '', id: '' }
  }
  return { known: true, name: '', id: '' }
}

function browserTargetOf(step, options) {
  // win-pilot accepts both browser_element and the `element` alias.
  const ref = step.browser_element ?? step.element
  if (typeof ref !== 'string' || !ref.trim()) return { known: true, name: '', id: '' }
  let info = null
  if (typeof options.lookupBrowserTarget === 'function') {
    try {
      info = options.lookupBrowserTarget(step)
    } catch {
      info = null
    }
  }
  if (!info || typeof info !== 'object') return { known: false, name: '', id: '' }
  const name = typeof info.name === 'string' ? info.name : ''
  const id = typeof info.automation_id === 'string' ? info.automation_id : ''
  return { known: true, name, id }
}

function classifyStep(step, options) {
  const action = step.action
  if (CLICK_GATE_ACTIONS.has(action)) {
    const target = targetNameOf(step, options)
    if (!target.known) return { kind: 'unknown', rule: 'unknown_target' }
    const text = [target.name, target.id].filter(Boolean).join(' ')
    if (!text) return null
    if (matchTarget(target.name) === 'strong' || isStrongAutomation(target.id)) {
      return { kind: 'strong', rule: 'strong_target', target: text }
    }
    if (matchTarget(target.name) === 'weak' || matchTarget(target.id) === 'weak') {
      return { kind: 'weak', rule: 'weak_target', target: text }
    }
    return null
  }
  if (INPUT_GATE_ACTIONS.has(action)) {
    const target = targetNameOf(step, options)
    if (!target.known) return { kind: 'unknown', rule: 'unknown_target' }
    const text = [target.name, target.id].filter(Boolean).join(' ')
    if (isSensitiveName(target.name) || isSensitiveAutomation(target.id)) {
      return { kind: 'strong', rule: 'sensitive_input', target: text }
    }
    const hasElement = step.element_index !== undefined && step.element_index !== null
    if (!hasElement) {
      const title = [step.window?.title, step.title].find(value => typeof value === 'string' && value.trim()) || ''
      if (title && (isSensitiveName(title) || isSensitiveAutomation(title))) {
        return { kind: 'strong', rule: 'sensitive_input', target: title.trim() }
      }
    }
    return null
  }
  if (BROWSER_INPUT_GATE_ACTIONS.has(action)) {
    const target = browserTargetOf(step, options)
    if (!target.known) return { kind: 'unknown', rule: 'unknown_target' }
    if (isSensitiveName(target.name) || isSensitiveAutomation(target.id)) {
      return { kind: 'strong', rule: 'sensitive_input', target: [target.name, target.id].filter(Boolean).join(' ') }
    }
    return null
  }
  if (action === 'press_key' || action === 'browser_key') {
    const tokens = keyTokens(step)
    if (!tokens.length) return null
    if (hasCombo(tokens, ['alt', 'f4']) || hasCombo(tokens, ['ctrl', 'q']) || hasCombo(tokens, ['ctrl', 'f4']) || hasCombo(tokens, ['shift', 'delete'])) {
      return { kind: 'strong', rule: 'dangerous_key', target: tokens.join('+') }
    }
    if (hasCombo(tokens, ['ctrl', 'w'])) return { kind: 'weak', rule: 'weak_key', target: tokens.join('+') }
    return null
  }
  if (action === 'close_window') {
    const hwnd = hwndOfStep(step)
    const hiddenWindow = hwnd !== null && typeof options.isHidden === 'function' && !!options.isHidden(hwnd)
    const ownedWindow = hwnd !== null && typeof options.isOwned === 'function' && !!options.isOwned(hwnd)
    if (hiddenWindow || ownedWindow) return null
    return { kind: 'strong', rule: 'close_window', target: hwnd !== null ? `hwnd:${hwnd}` : '' }
  }
  if (action === 'browser_dialog') {
    if (step.accept === true) return { kind: 'strong', rule: 'browser_dialog_accept', target: '' }
    return null
  }
  if (action === 'browser_upload') {
    return { kind: 'strong', rule: 'browser_upload', target: '' }
  }
  return null
}

/**
 * Check the confirmation gate for a single request or a batch.
 * @param {unknown} raw
 * @param {{lookupTarget?:Function, lookupBrowserTarget?:Function, isHidden?:Function, isOwned?:Function}} [options]
 * @returns {{ok:true, confirmUsed:boolean, confirmCheck:null|'confirmed'|'weak_target'|'unknown_target'}|{ok:false, code:'confirmation_required', field:'confirm', rule:string, message:string}}
 */
export function checkConfirmation(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: true, confirmUsed: false, confirmCheck: null }
  const opts = options && typeof options === 'object' ? options : {}
  const confirmed = raw.confirm === true
  const steps = Array.isArray(raw.actions) ? raw.actions : [raw]
  let check = null
  const raise = next => {
    if (next === 'confirmed') {
      check = next
      return
    }
    if (check === 'confirmed') return
    const ranks = { weak_target: 2, unknown_target: 1 }
    if (check === null || (ranks[next] ?? 0) > (ranks[check] ?? 0)) check = next
  }
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue
    const verdict = classifyStep(step, opts)
    if (!verdict) continue
    if (verdict.kind === 'strong') {
      if (confirmed) {
        raise('confirmed')
        continue
      }
      return {
        ok: false,
        code: 'confirmation_required',
        field: 'confirm',
        rule: verdict.rule,
        message: `step ${i} (${step.action}) needs confirmation (rule: ${verdict.rule}${verdict.target ? `, target: "${verdict.target}"` : ''}). Nothing was sent. Ask the user, then resend with top-level confirm:true.`,
      }
    }
    if (verdict.kind === 'weak') raise('weak_target')
    else if (verdict.kind === 'unknown') raise('unknown_target')
  }
  return { ok: true, confirmUsed: confirmed, confirmCheck: check }
}

/**
 * Turn a tool request into a safe win-pilot request.
 * @param {unknown} raw
 * @param {object} [options] lookup helpers for the confirmation gate (see checkConfirmation)
 * @returns {{ok:true, request:object, confirmUsed:boolean, confirmCheck:string|null}|{ok:false, message:string, field?:string, code?:string, rule?:string}}
 */
export function sanitizeRequest(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('request must be an object')

  const topForbidden = forbiddenPolicyField(raw)
  if (topForbidden) return fail(`field "${topForbidden}" is not allowed in background-only mode`, topForbidden)

  let request
  if (Array.isArray(raw.actions)) {
    if (raw.actions.length === 0) return fail('actions must not be empty', 'actions')
    if (raw.actions.length > MAX_BATCH_ACTIONS) return fail(`actions may contain at most ${MAX_BATCH_ACTIONS} steps`, 'actions')
    const steps = []
    for (let i = 0; i < raw.actions.length; i++) {
      const result = sanitizeStep(raw.actions[i], i)
      if (!result.ok) return result
      steps.push(result.value)
    }
    request = { action: 'batch', actions: steps, focus_policy: 'yield' }
  } else {
    const result = sanitizeStep(raw, 0)
    if (!result.ok) return result
    request = result.value
  }

  const confirmation = checkConfirmation(raw, options)
  if (!confirmation.ok) {
    return {
      ok: false,
      message: confirmation.message,
      field: confirmation.field,
      code: confirmation.code,
      rule: confirmation.rule,
    }
  }
  return {
    ok: true,
    request,
    confirmUsed: confirmation.confirmUsed,
    confirmCheck: confirmation.confirmCheck,
  }
}

function scan(value, predicate, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return false
  if (predicate(value)) return true
  if (Array.isArray(value.steps) && value.steps.some(step => scan(step, predicate, depth + 1))) return true
  if (value.post_action_observation && scan(value.post_action_observation, predicate, depth + 1)) return true
  return false
}

function addElementAliases(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return
  if (Array.isArray(value.elements)) {
    for (const element of value.elements) {
      if (!element || typeof element !== 'object') continue
      if (element.element_index === undefined && element.index !== undefined) element.element_index = element.index
      if (element.index === undefined && element.element_index !== undefined) element.index = element.element_index
    }
  }
  if (Array.isArray(value.steps)) for (const step of value.steps) addElementAliases(step, depth + 1)
  if (value.post_action_observation) addElementAliases(value.post_action_observation, depth + 1)
}

function isSensitiveElement(element) {
  if (element.password === true) return true
  const name = typeof element.name === 'string' ? element.name : ''
  const automation = typeof element.automation_id === 'string'
    ? element.automation_id
    : typeof element.automationId === 'string' ? element.automationId : ''
  return isSensitiveName(name) || isSensitiveAutomation(automation)
}

function redactSensitiveElement(element) {
  if (!element || typeof element !== 'object') return
  if (!isSensitiveElement(element)) return
  let originalLength = 0
  for (const field of ['value', 'text', 'value_preview']) {
    const current = element[field]
    if (typeof current === 'string' && current && current !== '[redacted]' && current !== '[password]') {
      originalLength = Math.max(originalLength, current.length)
      element[field] = '[redacted]'
    }
  }
  if (originalLength > 0) {
    element.redacted = true
    if (element.length === undefined) element.length = originalLength
  }
}

function redactSensitiveElements(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return
  if (Array.isArray(value.elements)) {
    for (const element of value.elements) redactSensitiveElement(element)
  }
  if (Array.isArray(value.steps)) for (const step of value.steps) redactSensitiveElements(step, depth + 1)
  if (value.post_action_observation) redactSensitiveElements(value.post_action_observation, depth + 1)
}

/**
 * Mark results the caller must stop on. The engine already stops by itself;
 * this adds a stable, explicit signal on top of the raw win-pilot result.
 * It also adds an element_index alias to elements, since win-pilot reports
 * them as `index` but accepts `element_index` in actions, and redacts values
 * of sensitive elements (password / secret field names).
 */
export function applyResultPolicy(result) {
  if (!result || typeof result !== 'object') return result
  const out = { ...result }
  addElementAliases(out)
  redactSensitiveElements(out)
  const focusChanged = scan(out, value => value.focus_changed === true)
  const backgroundUnavailable = scan(out, value =>
    value.error_code === 'background_unavailable' || value.error_code === 'foreground_required')
  const policy = {}
  if (focusChanged) {
    policy.stopped = true
    policy.reason = 'foreground_changed'
    policy.note = 'The foreground window changed during a background action; win-pilot stopped and no further steps were sent. Re-observe before continuing; do not switch to foreground input.'
  }
  if (backgroundUnavailable) {
    policy.needs_foreground = true
    policy.note = 'The target has no background path; the action was not executed with foreground input. Ask the user before any foreground approach.'
  }
  if (Object.keys(policy).length > 0) {
    out.desk_policy = policy
    out.retry = 'never'
  }
  return out
}

export const HELP_TEXT = [
  'desk — 严格后台 Windows 操控（不置前、不动鼠标、不发送前台输入）。',
  '单步: {action, params:{...}}；批量: {actions:[{action,...}]}（≤20 步，失败/不确定即停；隐藏窗口只能单步，含 launch_hidden 或隐藏 hwnd 的 batch 会被本地拒绝）。',
  '常用桌面动作:',
  '- list_windows {fields:"hwnd,title,foreground,pid,process_name"} / list_apps',
  '- get_window_state {hwnd, disable_diffing:true} → 元素树 + snapshot_id + 截图路径（元素序号用 index，动作传 element_index，二者已互为别名）',
  '- click {hwnd, element_index, snapshot_id} 或 {hwnd, x, y, expected_name}',
  '- set_value {hwnd, element_index, value, snapshot_id} / type_text {hwnd, text, element_index?}',
  '- press_key {hwnd, key:"ctrl+a"} / scroll {hwnd, direction:"down", amount?} / wait {ms}',
  '- launch_app {name:"notepad"|"msedge", url?, args?}（浏览器强制 headless，activate 恒 false）',
  '- launch_hidden {name:"C:\\\\path\\\\app.exe", args?, waitMs?} → 隔离隐藏桌面启动（用户看不到、不抢焦点），返回 window.hwnd；之后用该 hwnd 调 get_window_state/click/set_value/type_text/close_window 自动走隐藏桌面（隐藏窗口只支持单步，不要放进 batch）。',
  '- screenshot {window:{hwnd}} / get_window {hwnd} / close_window {hwnd} / get_app_identity',
  '- ocr {hwnd, x?, y?, width?, height?}（只读）：WGC 原图 → Windows OCR（zh-Hans），返回窗口局部的 {lines:[{text,x,y,w,h}], image_size}；x/y 为窗口局部坐标（可选裁剪）；敏感行 text 置为 [redacted]（保留 redacted:true 与 length）；不进确认门。',
  '可选显示缩图: 顶层加 maxDim（64–8192，1280=长边≤1280/短边≤720）把结果 PNG 截图另存缩图并指向 screenshot.path，保留 original_path/image_width/image_height/scale（原图/width/height/screenshot_id/rect 不改；隐藏窗口 JPEG 跳过）；默认不缩放。缩图后坐标 click/double_click 的 x/y 按像素中心自动换算回原图，越界报 invalid_coordinates；优先用 element_index。',
  '无头浏览器: 先 launch_app {name:"msedge", url:"https://..."} → 返回 browser:{endpoint, tab_id};',
  '  然后 browser_state {browser_endpoint, tab_id}; browser_click {..., browser_element:"@e1"};',
  '  browser_type {..., browser_element:"@eN", text:"..."}; browser_read {..., tab_id};',
  '  browser_tabs {browser_endpoint, include_url:true}; browser_shutdown {browser_endpoint}.',
  '规则: 输入动作必须带窗口目标；dispatch 固定 background；focus_policy 固定 yield；',
  'dispatch:foreground / activate:true / strategy:event / focus_policy≠yield 会被拒绝。',
  '返回 focus_changed:true 或 background_unavailable 时停手并报告，不要改用前台输入。',
  '确认门: 高危动作需顶层 confirm:true（仅用户当轮明确同意后才可带）；否则本地返回 error_code:"confirmation_required"、retry:"after_confirmation"、actionSent:false（confirm 不透传给 win-pilot）。',
  '  命中规则: 强词目标（付款/支付/转账/购买/下单/删除/清空/注销/卸载/登录/授权/安装/发送消息；英文 pay/buy/purchase/transfer/delete/remove/uninstall/install/log in/sign in/authorize；单独的「发送」/send 不算；automation_id 无词边界匹配驼峰英文如 deleteButton）；',
  '  敏感字段输入（密码/验证码/令牌/密钥/私钥/卡号/OTP；automation_id 无词边界子串匹配；窗口级输入 type_text/set_value 查 window.title）；关闭非进程自启动且非隐藏的窗口；press_key/browser_key 的 alt+f4/ctrl+q/ctrl+f4/shift+delete；browser_dialog accept:true；browser_upload。',
  '  查不到目标名默认放行并审计记 confirm_check:"unknown_target"；弱词（确认/确定/允许/继续/OK/confirm/allow/continue）只记警告；无头浏览器点击类与 browser_close/browser_shutdown 放行。',
  '  敏感元素（name 命中敏感词、automation_id 无词边界命中或 password:true）的 value/text/value_preview 在结果里替换为 [redacted]（保留 name 与 length）。',
  '动作审计: ~/.dsh/audit/desk-pilot-actions.jsonl（环境变量 DESK_PILOT_AUDIT_FILE=off 关闭，或设为其他路径；5MB 轮转 .1；不含 text/value 明文）。',
].join('\n')
