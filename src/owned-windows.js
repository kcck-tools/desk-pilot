/**
 * Tracks windows launched by this process so closing them needs no
 * confirmation. Entries expire after a TTL and are removed as soon as a
 * close_window succeeds, so a recycled hwnd never inherits ownership.
 */

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000
const MAX_OWNED_WINDOWS = 256

function toHwnd(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function hwndOfStep(step) {
  if (!step || typeof step !== 'object') return null
  return toHwnd(step.hwnd ?? step.window?.hwnd ?? step.window?.id ?? step.window?.handle)
}

export class OwnedWindows {
  constructor({ ttlMs = DEFAULT_TTL_MS, max = MAX_OWNED_WINDOWS, now = Date.now } = {}) {
    this.ttlMs = ttlMs
    this.max = max
    this.now = now
    this.entries = new Map()
  }

  clear() {
    this.entries.clear()
  }

  remember(hwnd) {
    const n = toHwnd(hwnd)
    if (n === null) return
    if (this.entries.has(n)) this.entries.delete(n)
    this.entries.set(n, this.now())
    while (this.entries.size > this.max) {
      this.entries.delete(this.entries.keys().next().value)
    }
  }

  forget(hwnd) {
    const n = toHwnd(hwnd)
    if (n !== null) this.entries.delete(n)
  }

  isOwned(hwnd) {
    const n = toHwnd(hwnd)
    if (n === null) return false
    const at = this.entries.get(n)
    if (at === undefined) return false
    if (this.now() - at > this.ttlMs) {
      this.entries.delete(n)
      return false
    }
    return true
  }

  /** Forget hwnds whose close_window request succeeded (recycled handles must not stay owned). */
  forgetClosed(request, result) {
    if (!request || typeof request !== 'object') return
    const ok = result && typeof result === 'object' ? result.ok !== false : false
    if (!ok) return
    if (request.action === 'close_window') {
      this.forget(hwndOfStep(request))
      return
    }
    if (!Array.isArray(request.actions)) return
    const steps = result && Array.isArray(result.steps) ? result.steps : null
    for (let i = 0; i < request.actions.length; i += 1) {
      const step = request.actions[i]
      if (!step || step.action !== 'close_window') continue
      if (steps) {
        const stepResult = steps[i]
        if (!stepResult || stepResult.ok === false) continue
      }
      this.forget(hwndOfStep(step))
    }
  }
}
