import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  computeDownscale,
  imageToOriginal,
  originalToImage,
  parseMaxDim,
} from '../src/image-mapping.js'
import { decodePng, encodePngRgba, downscalePngBuffer } from '../src/image-scale.js'
import { applyDisplayImagePolicy } from '../src/image-display.js'
import { sanitizeRequest } from '../src/policy.js'

process.env.DESK_PILOT_AUDIT_FILE = 'off'

test('parseMaxDim accepts sane bounds and rejects invalid values', () => {
  assert.equal(parseMaxDim(1280), 1280)
  assert.equal(parseMaxDim('1280'), 1280)
  assert.equal(parseMaxDim(undefined), null)
  assert.equal(parseMaxDim(null), null)
  assert.equal(parseMaxDim(''), null)
  for (const bad of [0, -5, 63, 9000, 'abc', NaN, Infinity]) assert.equal(parseMaxDim(bad), null)
})

test('computeDownscale matches the 1280 (1280x720 box) requirement and 1:1 boundary', () => {
  const a = computeDownscale(1920, 1080, 1280)
  assert.equal(a.scale, 1.5)
  assert.equal(a.image_width, 1280)
  assert.equal(a.image_height, 720)
  assert.equal(a.original_width, 1920)
  assert.equal(a.original_height, 1080)

  const b = computeDownscale(1920, 1032, 1280)
  assert.equal(b.scale, 1.5)
  assert.equal(b.image_width, 1280)
  assert.equal(b.image_height, 688)

  // Already inside the 1280x720 box: no scaling.
  assert.equal(computeDownscale(1280, 720, 1280), null)
  assert.equal(computeDownscale(800, 600, 1280), null)
  assert.equal(computeDownscale(0, 100, 1280), null)
  assert.equal(computeDownscale(1920, 1080, null), null)
  // 1:1 boundary: maxDim 64 with a 64x36 image stays unscaled.
  assert.equal(computeDownscale(64, 36, 64), null)
})

test('pixel-center mapping round-trips every scaled pixel (1920x1080 -> 1280x720)', () => {
  const map = { scale: 1.5, image_width: 1280, image_height: 720, original_width: 1920, original_height: 1080, x: 0, y: 0 }
  for (let iy = 0; iy < 720; iy += 1) {
    for (let ix = 0; ix < 1280; ix += 1) {
      const o = imageToOriginal(ix, iy, map)
      assert.ok(o.x >= 0 && o.x < 1920 && o.y >= 0 && o.y < 1080)
      assert.deepEqual(originalToImage(o.x, o.y, map), { x: ix, y: iy })
    }
  }
  // Explicit pixel-center values from the formula.
  assert.deepEqual(imageToOriginal(0, 0, map), { x: 0, y: 0 })
  assert.deepEqual(imageToOriginal(1, 1, map), { x: 2, y: 2 })
  assert.deepEqual(originalToImage(2, 2, map), { x: 1, y: 1 })
})

test('mapping honours x/y origin offset (region screenshot)', () => {
  const map = { scale: 1.5, image_width: 100, image_height: 50, original_width: 200, original_height: 100, x: 30, y: 20 }
  assert.deepEqual(imageToOriginal(0, 0, map), { x: 30, y: 20 })
  assert.deepEqual(imageToOriginal(1, 1, map), { x: 32, y: 22 })
  assert.deepEqual(originalToImage(32, 22, map), { x: 1, y: 1 })
  assert.deepEqual(originalToImage(30, 20, map), { x: 0, y: 0 })
})

test('1:1 mapping boundary and out-of-bounds errors', () => {
  const one = { scale: 1, image_width: 10, image_height: 10, original_width: 10, original_height: 10, x: 0, y: 0 }
  assert.deepEqual(imageToOriginal(0, 0, one), { x: 0, y: 0 })
  assert.deepEqual(imageToOriginal(9, 9, one), { x: 9, y: 9 })
  assert.deepEqual(originalToImage(0, 0, one), { x: 0, y: 0 })
  assert.deepEqual(originalToImage(9, 9, one), { x: 9, y: 9 })
  for (const [x, y] of [[-1, 0], [0, -1], [10, 0], [0, 10], [10, 10]]) {
    assert.throws(() => imageToOriginal(x, y, one), RangeError)
    assert.throws(() => originalToImage(x, y, one), RangeError)
  }
  assert.throws(() => imageToOriginal(NaN, 0, one), RangeError)
  assert.throws(() => originalToImage(Infinity, 0, one), RangeError)
})

