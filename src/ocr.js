/**
 * Read-only OCR support for desk-pilot (Windows PowerShell 5.1 + WinRT
 * Windows.Media.Ocr). No npm dependencies are added; the PowerShell script is
 * spawned with Windows PowerShell 5.1 because PowerShell 7 cannot load the
 * WinRT projections directly.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ocr-windows.ps1')

// Sensitive words are checked on OCR text with whitespace removed, because OCR
// often puts spaces between Chinese characters ("密 码") and digits ("O T P").
const SENSITIVE_OCR_CJK = /(密码|验证码|令牌|密钥|私钥|卡号)/
const SENSITIVE_OCR_EN = /(?:^|[^a-z])(otp|password|passwd|passcode|secret|token|apikey|api_key|privatekey|private_key|creditcard|credit_card|onetimecode|onetime|one[-_ ]?time[-_ ]?code)(?:[^a-z]|$)/i

export function isSensitiveOcrText(text) {
  if (typeof text !== 'string' || !text.trim()) return false
  const compact = text.replace(/\s+/g, '')
  if (SENSITIVE_OCR_CJK.test(compact)) return true
  return SENSITIVE_OCR_EN.test(text) || SENSITIVE_OCR_EN.test(compact)
}

/**
 * Mask sensitive OCR lines: text becomes "[redacted]" (not just a flag) and
 * keeps redacted:true plus the original length.
 */
export function redactOcrLines(lines) {
  if (!Array.isArray(lines)) return []
  return lines.map(line => {
    const text = typeof line?.text === 'string' ? line.text : String(line?.text ?? '')
    const out = {
      text,
      x: Number(line?.x) || 0,
      y: Number(line?.y) || 0,
      w: Number(line?.w) || 0,
      h: Number(line?.h) || 0,
    }
    if (isSensitiveOcrText(text)) {
      out.text = '[redacted]'
      out.redacted = true
      out.length = text.length
    }
    return out
  })
}

/** Offset from screenshot image pixels to window-local coordinates (if a screen rect is present). */
export function windowOffsetForScreenshot(screenshot, windowRect) {
  const sr = screenshot && typeof screenshot.rect === 'object' && screenshot.rect ? screenshot.rect : null
  const wr = windowRect && typeof windowRect === 'object' ? windowRect : null
  if (!sr || !wr) return { x: 0, y: 0 }
  const sx = Number(sr.x); const sy = Number(sr.y)
  const wx = Number(wr.x); const wy = Number(wr.y)
  if (![sx, sy, wx, wy].every(Number.isFinite)) return { x: 0, y: 0 }
  return { x: sx - wx, y: sy - wy }
}

/**
 * Run Windows.Media.Ocr on an image file.
 * @param {string} imagePath
 * @param {{crop?:{x:number,y:number,width:number,height:number}, language?:string, timeoutMs?:number, signal?:AbortSignal}} [options]
 * @returns {Promise<{ok:true,language:string,image_width:number,image_height:number,lines:Array}|{ok:false,error_code:string,message:string}>}
 */
export function runOcrFile(imagePath, options = {}) {
  return new Promise(resolve => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error_code: 'ocr_unavailable', message: 'ocr is only supported on Windows.' })
      return
    }
    if (typeof imagePath !== 'string' || !imagePath || !fs.existsSync(imagePath)) {
      resolve({ ok: false, error_code: 'ocr_capture_failed', message: 'OCR source image does not exist.' })
      return
    }
    if (!fs.existsSync(SCRIPT_PATH)) {
      resolve({ ok: false, error_code: 'ocr_unavailable', message: 'OCR helper script is missing.' })
      return
    }
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const args = ['-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH, '-ImagePath', imagePath, '-LanguageTag', options.language || 'zh-Hans']
    const crop = options.crop
    if (crop) {
      args.push('-CropX', String(Math.trunc(crop.x)), '-CropY', String(Math.trunc(crop.y)), '-CropW', String(Math.trunc(crop.width)), '-CropH', String(Math.trunc(crop.height)))
    }
    execFile(ps, args, {
      windowsHide: true,
      timeout: Math.max(1000, Number(options.timeoutMs) || 30000),
      maxBuffer: 16 * 1024 * 1024,
      signal: options.signal,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      let parsed = null
      const lines = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i].startsWith('{')) continue
        try { parsed = JSON.parse(lines[i]); break } catch { /* try earlier line */ }
      }
      if (!parsed) {
        const msg = error ? String(error.message || error) : (String(stderr || '').trim() || 'OCR helper returned no JSON.')
        resolve({ ok: false, error_code: 'ocr_failed', message: msg.slice(0, 600) })
        return
      }
      if (parsed.ok === false) {
        resolve({
          ok: false,
          error_code: typeof parsed.error_code === 'string' ? parsed.error_code : 'ocr_failed',
          message: typeof parsed.message === 'string' ? parsed.message : 'OCR failed.',
          ...(Array.isArray(parsed.available_languages) ? { available_languages: parsed.available_languages } : {}),
        })
        return
      }
      const ocrLines = Array.isArray(parsed.lines) ? parsed.lines : []
      resolve({
        ok: true,
        language: typeof parsed.language === 'string' ? parsed.language : '',
        image_width: Number(parsed.image_width) || 0,
        image_height: Number(parsed.image_height) || 0,
        lines: ocrLines.map(line => ({
          text: typeof line?.text === 'string' ? line.text : String(line?.text ?? ''),
          x: Number(line?.x) || 0,
          y: Number(line?.y) || 0,
          w: Number(line?.w) || 0,
          h: Number(line?.h) || 0,
        })),
      })
    })
  })
}