#!/usr/bin/env node
// dp.mjs — desk-pilot 共享引擎的薄封装（命令行与任意 agent 可调用的 GUI 后台通道）
//
// desk-pilot 共享引擎 = win-pilot 0.7.x 运行时 + 代码级硬策略（拒绝前台派发/激活/无目标输入）
// + 隐藏桌面（launch_hidden，把会自抢焦点的程序放到隔离桌面，用户桌面看不到也抢不到）。
//
// 用法（PowerShell 7）：
//   node dp.mjs '{"action":"list_windows","fields":"hwnd,title,foreground"}'
//   '<json>' | node dp.mjs -                    （stdin）
//   node dp.mjs @C:\path\payload.json           （@ 开头 = 从 UTF-8 文件读 JSON）
//   node dp.mjs --help | --version | --status | --stop
//
// 输出：stdout 一行 JSON（executeDesk 的返回）。
// 退出码：0 = ok !== false；1 = ok:false / 运行异常；2 = 环境/参数问题（daemon 起不来：找不到 desk-pilot 引擎 / 桌面名非法，或入参错）。
//
// 实现：自动按需拉起常驻进程 dp-daemon.mjs（持有 desk-pilot 引擎，隐藏窗口/隐藏桌面跨调用存活），
// 本进程只做 HTTP 转发；空闲 30 分钟或 --stop 时 daemon 收工。隐藏桌面名默认
// DeskPilotHidden-<daemon pid>-<随机>，与 DSH 进程的隐藏桌面天然隔离。
// 想共享：拉起前设 DESK_PILOT_HIDDEN_DESKTOP=<name> 然后 dp.mjs --stop 再跑。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DAEMON = path.join(HERE, 'dp-daemon.mjs')
const STATE = path.join(os.tmpdir(), 'desk-pilot-daemon.json')
const LOG = path.join(os.tmpdir(), 'desk-pilot-daemon.log')

const HELP = `dp.mjs — desk-pilot 共享引擎（严格后台：不置前、不动鼠标、不发前台输入）

请求 JSON（与 DSH desk 工具同一套字段）:
  单步  {"action":"...", ...字段}
  批量  {"action":"batch","actions":[...]}   （≤20 步；隐藏窗口只能单步，batch 含隐藏 hwnd 会被拒 batch_hidden_unsupported）
  隐藏桌面 {"action":"launch_hidden","name":"C:\\\\path\\\\app.exe","args":[...],"waitMs":8000}
         → 返回 window.hwnd 与 hidden_desktop；之后带该 hwnd 的 get_window_state / click / set_value /
           type_text / scroll / screenshot / close_window 自动路由到隐藏桌面（跨调用有效，daemon 活着窗口就在）。
常用动作: list_windows, list_apps, get_window_state, click(element_index+snapshot_id 或 x,y+expected_name),
  set_value, type_text, press_key, scroll, select_text, perform_secondary_action, launch_app, launch_hidden,
  close_window, get_window, wait, screenshot, ocr(只读, {hwnd,x?,y?,width?,height?} 窗口局部; 敏感行 text=[redacted]), browser_*。
  可选显示缩图: 顶层 maxDim(64–8192; 1280=长边≤1280/短边≤720) 给结果 PNG 另存缩图并返回 original_path/image_width/image_height/scale，
  默认不缩放；缩图后坐标 click 的 x/y 自动按像素中心换算回原图，越界报 invalid_coordinates。
硬约束（本层直接拒，error_code=disallowed_by_background_policy）: dispatch:foreground / activate:true /
  strategy:event / focus_policy≠yield / recovery≠none / 无窗口目标的输入动作 / activate_window / clipboard / hand_off 等不在白名单的动作。
隐藏桌面限制: 不支持 press_key（background_unavailable）；screenshot 走 PrintWindow，WPF 可能只画边框，
  状态以 get_window_state 为准；Win11 商店版记事本/打包应用可能 started_no_window；密码框值恒为 [password]。
原装 win-pilot 才有的动作（剪贴板、minimize_window、list_displays、cursor_position、stop/resume 等）走同目录 wp.mjs。
确认门: 高危动作（强词目标: 付款/支付/转账/购买/下单/删除/清空/注销/卸载/登录/授权/安装/发送消息；敏感字段输入: 密码/验证码/令牌/密钥/私钥/卡号/OTP；关闭非自启窗口；alt+f4/ctrl+q/ctrl+f4/shift+delete；browser_dialog accept:true；browser_upload）
  未带顶层 confirm:true 时本地返回 error_code=confirmation_required、retry=after_confirmation、actionSent=false；
  仅用户当轮明确同意后顶层加 "confirm":true 重发（confirm 不透传 win-pilot）；单独的「发送」不算强词。
  查不到目标名默认放行并审计记 unknown_target；详情见 references/desktop-details.md「确认门与动作审计」。
退出码: 0 ok!==false；1 ok:false；2 环境/参数（daemon 起不来、入参错）。
`

function fail(msg, code = 2) {
  process.stderr.write('dp.mjs: ' + msg + '\n')
  process.exit(code)
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return null }
}

