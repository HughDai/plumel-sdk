import { PAPER_TEXTURE } from '../shared/constants'
import { parseColorToRGBA } from './color'
import type { ViewportTransform } from './canvas-engine'

const TILE_SIZE = 256
const TILE_MASK = TILE_SIZE - 1

export interface PaperProfile {
  roughness: number // 0..1 acoustic & friction multiplier
  toothStrength: number // 0..1 ink-to-paper edge bite
  visualAlphaDark: number
  visualAlphaLight: number
}

export const PAPER_PROFILES: Record<PAPER_TEXTURE, PaperProfile> = {
  [PAPER_TEXTURE.Smooth]: {
    roughness: 0.12,
    toothStrength: 0.06,
    visualAlphaDark: 0.02,
    visualAlphaLight: 0.025
  },
  [PAPER_TEXTURE.Notebook]: {
    roughness: 0.45,
    toothStrength: 0.28,
    visualAlphaDark: 0.065,
    visualAlphaLight: 0.075
  },
  [PAPER_TEXTURE.Xuan]: {
    roughness: 0.68,
    toothStrength: 0.48,
    visualAlphaDark: 0.1,
    visualAlphaLight: 0.115
  },
  [PAPER_TEXTURE.Rough]: {
    roughness: 0.92,
    toothStrength: 0.65,
    visualAlphaDark: 0.14,
    visualAlphaLight: 0.155
  }
}

function tileHash (x: number, y: number, seed: number): number {
  const tx = x & TILE_MASK
  const ty = y & TILE_MASK
  let n = Math.imul(tx, 374761393) + Math.imul(ty, 668265263) + Math.imul(seed, 1442695041)
  n = (n ^ (n >>> 13)) >>> 0
  n = Math.imul(n, 1274126177) >>> 0
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296
}

/** Smooth tileable 2D value noise in [0, 1] */
function smoothNoise (x: number, y: number, period: number, seed: number): number {
  const gx = Math.floor(x)
  const gy = Math.floor(y)
  const fx = x - gx
  const fy = y - gy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)

  const x0 = ((gx % period) + period) % period
  const y0 = ((gy % period) + period) % period
  const x1 = (x0 + 1) % period
  const y1 = (y0 + 1) % period

  const v00 = tileHash(x0, y0, seed)
  const v10 = tileHash(x1, y0, seed)
  const v01 = tileHash(x0, y1, seed)
  const v11 = tileHash(x1, y1, seed)

  const top = v00 + (v10 - v00) * ux
  const bot = v01 + (v11 - v01) * ux
  return top + (bot - top) * uy
}

const heightMapCache = new Map<PAPER_TEXTURE, Uint8Array>()
const tileCanvasCache = new Map<string, HTMLCanvasElement>()

/**
 * Generates a deterministic seamless 256x256 paper height map (0..255).
 */
export function getPaperHeightMap (mode: PAPER_TEXTURE): Uint8Array {
  const cached = heightMapCache.get(mode)
  if (cached) return cached

  const map = new Uint8Array(TILE_SIZE * TILE_SIZE)

  for (let y = 0; y < TILE_SIZE; y++) {
    for (let x = 0; x < TILE_SIZE; x++) {
      let h = 0.5
      if (mode === PAPER_TEXTURE.Smooth) {
        const fine = tileHash(x, y, 1)
        h = 0.72 + (fine - 0.5) * 0.16
      } else if (mode === PAPER_TEXTURE.Notebook) {
        const fine = tileHash(x, y, 2)
        const mid = smoothNoise(x / 4, y / 4, TILE_SIZE / 4, 3)
        h = fine * 0.45 + mid * 0.55
      } else if (mode === PAPER_TEXTURE.Xuan) {
        // Organic Xuan paper: woven long horizontal & vertical fibers + soft pulp clouds
        const pulp = smoothNoise(x / 8, y / 8, TILE_SIZE / 8, 5)
        const fiberH = smoothNoise(x / 16, y / 2, TILE_SIZE / 16, 7)
        const fiberV = smoothNoise(x / 2, y / 16, TILE_SIZE / 16, 11)
        const speckle = tileHash(x, y, 13)
        h = pulp * 0.35 + fiberH * 0.28 + fiberV * 0.22 + speckle * 0.15
      } else {
        // Rough watercolor / blackboard tooth: bold cold-press peaks & deep valleys
        const coarse = smoothNoise(x / 6, y / 6, TILE_SIZE / 6, 17)
        const medium = smoothNoise(x / 3, y / 3, TILE_SIZE / 3, 19)
        const grit = tileHash(x, y, 23)
        const raw = coarse * 0.45 + medium * 0.35 + grit * 0.2
        // Increase contrast for pronounced peaks/valleys
        h = Math.max(0, Math.min(1, (raw - 0.5) * 1.45 + 0.5))
      }
      map[y * TILE_SIZE + x] = Math.round(Math.max(0, Math.min(1, h)) * 255)
    }
  }

  heightMapCache.set(mode, map)
  return map
}

