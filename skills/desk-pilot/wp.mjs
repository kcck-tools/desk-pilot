#!/usr/bin/env node
// wp.mjs — upstream win-pilot 的薄封装（补充通道，覆盖白名单外动作）
//
// 为什么不用 `win-pilot request` CLI：win-pilot 0.7.x 的 CLI 做过 browser_* 动作后
// 进程要挂 ~5 分钟才退出（内部 CDP 空闲定时器没释放）。这里直接调它的 runtime API，
// 结果打印完立刻 process.exit()。
//
// 用法（PowerShell 7）：
//   node wp.mjs '{"action":"list_windows","fields":"hwnd,title,foreground"}'
//   '{"action":"..."}' | node wp.mjs -
//   node wp.mjs @C:\path\payload.json          （@ 开头 = 从 UTF-8 文件读 JSON）
//   node wp.mjs --version
//   node wp.mjs --close-browser <ws-endpoint>  （跨进程关掉 headless Edge：发 CDP Browser.close）
//
// 输出：stdout 一行 JSON（win-pilot 原始返回，UTF-8）。
// 退出码：0 = 返回 ok !== false；1 = ok:false / 运行时报错；2 = 环境问题（找不到 win-pilot 包 / 参数错）。
//
// 确认门（2026-12-28）：desk-pilot 白名单内动作套用 desk-pilot policy 的确认门
// （高危动作未带顶层 confirm:true → confirmation_required + retry:"after_confirmation"）；
// 白名单外动作（剪贴板、minimize_window 等）不受护栏保护。找不到 policy 时只对结构性
// 高危动作 fail-closed，其余放行并在 stderr 警告。confirm 由本脚本消耗，不透传 win-pilot。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const requireFromHere = createRequire(import.meta.url)

function fail(msg, code = 2) {
  process.stderr.write('wp.mjs: ' + msg + '\n')
  process.exit(code)
}

