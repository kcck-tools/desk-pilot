/**
 * Result-layer display image policy for desk-pilot.
 *
 * Optional `maxDim` makes a downscaled display copy of screenshots in the
 * result. The win-pilot original file, screenshot_id and rect stay untouched;
 * the record's `path` is redirected to the display copy and gains
 * original_path / image_width / image_height / scale fields (scale =
 * originalWidth / imageWidth, >= 1) for coordinate mapping.
 *
 * Covers every place win-pilot returns a screenshot: top-level `screenshot`,
 * top-level screenshot-action records (path/width/height), `steps[]`,
 * `post_action_observation`, and the `screenshots[]` history entries.
 * Hidden-window screenshots (JPEG via PrintWindow) are skipped by the caller.
 */
import fs from 'node:fs'
import { parseMaxDim } from './image-mapping.js'
import { downscalePngFile } from './image-scale.js'

function isScreenshotRecord(node) {
  return node && typeof node === 'object'
    && typeof node.path === 'string' && node.path
    && Number.isFinite(Number(node.width)) && Number.isFinite(Number(node.height))
    && (node.viewport !== undefined || node.rect !== undefined || node.screenshot_id !== undefined || typeof node.id === 'string')
}

function windowOrigin(record) {
  const vp = record && typeof record.viewport === 'object' && record.viewport ? record.viewport : null
  if (vp && typeof vp.coordinate_space === 'string' && vp.coordinate_space !== 'window') return null
  const x = vp && Number.isFinite(Number(vp.x)) ? Number(vp.x) : 0
  const y = vp && Number.isFinite(Number(vp.y)) ? Number(vp.y) : 0
  return { x, y }
}

/**
 * Mutates result screenshot records in place when a valid maxDim was requested.
 * Never throws to the caller for image processing failures; leaves originals intact.
 * @returns {{value:object, map:object|null, hasScreenshot:boolean}}
 */
export function applyDisplayImagePolicy(value, { maxDim } = {}) {
  if (!value || typeof value !== 'object' || value.ok === false) return { value, map: null, hasScreenshot: false }
  const bound = parseMaxDim(maxDim)
  const cache = new Map() // original path -> metadata or null
  let map = null
  let hasScreenshot = false

  const processRecord = record => {
    if (!record || typeof record !== 'object') return null
    if (record.original_path !== undefined) {
      return {
        path: record.path,
        original_path: record.original_path,
        image_width: record.image_width,
        image_height: record.image_height,
        scale: record.scale,
        original_width: record.original_width,
        original_height: record.original_height,
      }
    }
    const original = record.path
    if (cache.has(original)) return cache.get(original)
    let meta = null
    let stat = null
    try { stat = fs.statSync(original) } catch { stat = null }
    if (stat && stat.isFile()) {
      if (!bound) return null
      if (!/\.png$/i.test(original)) return null // hidden-window JPEG etc. stays untouched
      try {
        const scaled = downscalePngFile(original, bound)
        if (scaled) {
          meta = {
            path: scaled.path,
            original_path: original,
            image_width: scaled.image_width,
            image_height: scaled.image_height,
            scale: scaled.scale,
            original_width: scaled.original_width,
            original_height: scaled.original_height,
          }
          record.original_path = original
          record.image_width = scaled.image_width
          record.image_height = scaled.image_height
          record.scale = scaled.scale
          record.path = scaled.path
        }
      } catch { meta = null }
    }
    cache.set(original, meta)
    return meta
  }

  const registerMap = (record, meta) => {
    if (map || !meta) return
    const origin = windowOrigin(record)
    if (!origin) return
    map = {
      scale: meta.scale,
      x: origin.x,
      y: origin.y,
      image_width: meta.image_width,
      image_height: meta.image_height,
      original_width: meta.original_width,
      original_height: meta.original_height,
      original_path: meta.original_path,
      path: meta.path,
    }
  }

  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return
    if (node.screenshot && typeof node.screenshot === 'object' && typeof node.screenshot.path === 'string') {
      hasScreenshot = true
      registerMap(node.screenshot, processRecord(node.screenshot))
    }
    if (isScreenshotRecord(node) && !(node.screenshot && node.screenshot.path === node.path)) {
      hasScreenshot = true
      registerMap(node, processRecord(node))
    }
    if (node.post_action_observation) visit(node.post_action_observation, depth + 1)
    if (Array.isArray(node.steps)) for (const step of node.steps) visit(step, depth + 1)
    if (Array.isArray(node.screenshots)) {
      for (const entry of node.screenshots) {
        if (!entry || typeof entry.path !== 'string') continue
        const meta = cache.get(entry.path)
        if (meta) {
          entry.original_path = entry.path
          entry.image_width = meta.image_width
          entry.image_height = meta.image_height
          entry.scale = meta.scale
          entry.path = meta.path
        }
      }
    }
  }

  visit(value, 0)
  return { value, map, hasScreenshot }
}