import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeDesk, closeRuntime } from '../src/engine.js'
import { redactOcrLines, isSensitiveOcrText, windowOffsetForScreenshot } from '../src/ocr.js'
import { sanitizeRequest, TOOL_ACTIONS, HELP_TEXT } from '../src/policy.js'

process.env.DESK_PILOT_AUDIT_FILE = 'off'

test('ocr is in the policy whitelist and requires a window target', () => {
  assert.equal(TOOL_ACTIONS.includes('ocr'), true)
  assert.match(HELP_TEXT, /ocr \{hwnd/)
  const ok = sanitizeRequest({ action: 'ocr', hwnd: 123 })
  assert.equal(ok.ok, true)
  assert.equal(ok.request.action, 'ocr')
  const missing = sanitizeRequest({ action: 'ocr' })
  assert.equal(missing.ok, false)
  assert.equal(missing.field, 'target')
  // ocr is read-only: no confirmation gate even with a sensitive-looking name field
  const gated = sanitizeRequest({ action: 'ocr', hwnd: 123, expected_name: '密码' })
  assert.equal(gated.ok, true)
  assert.equal(gated.confirmUsed, false)
})

test('OCR redaction masks text itself (not just a flag) for sensitive lines', () => {
  for (const text of ['密码：123456', '验 证 码 1234', 'API Key: sk-abc', 'O T P 654321', 'Password: hunter2', 'credit card 4111']) {
    assert.equal(isSensitiveOcrText(text), true, text)
  }
  assert.equal(isSensitiveOcrText('保存设置'), false)
  const lines = redactOcrLines([
    { text: '密码：123456', x: 1, y: 2, w: 30, h: 10 },
    { text: '保存设置', x: 5, y: 6, w: 40, h: 12 },
  ])
  assert.equal(lines[0].text, '[redacted]')
  assert.equal(lines[0].redacted, true)
  assert.equal(lines[0].length, '密码：123456'.length)
  assert.equal('123456' in lines[0], false)
  assert.equal(lines[1].text, '保存设置')
  assert.equal(lines[1].redacted, undefined)
})

test('OCR screenshot rect maps to window-local offsets', () => {
  assert.deepEqual(windowOffsetForScreenshot({}, { x: 100, y: 50 }), { x: 0, y: 0 })
  assert.deepEqual(
    windowOffsetForScreenshot({ rect: { x: 130, y: 70 } }, { x: 100, y: 50 }),
    { x: 30, y: 20 },
  )
})

test('ocr single-step without hwnd is refused and batch containing ocr is refused locally', async () => {
  const noTarget = await executeDesk({ action: 'ocr', x: 0, y: 0, width: 10, height: 10 })
  assert.equal(noTarget.ok, false)
  assert.equal(noTarget.actionSent, false)

  const batch = await executeDesk({ action: 'batch', actions: [{ action: 'ocr', hwnd: 123 }, { action: 'list_windows' }] })
  assert.equal(batch.ok, false)
  assert.equal(batch.error_code, 'batch_ocr_unsupported')
  assert.equal(batch.actionSent, false)
  assert.equal(batch.outcome, 'not_executed')

  const badRegion = await executeDesk({ action: 'ocr', hwnd: 123, x: 0, y: 0, width: 10 })
  assert.equal(badRegion.ok, false)
  assert.equal(badRegion.error_code, 'invalid_region')
  assert.equal(badRegion.actionSent, false)
})

test('ocr runtime does not report text from missing files and keeps no partial state', async () => {
  // Uses the real helper spawn path only if present; a missing image fails before spawning.
  const { runOcrFile } = await import('../src/ocr.js')
  const res = await runOcrFile('C:\\\\definitely-missing-desk-pilot-ocr.png')
  assert.equal(res.ok, false)
  assert.equal(res.error_code, 'ocr_capture_failed')
  await closeRuntime()
})