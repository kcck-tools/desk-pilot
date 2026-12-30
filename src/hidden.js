/**
 * Hidden-desktop mode.
 *
 * Windows still creates a hidden desktop for apps that would otherwise bring
 * themselves to the front (Win11 Notepad, WPF apps, some UWP/Electron apps).
 * The helper process is built from copylee711/dsh-computer-use (MIT) and runs
 * the UIA/background actions on a worker thread attached to that desktop.
 *
 * The user's desktop, foreground window and mouse never see these windows.
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const DEFAULT_HELPER = fileURLToPath(new URL('../helper/desk-pilot-helper.exe', import.meta.url))

// Default is isolated per Node process (engine instance): two clients
// never list or close each other's hidden windows.
// Set DESK_PILOT_HIDDEN_DESKTOP to intentionally share one hidden desktop.
const HIDDEN_DESKTOP_RE = /^[A-Za-z0-9._-]{1,64}$/

function normalizeDesktopName(name) {
  if (typeof name !== 'string') return null
  const value = name.trim()
  if (!value) return null
  if (!HIDDEN_DESKTOP_RE.test(value)) {
    throw new Error('Desktop names must be 1-64 characters from A-Z a-z 0-9 . _ - (desktop name only, without the WinSta0 prefix).')
  }
  return value
}

export function resolveHiddenDesktopName({ env = process.env, pid = process.pid, suffix = randomUUID().slice(0, 8) } = {}) {
  const explicit = normalizeDesktopName(env?.DESK_PILOT_HIDDEN_DESKTOP)
  if (explicit) return explicit
  return `DeskPilotHidden-${pid}-${suffix}`
}

function toHwnd(req) {
  const raw = req?.hwnd ?? req?.window?.hwnd ?? req?.window?.id ?? req?.window?.handle
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function fail(action, error_code, message, extra = {}) {
  return {
    ok: false,
    action,
    hidden: true,
    error_code,
    outcome: 'not_executed',
    actionSent: false,
    retry: 'reobserve',
    message,
    ...extra,
  }
}

function withAliases(elements) {
  if (!Array.isArray(elements)) return []
  return elements.map((element, i) => {
    const out = { ...element, index: i + 1, element_index: i + 1 }
    if (out.password === true) out.value = '[password]'
    return out
  })
}

function mapBackground(action, raw) {
  const performed = raw?.performed === true
  if (!performed) {
    return fail(action, 'background_unavailable', 'The hidden-desktop control has no background path for this action; nothing was sent.', { helper: raw || null })
  }
  return {
    ok: true,
    action,
    hidden: true,
    outcome: raw?.verified === true ? 'verified' : 'completed',
    actionSent: true,
    ...raw,
  }
}

function formatArgs(args) {
  if (Array.isArray(args)) {
    return args.map(arg => {
      const text = String(arg)
      return /\s/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
    }).join(' ')
  }
  return typeof args === 'string' ? args : ''
}

function resolveProgram(req) {
  const raw = req?.path ?? req?.name
  if (typeof raw !== 'string' || !raw.trim()) return null
  const value = raw.trim().replace(/^"|"$/g, '')
  if (fs.existsSync(value) && fs.statSync(value).isFile()) return path.resolve(value)
  if (path.isAbsolute(value)) return null
  const candidates = []
  if (process.platform === 'win32') {
    candidates.push(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', value),
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', value + '.exe'),
      path.join(process.env.SystemRoot || 'C:\\Windows', value),
      path.join(process.env.SystemRoot || 'C:\\Windows', value + '.exe'),
    )
    try {
      const found = execFileSync('where.exe', [value], { encoding: 'utf8', windowsHide: true, timeout: 3000 })
        .split(/\r?\n/).map(line => line.trim()).find(line => line && fs.existsSync(line))
      if (found) candidates.unshift(found)
    } catch { /* not on PATH */ }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.resolve(candidate)
  }
  return null
}

export class HiddenDesktop {
  constructor({ helperExe = DEFAULT_HELPER, desktopName, env = process.env } = {}) {
    this.helperExe = helperExe
    this.desktopName = normalizeDesktopName(desktopName) || resolveHiddenDesktopName({ env })
    this.proc = null
    this.nextId = 1
    this.pending = new Map()
    this.windows = new Map()
    this.snapshots = new Map()
    this.latest = new Map()
    this.used = false
  }

