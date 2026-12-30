/**
 * Bounded in-memory index of observed targets for the confirmation gate.
 *
 * Stores only identity fields (name / role / automation_id) keyed by
 * snapshot_id + element_index (desktop) or by browser @eN ref. Element values
 * and text are never stored. Process-local: cleared when the runtime closes.
 */

const MAX_SNAPSHOTS = 32
const MAX_ELEMENTS_PER_SNAPSHOT = 512
const MAX_BROWSER_TABS = 32
const MAX_BROWSER_ELEMENTS = 512

function toIndex(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function pickIdentity(element) {
  if (!element || typeof element !== 'object') return null
  const index = toIndex(element.element_index ?? element.index)
  if (index === null) return null
  const identity = { index }
  if (typeof element.name === 'string' && element.name) identity.name = element.name
  if (typeof element.role === 'string' && element.role) identity.role = element.role
  const automation = element.automation_id ?? element.automationId
  if (typeof automation === 'string' && automation) identity.automation_id = automation
  return identity
}

function pickBrowserIdentity(element) {
  if (!element || typeof element !== 'object') return null
  const ref = typeof element.ref === 'string' ? element.ref : ''
  if (!ref) return null
  const identity = { ref }
  if (typeof element.name === 'string' && element.name) identity.name = element.name
  if (typeof element.role === 'string' && element.role) identity.role = element.role
  return identity
}

export class SnapshotIndex {
  constructor({
    maxSnapshots = MAX_SNAPSHOTS,
    maxElements = MAX_ELEMENTS_PER_SNAPSHOT,
    maxBrowserTabs = MAX_BROWSER_TABS,
    maxBrowserElements = MAX_BROWSER_ELEMENTS,
  } = {}) {
    this.maxSnapshots = maxSnapshots
    this.maxElements = maxElements
    this.maxBrowserTabs = maxBrowserTabs
    this.maxBrowserElements = maxBrowserElements
    this.snapshots = new Map()
    this.browserTabs = new Map()
  }

  clear() {
    this.snapshots.clear()
    this.browserTabs.clear()
  }

  rememberSnapshot(snapshotId, elements) {
    if (typeof snapshotId !== 'string' || !snapshotId) return
    if (!Array.isArray(elements)) return
    const map = new Map()
    for (const element of elements.slice(0, this.maxElements)) {
      const identity = pickIdentity(element)
      if (identity) map.set(identity.index, identity)
    }
    if (this.snapshots.has(snapshotId)) this.snapshots.delete(snapshotId)
    this.snapshots.set(snapshotId, map)
    while (this.snapshots.size > this.maxSnapshots) {
      this.snapshots.delete(this.snapshots.keys().next().value)
    }
  }

  lookupSnapshot(snapshotId, elementIndex) {
    if (typeof snapshotId !== 'string' || !snapshotId) return null
    const index = toIndex(elementIndex)
    const map = this.snapshots.get(snapshotId)
    if (index === null || !map) return null
    const found = map.get(index) || null
    if (found) {
      this.snapshots.delete(snapshotId)
      this.snapshots.set(snapshotId, map)
    }
    return found
  }

  rememberBrowser(key, elements) {
    if (typeof key !== 'string' || !key) return
    if (!Array.isArray(elements)) return
    const map = new Map()
    for (const element of elements.slice(0, this.maxBrowserElements)) {
      const identity = pickBrowserIdentity(element)
      if (identity) map.set(identity.ref, identity)
    }
    if (this.browserTabs.has(key)) this.browserTabs.delete(key)
    this.browserTabs.set(key, map)
    while (this.browserTabs.size > this.maxBrowserTabs) {
      this.browserTabs.delete(this.browserTabs.keys().next().value)
    }
  }

  lookupBrowser({ tabId, endpoint, ref } = {}) {
    if (typeof ref !== 'string' || !ref) return null
    const keys = []
    if (endpoint && tabId) keys.push(`${endpoint}|${tabId}`)
    if (tabId) keys.push(String(tabId))
    for (const key of keys) {
      const map = this.browserTabs.get(key)
      const found = map?.get(ref)
      if (found) return found
    }
    return null
  }

  /** Record every snapshot / browser element table present in a result tree. */
  rememberResult(result) {
    const seen = new Set()
    const visit = (value, depth) => {
      if (!value || typeof value !== 'object' || depth > 4 || seen.has(value)) return
      seen.add(value)
      if (typeof value.snapshot_id === 'string' && Array.isArray(value.elements)) {
        this.rememberSnapshot(value.snapshot_id, value.elements)
      }
      if (Array.isArray(value.elements)) {
        const tabId = typeof value.tab_id === 'string' ? value.tab_id : ''
        if (tabId) {
          const endpoint = typeof value.browser_endpoint === 'string' ? value.browser_endpoint : ''
          if (endpoint) this.rememberBrowser(`${endpoint}|${tabId}`, value.elements)
          this.rememberBrowser(tabId, value.elements)
        }
      }
      if (Array.isArray(value.steps)) for (const step of value.steps) visit(step, depth + 1)
      if (value.post_action_observation) visit(value.post_action_observation, depth + 1)
    }
    visit(result, 0)
  }
}
