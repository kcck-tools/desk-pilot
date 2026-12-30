/**
 * Live hidden-desktop smoke: compiles the WPF fixture, launches it on the
 * hidden desktop, and exercises state/click/set_value/type_text/screenshot/close.
 * The user's foreground window is allowed to change (the user may be working);
 * the invariant checked here is that the hidden window itself is never foreground.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeRuntime, executeDesk } from '../src/engine.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = path.join(root, '.tmp')
fs.mkdirSync(tmp, { recursive: true })
const exe = path.join(tmp, 'DeskPilotWpfTest.exe')
const source = path.join(root, 'tests', 'fixtures', 'DeskPilotWpfTest.cs')
const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const wpf = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF'
const refs = [
  'System.dll', 'System.Core.dll', 'System.Xaml.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll',
  path.join(wpf, 'WindowsBase.dll'), path.join(wpf, 'PresentationCore.dll'), path.join(wpf, 'PresentationFramework.dll'),
  path.join(wpf, 'UIAutomationClient.dll'), path.join(wpf, 'UIAutomationTypes.dll'),
].flatMap(ref => ['/r:' + ref])

const results = []
const step = (name, ok, extra = {}) => {
  results.push({ ...extra, name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${Object.keys(extra).length ? ' ' + JSON.stringify(extra) : ''}`)
}

let hwnd = null
try {
  execFileSync(csc, ['/nologo', '/target:winexe', '/out:' + exe, ...refs, source], { encoding: 'utf8', windowsHide: true })
  step('fixture_compiled', fs.existsSync(exe), { exe })

  const listed = async (fields) => (await executeDesk({ action: 'list_windows', fields })).windows || []
  const before = await listed('hwnd,title,foreground,pid,process_name')
  const foregroundBefore = before.find(w => w.foreground)?.hwnd ?? null

  const launched = await executeDesk({ action: 'launch_hidden', name: exe, waitMs: 8000 })
  hwnd = launched.window?.hwnd ?? null
  step('launch_hidden', launched.ok === true && !!hwnd, { ok: launched.ok, hwnd, pid: launched.pid ?? null, hidden: launched.hidden, window_foreground: launched.window?.foreground ?? null, error_code: launched.error_code ?? null, message: launched.message ?? null })
  step('launch_reports_desktop', typeof launched.hidden_desktop === 'string' && launched.hidden_desktop.length > 0, { hidden_desktop: launched.hidden_desktop ?? null })

  if (hwnd) {
    const after = await listed('hwnd,title,foreground,pid,process_name')
    const entry = after.find(w => w.hwnd === hwnd)
    step('listed_as_hidden', !!entry && entry.hidden === true, { title: entry?.title ?? null, foreground: entry?.foreground ?? null })
    step('hidden_never_foreground', entry?.foreground !== true && after.find(w => w.foreground)?.hwnd !== hwnd, { hidden_hwnd: hwnd, foreground_now: after.find(w => w.foreground)?.hwnd ?? null })

    const state = await executeDesk({ action: 'get_window_state', hwnd, disable_diffing: true })
    const elements = state.elements || []
    step('get_window_state', state.ok === true && elements.length > 0 && !!state.snapshot_id, { count: elements.length, snapshot: state.snapshot_id ?? null })
    const secret = elements.find(e => e.password === true || /secret/i.test(e.name || ''))
    step('password_redacted', !secret || (secret.value === '[password]' && !JSON.stringify(secret).includes('secret123')), { secret: secret ? { name: secret.name, value: secret.value, password: secret.password } : null })
    const counter0 = elements.find(e => /^Clicks:/.test(e.name || ''))
    step('counter_initial', /^Clicks:\s*0\b/.test(counter0?.name || ''), { counter: counter0?.name ?? null })

    const batch = await executeDesk({ action: 'batch', actions: [{ action: 'get_window_state', hwnd, disable_diffing: true }] })
    step('hidden_batch_refused', batch.ok === false && batch.error_code === 'batch_hidden_unsupported' && batch.outcome === 'not_executed' && batch.actionSent === false && batch.retry === 'never', { ok: batch.ok, error_code: batch.error_code ?? null, outcome: batch.outcome ?? null, actionSent: batch.actionSent ?? null, retry: batch.retry ?? null })

    const clickEl = elements.find(e => e.name === 'Click Me')
    const click = clickEl ? await executeDesk({ action: 'click', hwnd, element_index: clickEl.element_index, snapshot_id: state.snapshot_id }) : { ok: false }
    step('click', click.ok === true && click.performed === true, { ok: click.ok, performed: click.performed ?? null, mechanism: click.mechanism ?? null, error_code: click.error_code ?? null })
    const state2 = await executeDesk({ action: 'get_window_state', hwnd, disable_diffing: true })
    const counter1 = (state2.elements || []).find(e => /^Clicks:/.test(e.name || ''))
    step('click_changed_counter', /^Clicks:\s*1\b/.test(counter1?.name || ''), { counter: counter1?.name ?? null })

    const inputEl = (state2.elements || []).find(e => e.name === 'InputBox')
    const setv = inputEl ? await executeDesk({ action: 'set_value', hwnd, element_index: inputEl.element_index, value: 'hidden hello', snapshot_id: state2.snapshot_id }) : { ok: false }
    step('set_value', setv.ok === true && setv.performed === true && setv.verified === true, { ok: setv.ok, performed: setv.performed ?? null, verified: setv.verified ?? null })
    const state3 = await executeDesk({ action: 'get_window_state', hwnd, disable_diffing: true })
    const input3 = (state3.elements || []).find(e => e.name === 'InputBox')
    step('set_value_readback', input3?.value === 'hidden hello', { value: input3?.value ?? null })

    const typ = input3 ? await executeDesk({ action: 'type_text', hwnd, element_index: input3.element_index, text: 'XYZ', replace: true, snapshot_id: state3.snapshot_id }) : { ok: false }
    step('type_text', typ.ok === true && typ.performed === true && typ.verified === true, { ok: typ.ok, performed: typ.performed ?? null, verified: typ.verified ?? null, mechanism: typ.mechanism ?? null })
    const state4 = await executeDesk({ action: 'get_window_state', hwnd, disable_diffing: true })
    const input4 = (state4.elements || []).find(e => e.name === 'InputBox')
    step('type_text_readback', input4?.value === 'XYZ', { value: input4?.value ?? null })

    const now = await listed('hwnd,title,foreground,pid')
    step('still_never_foreground', now.find(w => w.hwnd === hwnd)?.foreground !== true && now.find(w => w.foreground)?.hwnd !== hwnd, { hidden_hwnd: hwnd, foreground_now: now.find(w => w.foreground)?.hwnd ?? null })

    const keys = await executeDesk({ action: 'press_key', hwnd, key: 'enter', snapshot_id: state4.snapshot_id, element_index: 1 })
    step('press_key_reported_unsupported', keys.ok === false && keys.error_code === 'background_unavailable', { ok: keys.ok, error_code: keys.error_code ?? null })
    step('hidden_result_policy', keys.desk_policy?.needs_foreground === true && keys.retry === 'never', { desk_policy: keys.desk_policy ?? null, retry: keys.retry ?? null })

    const shot = await executeDesk({ action: 'screenshot', hwnd })
    let magic = []
    if (shot.ok && shot.screenshot?.path && fs.existsSync(shot.screenshot.path)) magic = [...fs.readFileSync(shot.screenshot.path).subarray(0, 2)]
    step('screenshot_jpeg', shot.ok === true && shot.screenshot?.media_type === 'image/jpeg' && shot.screenshot.path && magic[0] === 0xff && magic[1] === 0xd8, { ok: shot.ok, path: shot.screenshot?.path ?? null, width: shot.screenshot?.width ?? null, height: shot.screenshot?.height ?? null, note: shot.note ?? null })

    const closed = await executeDesk({ action: 'close_window', hwnd })
    step('close_window', closed.ok === true, { ok: closed.ok })
    hwnd = null
    const afterClose = await listed('hwnd,title,foreground,pid')
    step('window_gone', !afterClose.some(w => w.hwnd === launched.window.hwnd), { hidden_hwnd: launched.window.hwnd })
    step('foreground_not_hidden_at_end', afterClose.find(w => w.foreground)?.hwnd !== launched.window.hwnd, { foreground_before: foregroundBefore, foreground_now: afterClose.find(w => w.foreground)?.hwnd ?? null })
  }
} catch (error) {
  console.log('FATAL ' + (error?.stack || String(error)))
  results.push({ name: 'fatal', ok: false, error: String(error?.message || error) })
} finally {
  if (hwnd) { try { await executeDesk({ action: 'close_window', hwnd }) } catch { /* best effort */ } }
  try { await closeRuntime() } catch { /* best effort */ }
  const failed = results.filter(r => r.ok === false).length
  console.log(`SUMMARY passed=${results.length - failed} failed=${failed}`)
  process.exit(failed > 0 ? 1 : 0)
}