/**
 * Fast O(1) world-coordinate paper height lookup in [0, 1].
 * Peaks (~1.0) catch ink readily; valleys (~0.0) resist light ink like real paper tooth.
 */
export function samplePaperHeight (mode: PAPER_TEXTURE, worldX: number, worldY: number): number {
  const map = getPaperHeightMap(mode)
  const ix = Math.floor(worldX) & TILE_MASK
  const iy = Math.floor(worldY) & TILE_MASK
  return map[iy * TILE_SIZE + ix] / 255
}

function getPaperTileCanvas (mode: PAPER_TEXTURE, isDarkBg: boolean): HTMLCanvasElement {
  const key = `${mode}:${isDarkBg ? 'dark' : 'light'}`
  const existing = tileCanvasCache.get(key)
  if (existing) return existing

  const canvas = document.createElement('canvas')
  canvas.width = TILE_SIZE
  canvas.height = TILE_SIZE
  const ctx = canvas.getContext('2d')
  if (!ctx) return canvas

  const map = getPaperHeightMap(mode)
  const profile = PAPER_PROFILES[mode]
  const alphaMax = isDarkBg ? profile.visualAlphaDark : profile.visualAlphaLight
  const img = ctx.createImageData(TILE_SIZE, TILE_SIZE)
  const d = img.data

  for (let i = 0; i < map.length; i++) {
    const v = map[i] / 255 // 0..1
    const idx = i * 4
    // Emboss-like light/shadow speckles so paper grain reads naturally on both dark and light backgrounds
    const isPeak = v >= 0.5
    const strength = Math.abs(v - 0.5) * 2
    if (isDarkBg) {
      d[idx] = isPeak ? 255 : 0
      d[idx + 1] = isPeak ? 252 : 0
      d[idx + 2] = isPeak ? 245 : 0
      d[idx + 3] = Math.round(strength * alphaMax * 255)
    } else {
      d[idx] = isPeak ? 255 : 95
      d[idx + 1] = isPeak ? 253 : 82
      d[idx + 2] = isPeak ? 245 : 64
      d[idx + 3] = Math.round(strength * alphaMax * 255)
    }
  }
  ctx.putImageData(img, 0, 0)
  tileCanvasCache.set(key, canvas)
  return canvas
}

/**
 * Renders the seamless world-aligned paper texture onto the background canvas layer.
 */
export function renderPaperTexture (
  ctx: CanvasRenderingContext2D,
  mode: PAPER_TEXTURE,
  width: number,
  height: number,
  pixelRatio: number,
  viewport: ViewportTransform,
  bgColor: string
): void {
  const pw = Math.round(width * pixelRatio)
  const ph = Math.round(height * pixelRatio)

  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, pw, ph)

  if (mode === PAPER_TEXTURE.Smooth) {
    ctx.restore()
    return
  }

  const bg = parseColorToRGBA(bgColor)
  const lum = bg.a < 0.2 ? 1 : (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255
  const isDark = lum < 0.5
  const tile = getPaperTileCanvas(mode, isDark)
  const pattern = ctx.createPattern(tile, 'repeat')
  if (!pattern) {
    ctx.restore()
    return
  }

  const s = viewport.scale
  ctx.setTransform(pixelRatio * s, 0, 0, pixelRatio * s, pixelRatio * viewport.offsetX, pixelRatio * viewport.offsetY)
  ctx.fillStyle = pattern
  ctx.fillRect(
    -viewport.offsetX / s,
    -viewport.offsetY / s,
    width / s,
    height / s
  )
  ctx.restore()
}
