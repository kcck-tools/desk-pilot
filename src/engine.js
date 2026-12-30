/**
 * Engine adapter: locate the installed win-pilot runtime (npm dependency,
 * WIN_PILOT_PKG, or standard global npm paths) and run requests through it.
 * No win-pilot DSH plugin is loaded.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { applyResultPolicy, sanitizeRequest } from './policy.js'
import { hidden } from './hidden.js'
import { SnapshotIndex } from './snapshot-index.js'
import { OwnedWindows } from './owned-windows.js'
import { applyDisplayImagePolicy } from './image-display.js'
import { imageToOriginal, parseMaxDim } from './image-mapping.js'
import { redactOcrLines, runOcrFile, windowOffsetForScreenshot } from './ocr.js'

/** Our policy overrides win-pilot's editable settings for this process. */
export const STRICT_SETTINGS = Object.freeze({
  overlay: false,
  statusPill: false,
  browserHeadlessDefault: true,
  browserControl: true,
  ignoreUserInput: true,
  desktopEnvironment: 'current',
  remoteControlPolicy: 'fallback',
})

const requireFromHere = createRequire(import.meta.url)

export function winPilotCandidates(env = process.env) {
  const out = []
  if (env.WIN_PILOT_PKG) out.push(env.WIN_PILOT_PKG)
  try {
    out.push(path.dirname(requireFromHere.resolve('win-pilot/package.json')))
  } catch { /* win-pilot is not installed as a dependency */ }
  const sep = process.platform === 'win32' ? ';' : ':'
  const pathDirs = (env.PATH || '').split(sep).filter(Boolean)
  for (const dir of pathDirs) {
    out.push(path.join(dir, 'node_modules', 'win-pilot'))
    out.push(path.join(dir, '..', 'node_modules', 'win-pilot'))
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

export function findWinPilot(env = process.env) {
  for (const dir of winPilotCandidates(env)) {
    if (fs.existsSync(path.join(dir, 'lib', 'runtime.js'))) return dir
  }
  return null
}

let runtime = null
let runtimeDir = null
let runtimeVersion = null
let runtimePromise = null
let queue = Promise.resolve()

/** Observed targets for the confirmation gate (identity fields only, LRU-bounded). */
const snapshotIndex = new SnapshotIndex()
/** Windows launched by this process; closing them needs no confirmation (TTL + removed after close). */
const ownedWindows = new OwnedWindows()
/** Latest downscaled display-image map per hwnd (for optional maxDim coordinate translation). */
const displayMaps = new Map()

const AUDIT_ENV = 'DESK_PILOT_AUDIT_FILE'
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

async function createRuntime(env = process.env) {
  const dir = findWinPilot(env)
  if (!dir) {
    throw new Error('win-pilot was not found; install dependencies or set WIN_PILOT_PKG to its package directory. (desk-pilot expects win-pilot ^0.7.2 as a dependency.)')
  }
  const settingsMod = await import(pathToFileURL(path.join(dir, 'lib', 'settings.js')).href)
  settingsMod.applyConfigSnapshot(STRICT_SETTINGS)

  // win-pilot's runtime expects a DSH host context when it detects a DSH
  // ancestor. desk-pilot owns its settings, so opt out just for construction.
  const previous = env.WIN_PILOT_NO_HOST_CONTEXT
  env.WIN_PILOT_NO_HOST_CONTEXT = '1'
  try {
    const runtimeMod = await import(pathToFileURL(path.join(dir, 'lib', 'runtime.js')).href)
    runtime = runtimeMod.createWinPilotRuntime({ desktopEnvironment: 'current' })
    runtimeDir = dir
    try {
      runtimeVersion = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
    } catch { runtimeVersion = null }
    return runtime
  } finally {
    if (previous === undefined) delete env.WIN_PILOT_NO_HOST_CONTEXT
    else env.WIN_PILOT_NO_HOST_CONTEXT = previous
  }
}

export async function getRuntime(env = process.env) {
  if (runtime) return runtime
  if (!runtimePromise) {
    runtimePromise = createRuntime(env).catch(error => {
      runtimePromise = null
      throw error
    })
  }
  return runtimePromise
}

export function getEngineInfo() {
  return { package_dir: runtimeDir || findWinPilot(), version: runtimeVersion }
}

function hwndOf(req) {
  const raw = req?.hwnd ?? req?.window?.hwnd ?? req?.window?.id ?? req?.window?.handle
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function parseOcrRegion(req) {
  const fields = ['x', 'y', 'width', 'height']
  const present = fields.filter(key => req && req[key] !== undefined && req[key] !== null && req[key] !== '')
  if (present.length === 0) return { ok: true, crop: null }
  if (present.length !== fields.length) {
    return { ok: false, message: 'ocr region needs all of x, y, width and height (window-local pixels) or none of them.' }
  }
  const x = Number(req.x); const y = Number(req.y); const width = Number(req.width); const height = Number(req.height)
  if (![x, y, width, height].every(Number.isFinite) || !Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)) {
    return { ok: false, message: 'ocr region x, y, width and height must be integers.' }
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0) {
    return { ok: false, message: 'ocr region must be inside the window: x,y >= 0 and width,height > 0.' }
  }
  return { ok: true, crop: { x, y, width, height } }
}

/**
 * Read-only OCR branch: upstream win-pilot 0.7.x has no ocr action, so desk-pilot
 * captures the window's original WGC screenshot (get_window_state) and runs
 * Windows.Media.Ocr via Windows PowerShell 5.1. Input x/y/width/height are
 * window-local; output line boxes are window-local too. The OCR source image is
 * always the original (never the optional display downscale copy).
 */
async function executeOcr(req, { signal } = {}) {
  const hwnd = hwndOf(req)
  if (!hwnd) {
    return {
      ok: false,
      action: 'ocr',
      error_code: 'target_required',
      outcome: 'not_executed',
      actionSent: false,
      retry: 'never',
      message: 'ocr requires a numeric hwnd (x/y/width/height are window-local pixels).',
    }
  }
  const region = parseOcrRegion(req)
  if (!region.ok) {
    return { ok: false, action: 'ocr', error_code: 'invalid_region', outcome: 'not_executed', actionSent: false, retry: 'never', message: region.message }
  }
  let state
  try {
    if (hidden.isHidden(hwnd)) {
      state = await hidden.dispatch({ action: 'get_window_state', hwnd, include_text: false }, hwnd)
    } else {
      const rt = await getRuntime()
      state = await rt.run({ action: 'get_window_state', hwnd, disable_diffing: true, include_text: false }, { signal })
    }
  } catch (error) {
    return { ok: false, action: 'ocr', error_code: 'ocr_capture_failed', outcome: 'error', actionSent: false, retry: 'reobserve', message: error && error.message ? error.message : 'Failed to capture window image for OCR.' }
  }
  if (!state || state.ok === false) {
    return {
      ok: false,
      action: 'ocr',
      error_code: (state && state.error_code) || 'ocr_capture_failed',
      outcome: (state && state.outcome) || 'not_executed',
      actionSent: !!(state && state.actionSent === true),
      retry: (state && state.retry) || 'reobserve',
      message: (state && state.message) || 'Failed to capture window image for OCR.',
    }
  }
  const shot = state.screenshot
  if (!shot || typeof shot.path !== 'string' || !shot.path) {
    return { ok: false, action: 'ocr', error_code: 'ocr_capture_failed', outcome: 'error', actionSent: false, retry: 'reobserve', message: 'get_window_state returned no screenshot for OCR.' }
  }
  const offset = windowOffsetForScreenshot(shot, state.window?.rect)
  let imageCrop = null
  if (region.crop) {
    const ix = region.crop.x - offset.x
    const iy = region.crop.y - offset.y
    const sw = Number(shot.width); const sh = Number(shot.height)
    if (!Number.isFinite(sw) || !Number.isFinite(sh) || ix < 0 || iy < 0 || (ix + region.crop.width) > sw || (iy + region.crop.height) > sh) {
      return { ok: false, action: 'ocr', error_code: 'invalid_region', outcome: 'not_executed', actionSent: false, retry: 'never', message: `ocr region (${region.crop.x},${region.crop.y},${region.crop.width}x${region.crop.height}) is outside the window image ${shot.width}x${shot.height}.` }
    }
    imageCrop = { x: ix, y: iy, width: region.crop.width, height: region.crop.height }
  }
  const ocr = await runOcrFile(shot.path, { crop: imageCrop, language: 'zh-Hans', timeoutMs: 30000, signal })
  if (!ocr.ok) {
    return {
      ok: false,
      action: 'ocr',
      error_code: ocr.error_code || 'ocr_failed',
      outcome: 'error',
      actionSent: false,
      retry: 'reobserve',
      message: ocr.message || 'OCR failed.',
      ...(ocr.available_languages ? { available_languages: ocr.available_languages } : {}),
    }
  }
  const baseX = (imageCrop ? imageCrop.x : 0) + offset.x
  const baseY = (imageCrop ? imageCrop.y : 0) + offset.y
  const lines = redactOcrLines(ocr.lines).map(line => ({
    ...line,
    x: Math.round(line.x + baseX),
    y: Math.round(line.y + baseY),
    w: Math.round(line.w),
    h: Math.round(line.h),
  }))
  return {
    ok: true,
    action: 'ocr',
    outcome: 'completed',
    lines,
    line_count: lines.length,
    image_size: { width: Number(shot.width) || ocr.image_width, height: Number(shot.height) || ocr.image_height },
    coordinate_space: 'window',
    region: region.crop ? { x: region.crop.x, y: region.crop.y, width: region.crop.width, height: region.crop.height } : null,
    language: ocr.language,
    screenshot_id: typeof shot.id === 'string' ? shot.id : (typeof state.screenshot_id === 'string' ? state.screenshot_id : null),
  }
}

/**
 * Translate click/double_click coordinates that were read off a downscaled
 * display screenshot back into original window coordinates. Only coordinate
 * clicks (no element_index, not screen-space) on a hwnd with a current scaled
 * display map are touched; element_index/snapshot_id clicks pass through
 * unchanged. Throws RangeError when the point is outside the scaled image.
 */
function mapScaledCoordinates(req, notes) {
  const mapStep = step => {
    if (!step || typeof step !== 'object') return step
    if (step.action !== 'click' && step.action !== 'double_click') return step
    if (step.element_index !== undefined && step.element_index !== null) return step
    if (step.x === undefined || step.x === null || step.y === undefined || step.y === null) return step
    if (step.coordinate_space === 'screen') return step
    const hwnd = hwndOf(step)
    const map = hwnd ? displayMaps.get(hwnd) : null
    if (!map) return step
    const fromX = Number(step.x)
    const fromY = Number(step.y)
    if (!Number.isFinite(fromX) || !Number.isFinite(fromY)) return step
    const original = imageToOriginal(fromX, fromY, map)
    notes.push({ hwnd, scale: map.scale, from: { x: fromX, y: fromY }, to: original })
    return { ...step, x: original.x, y: original.y }
  }
  if (Array.isArray(req.actions)) {
    const actions = req.actions.map(mapStep)
    return actions.some((step, i) => step !== req.actions[i]) ? { ...req, actions } : req
  }
  return mapStep(req)
}

function hiddenInBatch(req) {
  if (!req || req.action !== 'batch' || !Array.isArray(req.actions)) return false
  return req.actions.some(step => {
    if (!step || typeof step !== 'object') return false
    if (step.action === 'launch_hidden') return true
    const hwnd = hwndOf(step)
    return hwnd !== null && hidden.isHidden(hwnd)
  })
}

// ---------------------------------------------------------------------------
// Confirmation gate helpers
// ---------------------------------------------------------------------------

function rememberLaunched(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return
  const action = typeof value.action === 'string' ? value.action : ''
  if ((action === 'launch_app' || action === 'launch_hidden') && value.ok !== false) {
    const raw = value.window?.hwnd ?? value.window?.id ?? value.window?.handle ?? value.hwnd
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) ownedWindows.remember(n)
  }
  if (Array.isArray(value.steps)) for (const step of value.steps) rememberLaunched(step, depth + 1)
  if (value.post_action_observation) rememberLaunched(value.post_action_observation, depth + 1)
}

function observeResult(result, request) {
  try { snapshotIndex.rememberResult(result) } catch { /* index update never breaks a call */ }
  try { rememberLaunched(result) } catch { /* ownership tracking never breaks a call */ }
  try { ownedWindows.forgetClosed(request, result) } catch { /* ownership cleanup never breaks a call */ }
}

function browserTargetSelector(step) {
  const browser = step && typeof step.browser === 'object' && step.browser ? step.browser : {}
  return {
    tabId: step?.tab_id ?? browser.tab_id ?? '',
    endpoint: step?.browser_endpoint ?? browser.endpoint ?? '',
    ref: step?.browser_element ?? step?.element,
  }
}

const policyOptions = {
  lookupTarget(step) {
    if (!step || typeof step !== 'object') return null
    if (typeof step.snapshot_id !== 'string' || !step.snapshot_id) return null
    if (step.element_index === undefined || step.element_index === null) return null
    return snapshotIndex.lookupSnapshot(step.snapshot_id, step.element_index)
  },
  lookupBrowserTarget(step) {
    if (!step || typeof step !== 'object') return null
    return snapshotIndex.lookupBrowser(browserTargetSelector(step))
  },
  isHidden(hwnd) {
    const n = Number(hwnd)
    return Number.isFinite(n) && n > 0 && hidden.isHidden(n)
  },
  isOwned(hwnd) {
    const n = Number(hwnd)
    return Number.isFinite(n) && n > 0 && ownedWindows.isOwned(n)
  },
}

// ---------------------------------------------------------------------------
// Action audit trail (JSONL, no plaintext values)
// ---------------------------------------------------------------------------

function auditFilePath() {
  const raw = typeof process.env[AUDIT_ENV] === 'string' ? process.env[AUDIT_ENV].trim() : ''
  if (raw.toLowerCase() === 'off') return null
  if (raw) return raw
  return path.join(os.homedir(), '.dsh', 'audit', 'desk-pilot-actions.jsonl')
}

function auditStepsFor(request) {
  const source = request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  const list = Array.isArray(source.actions) ? source.actions : [source]
  return list.slice(0, 20).map(step => {
    if (!step || typeof step !== 'object') return { action: '' }
    const row = { action: typeof step.action === 'string' ? step.action : '' }
    const index = Number(step.element_index)
    if (Number.isFinite(index)) row.element_index = index
    return row
  })
}

function writeAuditLine(entry) {
  const file = auditFilePath()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      const stat = fs.statSync(file)
      if (stat.size >= AUDIT_MAX_BYTES) {
        const rotated = `${file}.1`
        try { fs.rmSync(rotated, { force: true }) } catch { /* ignore */ }
        try { fs.renameSync(file, rotated) } catch { /* ignore */ }
      }
    } catch { /* file does not exist yet */ }
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`)
  } catch { /* audit must never interrupt a request */ }
}

function auditRequest(rawRequest, result, extra) {
  const request = rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest) ? rawRequest : {}
  const output = result && typeof result === 'object' ? result : {}
  const stopped = output?.desk_policy?.stopped === true
  const entry = {
    ts: new Date().toISOString(),
    pid: process.pid,
    action: typeof request.action === 'string' && request.action ? request.action : 'batch',
    steps: auditStepsFor(rawRequest),
    target_hwnd: hwndOf(request),
    ok: output.ok !== false,
    error_code: typeof output.error_code === 'string' ? output.error_code : null,
    outcome: typeof output.outcome === 'string' ? output.outcome : null,
    focus_changed: stopped || output.focus_changed === true,
    policy_stopped: stopped,
    confirm_used: extra.confirmUsed === true,
    confirm_check: extra.confirmCheck ?? null,
    elapsed_ms: Math.max(0, Date.now() - extra.startedAt),
  }
  writeAuditLine(entry)
}

/**
 * Execute one safe request. Calls are serialized so a single win-pilot control
 * session never gets interleaved actions from two tool calls.
 */
export async function executeDesk(rawRequest, { signal } = {}) {
  const startedAt = Date.now()
  const rawMaxDim = rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest) ? rawRequest.maxDim : undefined
  const hasMaxDim = rawMaxDim !== undefined && rawMaxDim !== null && rawMaxDim !== ''
  const maxDim = hasMaxDim ? parseMaxDim(rawMaxDim) : null
  if (hasMaxDim && maxDim === null) {
    const result = {
      ok: false,
      action: rawRequest && typeof rawRequest === 'object' && typeof rawRequest.action === 'string' ? rawRequest.action : 'batch',
      error_code: 'invalid_max_dim',
      outcome: 'not_executed',
      actionSent: false,
      retry: 'never',
      message: 'maxDim must be an integer between 64 and 8192 pixels (optional display downscale bound).',
    }
    auditRequest(rawRequest, result, {
      startedAt,
      confirmUsed: rawRequest && typeof rawRequest === 'object' && rawRequest.confirm === true,
      confirmCheck: null,
    })
    return result
  }
  const safe = sanitizeRequest(rawRequest, policyOptions)
  if (!safe.ok) {
    const confirmation = safe.code === 'confirmation_required'
    const result = {
      ok: false,
      action: rawRequest && typeof rawRequest === 'object' ? rawRequest.action || 'batch' : '',
      error_code: confirmation ? 'confirmation_required' : 'disallowed_by_background_policy',
      outcome: 'not_executed',
      actionSent: false,
      retry: confirmation ? 'after_confirmation' : 'never',
      message: safe.message,
      ...(safe.field ? { field: safe.field } : {}),
      ...(safe.rule ? { rule: safe.rule } : {}),
    }
    auditRequest(rawRequest, result, {
      startedAt,
      confirmUsed: rawRequest && typeof rawRequest === 'object' && rawRequest.confirm === true,
      confirmCheck: confirmation ? 'required' : null,
    })
    return result
  }
  const run = async () => {
    let req = safe.request
    let result
    const coordNotes = []
    try {
      req = mapScaledCoordinates(req, coordNotes)
    } catch (error) {
      result = {
        ok: false,
        action: req && typeof req.action === 'string' ? req.action : 'batch',
        error_code: 'invalid_coordinates',
        outcome: 'not_executed',
        actionSent: false,
        retry: 'never',
        message: error && error.message ? error.message : 'coordinates are outside the scaled screenshot',
      }
      auditRequest(rawRequest, result, {
        startedAt,
        confirmUsed: safe.confirmUsed === true,
        confirmCheck: safe.confirmCheck ?? null,
      })
      return result
    }
    try {
      if (hiddenInBatch(req)) {
        result = {
          ok: false,
          action: 'batch',
          hidden: true,
          error_code: 'batch_hidden_unsupported',
          outcome: 'not_executed',
          actionSent: false,
          retry: 'never',
          message: 'Hidden-desktop windows only support single-step calls; split the batch into separate desk calls. 隐藏窗口不支持 batch：请改为单步调用。',
        }
      } else if (req.action === 'batch' && req.actions.some(step => step && step.action === 'ocr')) {
        result = {
          ok: false,
          action: 'batch',
          error_code: 'batch_ocr_unsupported',
          outcome: 'not_executed',
          actionSent: false,
          retry: 'never',
          message: 'ocr is single-step only (read-only capture + Windows OCR); call it separately, outside batch.',
        }
      } else if (req.action === 'ocr') {
        result = await executeOcr(req, { signal })
      } else if (req.action === 'launch_hidden') {
        const raw = await hidden.launch(req)
        observeResult(raw, req)
        result = applyResultPolicy(raw)
      } else {
        const hwnd = hwndOf(req)
        if (req.action === 'list_windows') {
          const rt = await getRuntime()
          result = applyResultPolicy(await rt.run(req, { signal }))
          if (hidden.active && result && result.ok !== false) {
            const extra = await hidden.listWindows().catch(() => [])
            if (extra.length && result && typeof result === 'object') {
              const existing = Array.isArray(result.windows) ? result.windows : []
              result.windows = [...existing, ...extra]
              result.window_count = result.windows.length
              result.hidden_count = extra.length
            }
          }
        } else if (hwnd && hidden.isHidden(hwnd)) {
          const raw = await hidden.dispatch(req, hwnd)
          observeResult(raw, req)
          result = applyResultPolicy(raw)
        } else {
          const rt = await getRuntime()
          const raw = await rt.run(req, { signal })
          observeResult(raw, req)
          result = applyResultPolicy(raw)
        }
      }
    } catch (error) {
      auditRequest(rawRequest, { ok: false, error_code: 'engine_exception', outcome: 'error' }, {
        startedAt,
        confirmUsed: safe.confirmUsed === true,
        confirmCheck: safe.confirmCheck ?? null,
      })
      throw error
    }
    // Optional display downscale: only the result's display copy is touched; originals stay.
    const reqHwnd = hwndOf(req)
    const hiddenRequest = req.action === 'launch_hidden' || (() => {
      try { return !!(reqHwnd && hidden.isHidden(reqHwnd)) } catch { return false }
    })()
    if (!hiddenRequest && result && typeof result === 'object' && result.ok !== false) {
      const display = applyDisplayImagePolicy(result, { maxDim })
      const mapHwnd = reqHwnd
        ?? (Array.isArray(req.actions) ? req.actions.map(hwndOf).find(Boolean) : null)
        ?? hwndOf(result.window)
        ?? hwndOf(result.post_action_observation?.window)
      if (mapHwnd) {
        if (display.map) displayMaps.set(mapHwnd, display.map)
        else if (display.hasScreenshot) displayMaps.delete(mapHwnd)
      }
    }
    if (coordNotes.length && result && typeof result === 'object') {
      result.desk_image_mapping = { coordinate_source: 'scaled_image', conversions: coordNotes }
    }
    auditRequest(rawRequest, result, {
      startedAt,
      confirmUsed: safe.confirmUsed === true,
      confirmCheck: safe.confirmCheck ?? null,
    })
    return result
  }
  const work = queue.then(run, run)
  queue = work.catch(() => {})
  return work
}

export async function closeRuntime() {
  const current = runtime
  runtime = null
  runtimePromise = null
  snapshotIndex.clear()
  ownedWindows.clear()
  displayMaps.clear()
  if (current) {
    try { await current.close() } catch { /* engine already closing */ }
  }
  try { await hidden.close() } catch { /* hidden helper already closed */ }
}