function httpJson(state, method, pathName, body, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = { 'x-dp-token': state.token }
    if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = data.length }
    const req = http.request({ host: '127.0.0.1', port: state.port, path: pathName, method, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch (e) { reject(new Error('bad daemon response: ' + e.message)) }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('dp daemon timeout after ' + timeoutMs + 'ms')))
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

async function health(state, timeoutMs = 1500) {
  if (!state || !state.port || !state.token) return null
  try {
    const r = await httpJson(state, 'GET', '/health', undefined, timeoutMs)
    return r && r.ok === true && r.pid === state.pid ? r : null
  } catch { return null }
}

function lastLogReason() {
  try {
    const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/import engine failed|engine not found|publish state failed|server error|uncaughtException/.test(lines[i])) {
        const m = lines[i].match(/\] (.*)$/)
        return (m ? m[1] : lines[i]).trim().slice(0, 300)
      }
    }
  } catch { /* ignore */ }
  return ''
}

async function ensureDaemon() {
  let state = readState()
  let h = await health(state)
  if (h) return state
  const before = state?.started_at ?? null
  const child = spawn(process.execPath, [DAEMON], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  let exitCode = null
  let spawnError = null
  child.once('exit', code => { exitCode = code })
  child.once('error', error => { spawnError = error })
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 150))
    if (spawnError) break
    state = readState()
    if (state && (before === null || state.started_at !== before)) {
      h = await health(state, 800)
      if (h) return state
    }
    // 自己拉起的 daemon 非 0 退出（引擎导入失败、桌面名非法等）就别等满 20 秒；
    // exit 0 是并发冷启动时抢输自退的重复 daemon，继续等赢家发布状态。
    if (exitCode !== null && exitCode !== 0) break
  }
  const reason = spawnError
    ? spawnError.message
    : (exitCode !== null && exitCode !== 0 ? `daemon exit ${exitCode}: ${lastLogReason()}` : '')
  throw new Error('dp daemon did not start' + (reason ? ' (' + reason + ')' : '') + '; see ' + LOG)
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', c => chunks.push(c))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

const argv = process.argv.slice(2)

function emit(text) {
  return new Promise(resolve => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    const guard = setTimeout(finish, 8000)
    if (guard.unref) guard.unref()
    process.stdout.write(text + '\n', finish)
  })
}

async function main() {
  if (argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(HELP)
    return 0
  }

  if (argv[0] === '--status') {
    const state = readState()
    const h = await health(state)
    if (!h) { await emit(JSON.stringify({ ok: true, running: false, state_file: STATE })); return 0 }
    await emit(JSON.stringify({ ok: true, running: true, pid: h.pid, started_at: h.started_at, desk_pilot_version: h.desk_pilot_version ?? null, engine: h.engine, node: h.node }))
    return 0
  }

  if (argv[0] === '--stop') {
    const state = readState()
    const h = await health(state)
    if (!h) { await emit(JSON.stringify({ ok: true, stopped: false, note: 'daemon not running' })); return 0 }
    try { await httpJson(state, 'POST', '/stop', {}, 5000) } catch { /* daemon may die mid-response */ }
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 120))
      if (!(await health(state, 400))) break
    }
    await emit(JSON.stringify({ ok: true, stopped: true, pid: state.pid }))
    return 0
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    const state = readState()
    const h = await health(state)
    const info = { ok: true, daemon_running: !!h }
    if (h) {
      info.daemon_pid = h.pid
      info.desk_pilot_version = h.desk_pilot_version ?? null
      info.engine_version = h.engine?.version ?? null
      info.engine_package_dir = h.engine?.package_dir ?? null
    } else {
      try {
        const sp = path.join(HERE, '..', '..', 'package.json')
        info.desk_pilot_version = JSON.parse(fs.readFileSync(sp, 'utf8')).version ?? null
      } catch { /* ignore */ }
    }
    await emit(JSON.stringify(info))
    return 0
  }

  // --- 正常请求模式 ---
  let payloadText
  if (argv[0] === '-') payloadText = await readStdin()
  else if (argv[0] && argv[0].startsWith('@')) {
    try { payloadText = fs.readFileSync(argv[0].slice(1), 'utf8') } catch (e) { fail('cannot read payload file: ' + e.message) }
  } else payloadText = argv[0] ?? ''

  payloadText = payloadText.replace(/^\uFEFF/, '').trim()
  if (!payloadText) fail('missing payload. usage: node dp.mjs \'{"action":"list_windows"}\' (or "-" for stdin)')

  let payload
  try { payload = JSON.parse(payloadText) } catch (e) { fail('payload is not valid JSON: ' + e.message) }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('payload must be a JSON object')

  let state
  try {
    state = await ensureDaemon()
  } catch (e) {
    const message = e && e.message ? e.message : String(e)
    await emit(JSON.stringify({ ok: false, action: payload.action ?? '', error_code: 'dp_daemon_unavailable', error: 'dp.mjs exception', message }))
    return 2
  }
  let result
  try {
    result = await httpJson(state, 'POST', '/run', { payload })
  } catch (e) {
    result = { ok: false, action: payload.action ?? '', error_code: 'dp_transport_error', error: 'dp.mjs exception', message: e && e.message ? e.message : String(e) }
  }
  const ok = !(result && result.ok === false)
  await emit(JSON.stringify(result))
  return ok ? 0 : 1
}

process.exit(await main())