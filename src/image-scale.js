/**
 * Dependency-free PNG downscaler for desk-pilot's optional display copies.
 * Supports 8-bit non-interlaced PNG (gray, gray+alpha, RGB, RGBA) — the format
 * win-pilot's WGC screenshots use. Anything else returns null so the caller can
 * keep the original screenshot untouched (never fails the action).
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { computeDownscale } from './image-mapping.js'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
let crcTable = null

function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Decode an 8-bit non-interlaced PNG into RGBA. Throws on unsupported/corrupt input. */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG')
  let pos = 8
  let ihdr = null
  const idat = []
  while (pos + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(pos)
    const type = buffer.toString('latin1', pos + 4, pos + 8)
    if (pos + 12 + len > buffer.length) throw new Error('truncated PNG chunk')
    const data = buffer.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (!ihdr || !idat.length) throw new Error('missing IHDR/IDAT')
  const { width, height, bitDepth, colorType, compression, filter, interlace } = ihdr
  if (bitDepth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0) throw new Error('unsupported PNG format')
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error('unsupported PNG color type')
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < height * (stride + 1)) throw new Error('truncated PNG image data')
  const out = Buffer.alloc(width * height * 4)
  let prev = Buffer.alloc(stride)
  let p = 0
  for (let y = 0; y < height; y += 1) {
    const f = raw[p]
    p += 1
    const row = Buffer.from(raw.subarray(p, p + stride))
    p += stride
    if (f === 1) {
      for (let i = channels; i < stride; i += 1) row[i] = (row[i] + row[i - channels]) & 0xff
    } else if (f === 2) {
      for (let i = 0; i < stride; i += 1) row[i] = (row[i] + prev[i]) & 0xff
    } else if (f === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= channels ? row[i - channels] : 0
        row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xff
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= channels ? row[i - channels] : 0
        const up = prev[i]
        const upLeft = i >= channels ? prev[i - channels] : 0
        row[i] = (row[i] + paeth(left, up, upLeft)) & 0xff
      }
    } else if (f !== 0) {
      throw new Error(`unsupported PNG filter ${f}`)
    }
    for (let x = 0; x < width; x += 1) {
      const src = x * channels
      const dst = (y * width + x) * 4
      if (colorType === 6) {
        out[dst] = row[src]; out[dst + 1] = row[src + 1]; out[dst + 2] = row[src + 2]; out[dst + 3] = row[src + 3]
      } else if (colorType === 2) {
        out[dst] = row[src]; out[dst + 1] = row[src + 1]; out[dst + 2] = row[src + 2]; out[dst + 3] = 255
      } else if (colorType === 4) {
        out[dst] = row[src]; out[dst + 1] = row[src]; out[dst + 2] = row[src]; out[dst + 3] = row[src + 1]
      } else {
        out[dst] = row[src]; out[dst + 1] = row[src]; out[dst + 2] = row[src]; out[dst + 3] = 255
      }
    }
    prev = row
  }
  return { width, height, rgba: out }
}

/** Encode RGBA pixels as a non-interlaced 8-bit RGBA PNG. */
export function encodePngRgba(rgba, width, height) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    const off = y * (stride + 1)
    raw[off] = 0
    rgba.copy(raw, off + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Area-average (box) downscale of RGBA pixels. */
export function downscaleRgba(src, sw, sh, dw, dh) {
  const dst = Buffer.alloc(dw * dh * 4)
  const xRatio = sw / dw
  const yRatio = sh / dh
  for (let dy = 0; dy < dh; dy += 1) {
    const sy0 = Math.floor(dy * yRatio)
    const sy1 = Math.min(sh, Math.max(sy0 + 1, Math.ceil((dy + 1) * yRatio)))
    for (let dx = 0; dx < dw; dx += 1) {
      const sx0 = Math.floor(dx * xRatio)
      const sx1 = Math.min(sw, Math.max(sx0 + 1, Math.ceil((dx + 1) * xRatio)))
      let r = 0; let g = 0; let b = 0; let a = 0; let n = 0
      for (let sy = sy0; sy < sy1; sy += 1) {
        let idx = (sy * sw + sx0) * 4
        for (let sx = sx0; sx < sx1; sx += 1) {
          r += src[idx]; g += src[idx + 1]; b += src[idx + 2]; a += src[idx + 3]
          idx += 4; n += 1
        }
      }
      const d = (dy * dw + dx) * 4
      dst[d] = Math.round(r / n)
      dst[d + 1] = Math.round(g / n)
      dst[d + 2] = Math.round(b / n)
      dst[d + 3] = Math.round(a / n)
    }
  }
  return dst
}

/** Downscale PNG bytes; returns null if it fits or is unsupported. */
export function downscalePngBuffer(buffer, maxDim) {
  let decoded
  try { decoded = decodePng(buffer) } catch { return null }
  const plan = computeDownscale(decoded.width, decoded.height, maxDim)
  if (!plan) return null
  const rgba = downscaleRgba(decoded.rgba, decoded.width, decoded.height, plan.image_width, plan.image_height)
  return {
    buffer: encodePngRgba(rgba, plan.image_width, plan.image_height),
    width: plan.image_width,
    height: plan.image_height,
    original_width: plan.original_width,
    original_height: plan.original_height,
    scale: plan.scale,
  }
}

/** Write a downscaled display copy next to the original and return its metadata. Never touches the original. */
export function downscalePngFile(srcPath, maxDim, { outDir } = {}) {
  const buffer = fs.readFileSync(srcPath)
  const scaled = downscalePngBuffer(buffer, maxDim)
  if (!scaled) return null
  const dir = outDir || path.dirname(srcPath)
  fs.mkdirSync(dir, { recursive: true })
  const base = path.basename(srcPath).replace(/\.png$/i, '')
  const outPath = path.join(dir, `${base}.max${Math.floor(maxDim)}-${scaled.width}x${scaled.height}.png`)
  fs.writeFileSync(outPath, scaled.buffer)
  return {
    path: outPath,
    image_width: scaled.width,
    image_height: scaled.height,
    original_width: scaled.original_width,
    original_height: scaled.original_height,
    scale: scaled.scale,
  }
}