test('PNG downscale resizes 128x72 to 64x36 and keeps colors', () => {
  const w = 128; const h = 72
  const px = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4
      px[i] = 200; px[i + 1] = 100; px[i + 2] = 50; px[i + 3] = 255
    }
  }
  const png = encodePngRgba(px, w, h)
  const out = downscalePngBuffer(png, 64)
  assert.ok(out)
  assert.equal(out.width, 64)
  assert.equal(out.height, 36)
  assert.equal(out.original_width, 128)
  assert.equal(out.original_height, 72)
  assert.equal(out.scale, 2)
  const decoded = decodePng(out.buffer)
  assert.equal(decoded.width, 64)
  assert.equal(decoded.height, 36)
  assert.deepEqual([...decoded.rgba.subarray(0, 4)], [200, 100, 50, 255])
  // Unsupported -> null, never throws.
  assert.equal(downscalePngBuffer(Buffer.from('not-a-png'), 64), null)
})

test('applyDisplayImagePolicy redirects display path and adds mapping fields without touching originals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pilot-img-'))
  try {
    const w = 128; const h = 72
    const rgba = Buffer.alloc(w * h * 4, 180)
    const png = encodePngRgba(rgba, w, h)
    const original = path.join(dir, 'shot-orig.png')
    fs.writeFileSync(original, png)
    const before = fs.readFileSync(original)
    const result = {
      ok: true,
      screenshot_id: 'sid-1',
      screenshot: {
        id: 'sid-1',
        path: original,
        width: w,
        height: h,
        viewport: { coordinate_space: 'window', x: 0, y: 0, width: w, height: h },
      },
      screenshots: [{ id: 'sid-1', path: original, originX: 0, originY: 0 }],
      rect: { x: 10, y: 20, width: w, height: h },
    }
    const { map, hasScreenshot } = applyDisplayImagePolicy(result, { maxDim: 64 })
    assert.equal(hasScreenshot, true)
    assert.ok(map)
    assert.equal(map.scale, 2)
    assert.equal(map.image_width, 64)
    assert.equal(map.image_height, 36)
    assert.equal(result.screenshot.path.endsWith('.max64-64x36.png'), true)
    assert.equal(result.screenshot.original_path, original)
    assert.equal(result.screenshot.width, w) // original dimensions kept
    assert.equal(result.screenshot.height, h)
    assert.equal(result.screenshot_id, 'sid-1')
    assert.deepEqual(result.rect, { x: 10, y: 20, width: w, height: h })
    assert.equal(result.screenshots[0].path, result.screenshot.path)
    assert.equal(result.screenshots[0].original_path, original)
    assert.deepEqual(fs.readFileSync(original), before) // original untouched
    assert.equal(fs.existsSync(result.screenshot.path), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('applyDisplayImagePolicy skips failed results, non-PNG, and no-maxDim', () => {
  const failed = { ok: false, screenshot: { path: 'x.png', width: 100, height: 100 } }
  assert.equal(applyDisplayImagePolicy(failed, { maxDim: 64 }).hasScreenshot, false)
  const jpg = { ok: true, screenshot: { path: 'x.jpg', width: 1920, height: 1080 } }
  assert.equal(applyDisplayImagePolicy(jpg, { maxDim: 64 }).map, null)
  assert.equal(jpg.screenshot.path, 'x.jpg')
  const unscaled = { ok: true, screenshot: { path: 'x.png', width: 100, height: 100 } }
  assert.equal(applyDisplayImagePolicy(unscaled, {}).map, null)
  assert.equal(unscaled.screenshot.path, 'x.png')
})

test('sanitizeRequest strips maxDim before win-pilot and leaves click element_index/snapshot_id intact', () => {
  const single = sanitizeRequest({ action: 'get_window_state', hwnd: 10, maxDim: 1280 })
  assert.equal(single.ok, true)
  assert.equal('maxDim' in single.request, false)

  const batch = sanitizeRequest({
    action: 'batch',
    maxDim: 1280,
    actions: [
      { action: 'get_window_state', hwnd: 10, maxDim: 1280 },
      { action: 'click', hwnd: 10, element_index: 3, snapshot_id: 's1', maxDim: 1280 },
    ],
  })
  assert.equal(batch.ok, true)
  assert.equal('maxDim' in batch.request, false)
  assert.equal(batch.request.actions[0].maxDim, undefined)
  assert.equal(batch.request.actions[1].maxDim, undefined)
  assert.equal(batch.request.actions[1].element_index, 3)
  assert.equal(batch.request.actions[1].snapshot_id, 's1')
})