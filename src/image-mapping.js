/**
 * Pure geometry for desk-pilot's optional display downscaling.
 *
 * Screenshots are normally returned at the original window pixel size. When the
 * caller asks for `maxDim`, engine.js renders a smaller display copy and keeps
 * the original win-pilot screenshot untouched. These functions map coordinates
 * between the scaled display image and the original window image using the
 * pixel-center rule:
 *   original = round(image * scale + (scale - 1) / 2) + origin
 *   image    = floor((original - origin) / scale)
 * where scale = originalWidth / imageWidth (>= 1) and origin is the screenshot's
 * offset in the original image coordinate space (0,0 for a full-window shot).
 */

export const DEFAULT_MAX_DIM = 1280

/** Accept only a sane positive integer pixel bound; returns null when absent/invalid. */
export function parseMaxDim(value) {
  if (value === undefined || value === null || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return null
  const rounded = Math.floor(n)
  if (rounded < 64 || rounded > 8192) return null
  return rounded
}

/**
 * The 1280 preset keeps the long side <= 1280 and the short side <= 720
 * (16:9 box). maxDim is the long-side bound; the short-side bound scales with it.
 */
export function maxBoxFor(maxDim) {
  const longSide = Math.max(1, Math.floor(maxDim))
  const shortSide = Math.max(1, Math.round((longSide * 9) / 16))
  return { maxLong: longSide, maxShort: shortSide }
}

/**
 * Compute the downscale ratio for an image, or null when no downscale is needed.
 * scale is original / image (e.g. 1920 -> 1280 gives 1.5).
 * @returns {{scale:number,image_width:number,image_height:number,original_width:number,original_height:number}|null}
 */
export function computeDownscale(width, height, maxDim = DEFAULT_MAX_DIM) {
  const w = Number(width)
  const h = Number(height)
  const bound = parseMaxDim(maxDim)
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return null
  if (!bound) return null
  const longSide = Math.max(w, h)
  const shortSide = Math.min(w, h)
  const { maxLong, maxShort } = maxBoxFor(bound)
  if (longSide <= maxLong && shortSide <= maxShort) return null
  const scale = Math.max(w / maxLong, h / maxShort)
  if (!(scale > 1)) return null
  const imageWidth = Math.max(1, Math.min(w, Math.round(w / scale)))
  const imageHeight = Math.max(1, Math.min(h, Math.round(h / scale)))
  return {
    scale,
    image_width: imageWidth,
    image_height: imageHeight,
    original_width: w,
    original_height: h,
  }
}

function assertMap(map) {
  if (!map || typeof map !== 'object') throw new RangeError('image map is required')
  const scale = Number(map.scale)
  const iw = Number(map.image_width)
  const ih = Number(map.image_height)
  const ox = Number(map.x ?? 0)
  const oy = Number(map.y ?? 0)
  if (!Number.isFinite(scale) || scale <= 0) throw new RangeError('image map scale must be > 0')
  if (!Number.isInteger(iw) || !Number.isInteger(ih) || iw <= 0 || ih <= 0) throw new RangeError('image map dimensions must be positive integers')
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) throw new RangeError('image map origin must be finite')
  return { scale, iw, ih, ox, oy }
}

/** Scaled-image pixel -> original-image pixel (pixel center rule). Throws RangeError out of bounds. */
export function imageToOriginal(ix, iy, map) {
  const { scale, iw, ih, ox, oy } = assertMap(map)
  if (!Number.isFinite(ix) || !Number.isFinite(iy)) throw new RangeError('image coordinates must be finite')
  const px = Math.trunc(ix)
  const py = Math.trunc(iy)
  if (px < 0 || px >= iw || py < 0 || py >= ih) {
    throw new RangeError(`image point (${ix}, ${iy}) outside ${iw}x${ih}`)
  }
  const sx = Math.round(px * scale + (scale - 1) / 2) + ox
  const sy = Math.round(py * scale + (scale - 1) / 2) + oy
  const ow = Number(map.original_width)
  const oh = Number(map.original_height)
  if (Number.isFinite(ow) && (sx < 0 || sx >= ow)) throw new RangeError(`mapped x ${sx} outside original width ${ow}`)
  if (Number.isFinite(oh) && (sy < 0 || sy >= oh)) throw new RangeError(`mapped y ${sy} outside original height ${oh}`)
  return { x: sx, y: sy }
}

/** Original-image pixel -> scaled-image pixel. Throws RangeError out of bounds. */
export function originalToImage(sx, sy, map) {
  const { scale, iw, ih, ox, oy } = assertMap(map)
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) throw new RangeError('original coordinates must be finite')
  const px = Math.floor((sx - ox) / scale)
  const py = Math.floor((sy - oy) / scale)
  if (px < 0 || px >= iw || py < 0 || py >= ih) {
    throw new RangeError(`original point (${sx}, ${sy}) outside scaled image ${iw}x${ih}`)
  }
  return { x: px, y: py }
}