function packageCandidates() {
  const out = []
  if (process.env.WIN_PILOT_PKG) out.push(process.env.WIN_PILOT_PKG)
  try {
    out.push(path.dirname(requireFromHere.resolve('win-pilot/package.json')))
  } catch { /* win-pilot is not installed as a dependency */ }
  const sep = process.platform === 'win32' ? ';' : ':'
  const pathDirs = (process.env.PATH || '').split(sep).filter(Boolean)
  for (const d of pathDirs) {
    out.push(path.join(d, 'node_modules', 'win-pilot'))
    out.push(path.join(d, '..', 'node_modules', 'win-pilot'))
  }
  const home = os.homedir()
  if (process.platform === 'win32') {
    out.push(path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules', 'win-pilot'))
    out.push(path.join(home, 'AppData', 'Local', 'Programs', 'nodejs', 'node_modules', 'win-pilot'))
  } else {
    out.push(path.join(home, '.npm-global', 'lib', 'node_modules', 'win-pilot'))
    out.push('/usr/local/lib/node_modules/win-pilot')
    out.push('/usr/lib/node_modules/win-pilot')
  }
  return [...new Set(out)]
}

function findPackage() {
  for (const dir of packageCandidates()) {
    if (fs.existsSync(path.join(dir, 'lib', 'runtime.js'))) return dir
  }
  return null
}

// ---------------------------------------------------------------------------
// 确认门（desk-pilot policy 可用时复用；否则结构高危兜底）
// ---------------------------------------------------------------------------

function policyCandidates() {
  const out = []
  if (process.env.DESK_PILOT_DIR) out.push(path.join(process.env.DESK_PILOT_DIR, 'src', 'policy.js'))
  if (process.env.DESK_PILOT_ENGINE) out.push(path.join(path.dirname(process.env.DESK_PILOT_ENGINE), 'policy.js'))
  out.push(path.resolve(HERE, '..', '..', 'src', 'policy.js'))
  return [...new Set(out)]
}

async function loadPolicy() {
  for (const file of policyCandidates()) {
    try {
      if (!fs.existsSync(file)) continue
      const mod = await import(pathToFileURL(file).href)
      if (mod && Array.isArray(mod.ALLOWED_ACTIONS) && typeof mod.checkConfirmation === 'function') return mod
    } catch { /* try next candidate */ }
  }
  return null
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

/** Structural high-risk rules used only when the desk-pilot policy module cannot be loaded. */
function fallbackStructuralVerdict(step) {
  const action = step?.action
  if (action === 'close_window') return { rule: 'close_window', message: 'close_window needs confirmation in the fallback gate.' }
  if (action === 'press_key' || action === 'browser_key') {
    const tokens = keyTokens(step)
    if (hasCombo(tokens, ['alt', 'f4']) || hasCombo(tokens, ['ctrl', 'q']) || hasCombo(tokens, ['ctrl', 'f4']) || hasCombo(tokens, ['shift', 'delete'])) {
      return { rule: 'dangerous_key', message: 'This key combination needs confirmation.' }
    }
  }
  if (action === 'browser_dialog' && step?.accept === true) return { rule: 'browser_dialog_accept', message: 'Accepting a browser dialog needs confirmation.' }
  if (action === 'browser_upload') return { rule: 'browser_upload', message: 'browser_upload needs confirmation.' }
  return null
}

function confirmationRejection(payload, gate, index) {
  const action = Array.isArray(payload.actions) ? 'batch' : (typeof payload.action === 'string' ? payload.action : '')
  const rawMessage = gate.message || 'This action needs confirmation. Ask the user, then resend with top-level confirm:true.'
  const message = index >= 0 && !/^step \d+/i.test(rawMessage) ? `step ${index}: ${rawMessage}` : rawMessage
  return {
    ok: false,
    action,
    error_code: 'confirmation_required',
    field: 'confirm',
    ...(gate.rule ? { rule: gate.rule } : {}),
    outcome: 'not_executed',
    actionSent: false,
    retry: 'after_confirmation',
    message,
  }
}

/**
 * Returns null when the request may proceed (confirm is stripped before
 * win-pilot sees it), or a rejection object. With the policy module present,
 * only actions in the desk-pilot allowlist are checked (wp.mjs exists for
 * actions outside that allowlist); without it only structural high-risk actions
 * are refused and everything else proceeds with a stderr warning.
 */
async function checkWpGate(payload) {
  const confirmed = payload.confirm === true
  const steps = Array.isArray(payload.actions) ? payload.actions : [payload]
  const policy = await loadPolicy()
  if (policy) {
    const allowed = new Set(Array.isArray(policy.ALLOWED_ACTIONS) ? policy.ALLOWED_ACTIONS : [])
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue
      if (!allowed.has(step.action)) continue
      const verdict = policy.checkConfirmation({ confirm: confirmed, actions: [step] }, {})
      if (verdict && verdict.ok === false) return confirmationRejection(payload, verdict, i)
    }
    return null
  }
  process.stderr.write('wp.mjs: desk-pilot policy not found; confirmation gate fallback active (structural high-risk only)\n')
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue
    const verdict = fallbackStructuralVerdict(step)
    if (verdict && !confirmed) {
      return confirmationRejection(payload, { ...verdict, message: `${verdict.message} Ask the user, then resend with top-level confirm:true.` }, i)
    }
  }
  return null
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', c => chunks.push(c))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

function exitAfterWrite(text, code) {
  let done = false
  const finish = () => { if (!done) { done = true; process.exit(code) } }
  const guard = setTimeout(finish, 8000)
  if (guard.unref) guard.unref()
  process.stdout.write(text + '\n', finish)
}

const argv = process.argv.slice(2)

// --- 无 payload 的小工具模式 ---
if (argv[0] === '--version' || argv[0] === '-v') {
  const dir = findPackage()
  if (!dir) fail('win-pilot package not found (set WIN_PILOT_PKG to its directory)')
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  process.stdout.write(`${pkg.version} (${dir})\n`)
  process.exit(0)
}

if (argv[0] === '--close-browser') {
  const endpoint = argv[1]
  if (!endpoint || !/^ws:\/\/127\.0\.0\.1:\d+\//.test(endpoint)) fail('usage: node wp.mjs --close-browser ws://127.0.0.1:<port>/devtools/browser/<id>')
  const ws = new WebSocket(endpoint)
  const done = (ok, note) => exitAfterWrite(JSON.stringify({ ok, closed_browser: ok, endpoint, note }), ok ? 0 : 1)
  const timer = setTimeout(() => done(false, 'timeout waiting for Browser.close reply'), 5000)
  ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })))
  ws.addEventListener('message', ev => { try { const m = JSON.parse(ev.data); if (m.id === 1) { clearTimeout(timer); done(true, 'Browser.close sent') } } catch { /* ignore */ } })
  ws.addEventListener('close', () => { clearTimeout(timer); done(true, 'socket closed') })
  ws.addEventListener('error', () => { clearTimeout(timer); done(false, 'websocket error') })
} else {
  // --- 正常请求模式 ---
  let payloadText
  if (argv[0] === '-') payloadText = await readStdin()
  else if (argv[0] && argv[0].startsWith('@')) {
    try { payloadText = fs.readFileSync(argv[0].slice(1), 'utf8') } catch (e) { fail('cannot read payload file: ' + e.message) }
  } else payloadText = argv[0] ?? ''

  payloadText = payloadText.replace(/^\uFEFF/, '').trim()
  if (!payloadText) fail('missing payload. usage: node wp.mjs \'{"action":"list_windows","fields":"hwnd,title,foreground"}\'  (or "-" for stdin)')

  let payload
  try { payload = JSON.parse(payloadText) } catch (e) { fail('payload is not valid JSON: ' + e.message) }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('payload must be a JSON object')

  const gate = await checkWpGate(payload)
  if (gate) {
    exitAfterWrite(JSON.stringify(gate), 1)
  } else {
    delete payload.confirm
    if (Array.isArray(payload.actions)) {
      for (const step of payload.actions) if (step && typeof step === 'object') delete step.confirm
    }

    const dir = findPackage()
    if (!dir) fail('win-pilot package not found (install: npm install -g win-pilot; or set WIN_PILOT_PKG)')

    let mod
    try { mod = await import(pathToFileURL(path.join(dir, 'lib', 'runtime.js')).href) }
    catch (e) { fail('cannot import win-pilot runtime: ' + (e && e.message ? e.message : e)) }

    let result
    try {
      const rt = mod.createWinPilotRuntime({})
      result = await rt.run(payload)
    } catch (e) {
      result = { ok: false, action: payload.action, error: 'wp.mjs exception', message: e && e.message ? e.message : String(e) }
    }
    const ok = !(result && result.ok === false)
    exitAfterWrite(JSON.stringify(result), ok ? 0 : 1)
  }
}
