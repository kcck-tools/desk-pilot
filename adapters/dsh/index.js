/**
 * desk-pilot DSH bundle entry.
 * Registers one tool, `desk`, backed by the installed win-pilot dependency
 * (^0.7.2), behind a strict background-only policy (see src/policy.js).
 */
import fs from 'node:fs'
import path from 'node:path'
import { closeRuntime, executeDesk, findWinPilot, getEngineInfo } from '../../src/engine.js'
import { HELP_TEXT, TOOL_ACTIONS } from '../../src/policy.js'

export const name = 'desk-pilot'
export const inject = ['tools']

const TOOL_DESCRIPTION = [
  'Background-only Windows desktop control. Never activates windows, never moves the mouse, never sends foreground input.',
  'Input actions must name a window target (app/hwnd/window/identity_key, or snapshot_id + element_index).',
  'If the target has no background path the action is not executed and reports background_unavailable;',
  'when the foreground changes the call stops and reports focus_changed. Actions: list_windows, list_apps,',
  'get_window_state, click, set_value, type_text, press_key, scroll, select_text, launch_app (non-activated;',
  'Chromium launches headless), screenshot (WGC per-window), close_window, and browser_* on a headless Edge',
  'session. launch_hidden starts an app on an isolated hidden desktop (invisible, never foreground) and returns',
  'its hwnd; later calls using that hwnd are routed there, so self-activating apps (Win11 Notepad, WPF) stay hidden.',
  'Dangerous actions (strong target names like 付款/删除/登录/安装/发送消息, typing into password/OTP fields, closing a window this process did not launch, alt+f4/ctrl+q/ctrl+f4/shift+delete, browser_dialog accept, browser_upload) are refused locally with error_code confirmation_required and retry after_confirmation, actionSent:false until resent with top-level confirm:true — only after the user explicitly agreed in this conversation.',
  'Use action "help" for the field reference. Read state first and pass snapshot_id + element_index.',
  'Read-only action "ocr" ({hwnd, x?, y?, width?, height?}, window-local region) runs Windows OCR on the original WGC window image and returns {lines:[{text,x,y,w,h}], image_size}; sensitive lines are returned as text:"[redacted]" with redacted:true.',
  'Optional params.maxDim (64-8192; 1280 = long side <=1280, short side <=720) writes a downscaled display copy of PNG result screenshots and adds original_path/image_width/image_height/scale without touching the original, screenshot_id or rect; coordinate clicks on the same hwnd are mapped back to original pixels (out-of-bounds returns invalid_coordinates), element_index clicks are unaffected. Default is no downscale.',
].join(' ')

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...TOOL_ACTIONS],
      description: 'Single action. Omit when using actions[] for a batch. Use "help" for usage and field names.',
    },
    params: {
      type: 'object',
      additionalProperties: true,
      description: 'Fields for the action, e.g. {app:"notepad"} or {hwnd:123, element_index:4, snapshot_id:"..."}.',
    },
    actions: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'Batch steps (maximum 20), each {action, ...fields}. Runs in order and stops at the first failure or uncertainty.',
    },
    confirm: {
      type: 'boolean',
      description: 'Set true only after the user explicitly agreed in this conversation to the dangerous action that returned confirmation_required. Consumed by the policy layer and never passed to win-pilot.',
    },
  },
  additionalProperties: false,
}

function screenshotPathOf(value) {
  const observations = []
  if (Array.isArray(value?.steps)) {
    const last = value.steps[value.steps.length - 1]
    if (last?.post_action_observation) observations.push(last.post_action_observation)
    if (last) observations.push(last)
  }
  if (value?.post_action_observation) observations.push(value.post_action_observation)
  observations.push(value)
  for (const candidate of observations) {
    const found = candidate?.screenshot?.path
    if (typeof found === 'string') return found
  }
  return null
}

async function attachScreenshot(value, ctx, exec) {
  if (!value || value.ok === false) return value
  const file = screenshotPathOf(value)
  if (!file) return value
  try {
    const attachments = ctx.get?.('attachments')
    if (!attachments?.saveImage) return value
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size < 33 || stat.size > 8 * 1024 * 1024) return value
    const data = fs.readFileSync(file)
    const mediaType = value?.screenshot?.media_type || 'image/png'
    const ref = await attachments.saveImage({ data, mediaType, name: path.basename(file) })
    if (exec?.signal?.aborted) return value
    return {
      ...value,
      screenshot_attachment: {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        ...(ref.name === undefined ? {} : { name: ref.name }),
        ...(ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } }),
      },
    }
  } catch {
    return value
  }
}

function render(args, value) {
  let text
  try {
    const { screenshot_attachment: _attachment, ...modelValue } = value || {}
    text = JSON.stringify(modelValue, null, 1)
  } catch {
    text = String(value)
  }
  if (text.length > 400000) text = text.slice(0, 400000) + '\n...[truncated JSON]'
  const blocks = [{ type: 'text', text }]
  if (value?.screenshot_attachment) blocks.push({ type: 'image', attachment: value.screenshot_attachment })
  return blocks
}

export function apply(ctx, config = {}) {
  if (typeof ctx.tools?.register !== 'function') {
    console.error('[desk-pilot] ctx.tools.register is unavailable; the desk tool was not registered')
    return
  }
  const tool = {
    name: 'desk',
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    timeoutMs: 180000,
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render,
    },
    async execute(args, exec) {
      const action = args?.action
      if (action === 'help') {
        return { ok: true, action: 'help', help: HELP_TEXT, engine: getEngineInfo() }
      }
      let request
      const confirm = args?.confirm === true ? true : undefined
      if (Array.isArray(args?.actions)) {
        request = { action: 'batch', actions: args.actions, ...(confirm ? { confirm: true } : {}) }
      } else if (typeof action === 'string' && action) {
        const params = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : {}
        request = { ...params, action, ...(confirm ? { confirm: true } : {}) }
      } else {
        return {
          ok: false,
          action: '',
          error_code: 'invalid_request',
          outcome: 'not_executed',
          actionSent: false,
          retry: 'never',
          message: 'Provide action + params, or an actions[] batch. Use action "help" for usage.',
        }
      }
      const value = await executeDesk(request, { signal: exec?.signal })
      return attachScreenshot(value, ctx, exec)
    },
  }
  ctx.tools.register(tool)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => { await closeRuntime() }, 'desk-pilot.engine')
  }
  if (!findWinPilot()) {
    console.error('[desk-pilot] win-pilot runtime not found yet; the desk tool will report the lookup error when called')
  }
}