  get active() { return this.used }

  async ensure() {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return
    if (!fs.existsSync(this.helperExe)) throw new Error(`hidden helper not found: ${this.helperExe}`)
    this.pending = new Map()
    this.nextId = 1
    const proc = spawn(this.helperExe, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DESK_PILOT_HIDDEN_DESKTOP: this.desktopName },
    })
    this.proc = proc
    const lines = readline.createInterface({ input: proc.stdout })
    lines.on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (!message || message.event) return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.ok === false) pending.reject(new Error(message.error || 'hidden helper error'))
      else pending.resolve(message.result)
    })
    proc.stderr.on('data', () => { /* helper diagnostics are not part of the reply */ })
    const onExit = () => {
      if (this.proc === proc) this.proc = null
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('hidden helper exited'))
      }
      this.pending.clear()
    }
    proc.on('error', error => {
      if (this.proc === proc) this.proc = null
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      this.pending.clear()
    })
    proc.on('exit', onExit)
    await this.call('ping', {}, 5000)
  }

  call(cmd, args = {}, timeoutMs = 30000) {
    const proc = this.proc
    if (!proc || proc.exitCode !== null) return Promise.reject(new Error('hidden helper is not running'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`hidden helper timed out on ${cmd}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async callDesktop(request, timeoutMs = 20000) {
    await this.ensure()
    return this.call('desktop_call', { request, timeoutMs }, timeoutMs + 2000)
  }

  isHidden(hwnd) {
    return hwnd !== null && this.windows.has(Number(hwnd))
  }

  async launch(req) {
    const program = resolveProgram(req)
    if (!program) {
      return { ok: false, action: 'launch_hidden', hidden: true, error_code: 'program_not_found', outcome: 'not_executed', actionSent: false, message: `Could not resolve a program file for ${JSON.stringify(req.name ?? req.path)}. Pass an absolute .exe path.` }
    }
    await this.ensure()
    const waitMs = Number(req.waitMs ?? 8000)
    const result = await this.call('desktop_launch', {
      path: program,
      args: formatArgs(req.args),
      dir: typeof req.dir === 'string' ? req.dir : path.dirname(program),
      waitMs,
    }, Math.max(12000, waitMs + 8000))
    this.used = true
    const window = result?.window
    if (!window?.hwnd) {
      return {
        ok: true,
        action: 'launch_hidden',
        hidden: true,
        pid: result?.pid ?? null,
        program,
        window: null,
        hidden_desktop: this.desktopName,
        outcome: 'started_no_window',
        message: 'The process started on the hidden desktop, but no top-level window appeared within waitMs. Packaged apps such as Win11 Notepad may not create a window on a hidden desktop; use a classic .exe or a visible window with background dispatch.',
      }
    }
    this.windows.set(Number(window.hwnd), window)
    return {
      ok: true,
      action: 'launch_hidden',
      hidden: true,
      pid: result?.pid ?? null,
      program,
      window: { ...window, hidden: true },
      hidden_desktop: this.desktopName,
      message: 'Started on the hidden desktop; it is not visible and cannot take the user\'s foreground. Use the returned hwnd with get_window_state/click/set_value/type_text.',
    }
  }

  async listWindows() {
    if (!this.used) return []
    const rows = await this.callDesktop({ cmd: 'windows' }, 15000).catch(() => [])
    const list = Array.isArray(rows) ? rows : []
    for (const row of list) if (row?.hwnd) this.windows.set(Number(row.hwnd), row)
    return list.map(row => ({ ...row, hidden: true }))
  }

  resolveElement(req, hwnd) {
    const snapshotId = typeof req.snapshot_id === 'string' && req.snapshot_id
      ? req.snapshot_id
      : this.latest.get(hwnd)
    const snapshot = snapshotId ? this.snapshots.get(snapshotId) : undefined
    if (!snapshot || snapshot.hwnd !== hwnd) {
      return { error: fail(req.action, 'snapshot_required', 'Re-observe the hidden window with get_window_state first, then pass snapshot_id + element_index.', { retry: 'reobserve' }) }
    }
    const index = Number(req.element_index ?? req.index)
    const element = Number.isFinite(index) ? snapshot.elements.find(item => item.element_index === index) : undefined
    if (!element) {
      return { error: fail(req.action, 'element_not_found', 'No element with that index exists in the saved snapshot; re-observe and use a fresh element_index.', { retry: 'reobserve' }) }
    }
    return { snapshot, element, snapshotId }
  }

  async getWindowState(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('get_window_state', 'target_required', 'A hidden hwnd is required.')
    const ui = await this.callDesktop({ cmd: 'ui', hwnd, includeText: true, maxNodes: 400, timeoutMs: 8000 }, 15000)
    if (ui?.error) return fail('get_window_state', 'ui_unavailable', String(ui.error), { helper: ui })
    const elements = withAliases(ui?.elements)
    const snapshotId = randomUUID()
    this.snapshots.set(snapshotId, { hwnd, pid: ui?.pid, elements })
    this.latest.set(hwnd, snapshotId)
    if (ui?.hwnd) this.windows.set(hwnd, { ...ui })
    return {
      ok: true,
      action: 'get_window_state',
      hidden: true,
      hwnd,
      pid: ui?.pid ?? null,
      title: ui?.title ?? '',
      exe: ui?.exe ?? '',
      path: ui?.path ?? '',
      x: ui?.x ?? null,
      y: ui?.y ?? null,
      width: ui?.width ?? null,
      height: ui?.height ?? null,
      minimized: ui?.minimized === true,
      elements,
      snapshot_id: snapshotId,
    }
  }

  async click(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('click', 'target_required', 'A hidden hwnd is required.')
    const resolved = this.resolveElement(req, hwnd)
    if (resolved.error) return resolved.error
    const element = resolved.element
    const args = { cmd: 'act_bg', hwnd, action: 'click' }
    if (element.runtimeId) args.runtimeId = element.runtimeId
    else { args.x = Math.round(element.x + element.width / 2); args.y = Math.round(element.y + element.height / 2) }
    const raw = await this.callDesktop(args, 15000)
    return mapBackground('click', raw)
  }

  async setValue(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('set_value', 'target_required', 'A hidden hwnd is required.')
    const resolved = this.resolveElement(req, hwnd)
    if (resolved.error) return resolved.error
    const raw = await this.callDesktop({
      cmd: 'act',
      hwnd,
      pid: resolved.snapshot.pid,
      runtimeId: resolved.element.runtimeId,
      action: 'set_value',
      value: String(req.value ?? ''),
      background: true,
    }, 15000)
    if (raw?.performed !== true) {
      return fail('set_value', 'background_unavailable', 'The control did not accept ValuePattern.set_value; nothing was sent.', { helper: raw || null })
    }
    return { ok: true, action: 'set_value', hidden: true, outcome: raw.verified === true ? 'verified' : 'completed', actionSent: true, ...raw }
  }

  async typeText(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('type_text', 'target_required', 'A hidden hwnd is required.')
    if (req.snapshot_id === undefined && req.element_index === undefined && req.index === undefined) {
      return fail('type_text', 'element_required', 'Hidden-desktop typing needs element_index from get_window_state (the control to type into).')
    }
    const resolved = this.resolveElement(req, hwnd)
    if (resolved.error) return resolved.error
    const element = resolved.element
    const raw = await this.callDesktop({
      cmd: 'act_bg',
      hwnd,
      ...(element.runtimeId ? { runtimeId: element.runtimeId } : { x: Math.round(element.x + element.width / 2), y: Math.round(element.y + element.height / 2) }),
      action: 'type',
      text: String(req.text ?? ''),
      replace: req.replace === true,
    }, 15000)
    return mapBackground('type_text', raw)
  }

  async scroll(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('scroll', 'target_required', 'A hidden hwnd is required.')
    const amount = Math.max(1, Math.min(30, Number(req.amount ?? req.scroll_amount ?? 3) || 3))
    const direction = req.direction ?? 'down'
    const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0
    const dy = direction === 'down' ? amount : direction === 'up' ? -amount : 0
    const resolved = req.element_index !== undefined || req.index !== undefined ? this.resolveElement(req, hwnd) : null
    if (resolved?.error) return resolved.error
    const args = { cmd: 'act_bg', hwnd, action: 'scroll', dx, dy }
    if (resolved?.element?.runtimeId) args.runtimeId = resolved.element.runtimeId
    else {
      const win = this.windows.get(hwnd)
      if (win) { args.x = Math.round((win.x ?? 0) + (win.width ?? 0) / 2); args.y = Math.round((win.y ?? 0) + (win.height ?? 0) / 2) }
    }
    const raw = await this.callDesktop(args, 15000)
    return mapBackground('scroll', raw)
  }

  async pressKey() {
    return fail('press_key', 'background_unavailable', 'Key presses are not supported for hidden-desktop windows. Use set_value/type_text, or operate a visible window.')
  }

  async screenshot(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('screenshot', 'target_required', 'A hidden hwnd is required.')
    let win = this.windows.get(hwnd)
    if (!win) {
      await this.listWindows().catch(() => [])
      win = this.windows.get(hwnd)
    }
    if (!win || !Number(win.width) || !Number(win.height)) {
      return fail('screenshot', 'window_not_found', 'The hidden window is not known; call get_window_state or list_windows first.')
    }
    const raw = await this.callDesktop({
      cmd: 'screenshot',
      printHwnd: hwnd,
      x: Number(win.x ?? 0),
      y: Number(win.y ?? 0),
      width: Number(win.width),
      height: Number(win.height),
      quality: 80,
    }, 12000)
    if (!raw?.data) return fail('screenshot', 'capture_failed', 'The hidden helper returned no image data.', { helper: raw || null })
    const file = path.join(os.tmpdir(), `desk-pilot-hidden-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`)
    const data = Buffer.from(raw.data, 'base64')
    fs.writeFileSync(file, data)
    return {
      ok: true,
      action: 'screenshot',
      hidden: true,
      screenshot: { path: file, width: raw.width ?? null, height: raw.height ?? null, media_type: 'image/jpeg', via: raw.via ?? null },
      note: 'Hidden-desktop capture uses PrintWindow; some apps (for example WPF) render only their window chrome while hidden. Use get_window_state for the control state.',
    }
  }

  async closeWindow(req) {
    const hwnd = toHwnd(req)
    if (!hwnd) return fail('close_window', 'target_required', 'A hidden hwnd is required.')
    await this.callDesktop({ cmd: 'window_cmd', hwnd, op: 'close' }, 15000)
    this.windows.delete(hwnd)
    this.latest.delete(hwnd)
    return { ok: true, action: 'close_window', hidden: true, outcome: 'completed', actionSent: true, hwnd }
  }

  async dispatch(req, hwnd) {
    const action = req?.action
    switch (action) {
      case 'get_window_state': return this.getWindowState(req)
      case 'click': return this.click(req)
      case 'set_value': return this.setValue(req)
      case 'type_text': return this.typeText(req)
      case 'scroll': return this.scroll(req)
      case 'press_key': return this.pressKey(req)
      case 'screenshot': return this.screenshot(req)
      case 'close_window': return this.closeWindow(req)
      default:
        return fail(action || '', 'unsupported_hidden_action', `Action "${action}" is not supported for hidden-desktop windows. Supported: get_window_state, click, set_value, type_text, scroll, screenshot, close_window.`)
    }
  }

  async close() {
    const proc = this.proc
    if (!proc) return
    try { await this.call('desktop_close', {}, 5000) } catch { /* best effort */ }
    try { proc.stdin.end() } catch { /* best effort */ }
    await new Promise(resolve => {
      const timer = setTimeout(() => { try { proc.kill() } catch { /* best effort */ } resolve() }, 800)
      proc.once('exit', () => { clearTimeout(timer); resolve() })
    })
    if (this.proc === proc) this.proc = null
    this.windows.clear()
    this.snapshots.clear()
    this.latest.clear()
    this.used = false
  }
}

export const hidden = new HiddenDesktop()
