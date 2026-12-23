import { BRUSH_MODE, PAPER_TEXTURE, PEN_MODE, PRESSURE_CURVE } from '../shared/constants'
import {
  STROKE_POINT_STRIDE,
  type PressurePoint,
  type StrokeConfig,
  type StrokeData
} from '../shared/types'
import { BezierLine, Vec2Math, type BezierStepPoint } from '../shared/brush-lib'
import SplineInterpolator from '../shared/spline-interpolator'
import { parseColorToRGBA, rgbaToCss } from './color'
import { PAPER_PROFILES, samplePaperHeight } from './paper-texture'
import { applyPressureCurve } from './stroke'
import {
  buildOutlineFromSamples,
  buildOutlineFromStroke,
  fillStrokeOutline,
  isVectorOutlineBrush,
  type OutlineSample
} from './stroke-outline'
import alphaChalkUrl from '../assets/images/alpha_chalk.png'
import chineseTipWetUrl from '../assets/brushes/chinese-tip-wet.png'
import chineseTipDryUrl from '../assets/brushes/chinese-tip-dry.png'

const TWO_PI = Math.PI * 2
const CALLIGRAPHY_BASE_ANGLE = (-42 * Math.PI) / 180
const CHINESE_BASE_ANGLE = (-42 * Math.PI) / 180
const SQUARE_BASE_ANGLE = (12 * Math.PI) / 180
const HIGHLIGHTER_ANGLE = (-22 * Math.PI) / 180
const HIGHLIGHTER_MAX_ALPHA = 0.38
const WATERCOLOR_MAX_ALPHA = 0.52

const SPACING_POINTS: readonly [number, number][] = [
  [0, 3.6],
  [8, 2.8],
  [16, 2.4],
  [35, 2.0],
  [60, 1.8],
  [100, 1.5]
]

const spacingSpline = new SplineInterpolator(SPACING_POINTS)

/**
 * Per-brush stamp spacing factor (relative to stroke radius).
 */
export function computeBrushSpacing (diameter: number, mode: BRUSH_MODE = BRUSH_MODE.Circle): number {
  const base = Math.max(1.4, spacingSpline.interpolate(diameter)) / 15
  switch (mode) {
    case BRUSH_MODE.Chalk:
      return Math.max(0.45, base * 2.4)
    case BRUSH_MODE.Pencil:
      return Math.max(0.28, base * 1.35)
    case BRUSH_MODE.Calligraphy:
    case BRUSH_MODE.FlexNib:
    case BRUSH_MODE.BrushPen:
      return Math.max(0.08, base * 0.65)
    case BRUSH_MODE.ChineseBrush:
      return Math.max(0.05, base * 0.34)
    case BRUSH_MODE.Crayon:
      return Math.max(0.18, base * 1.05)
    case BRUSH_MODE.Watercolor:
      return Math.max(0.14, base * 0.85)
    case BRUSH_MODE.Square:
    case BRUSH_MODE.Highlighter:
      return Math.max(0.1, base * 0.75)
    case BRUSH_MODE.Circle:
    default:
      return base
  }
}

/** Deterministic pseudo-random helper [0, 1) so Undo/Redo replay matches live strokes 100%. */
function hash2d (x: number, y: number, seed: number): number {
  const n = Math.sin(x * 12.9898 + y * 78.233 + seed * 37.719) * 43758.5453
  return n - Math.floor(n)
}

/**
 * Asymmetric bristle pressure inertia (Apple Pencil / Zen Brush feel):
 * Fast response when pressing down (splaying bristles), smooth elastic damping when lifting
 * to prevent bumpy "beaded" transitions on thin releases.
 */
export function stepBrushPressure (prev: number, target: number): number {
  const clampedPrev = Vec2Math.clamp(prev, 0, 1)
  const clampedTarget = Vec2Math.clamp(target, 0, 1)
  const alpha = clampedTarget > clampedPrev ? 0.58 : 0.30
  return clampedPrev + (clampedTarget - clampedPrev) * alpha
}

export interface ChineseBrushMetrics {
  radius: number
  dryness: number
  speedNorm: number
}

/**
 * Pure deterministic Chinese brush dynamics combining:
 * 1. Pressure belly expansion (fine tip -> plush belly)
 * 2. Apple-Pencil-style velocity thinning (slow 顿笔 swells ~1.14x, rapid sweep thins ~0.54x)
 * 3. Continuous wet-to-dry flying-white (飞白) modulated by speed, ink reservoir, pressure & paper tooth.
 */
export function computeChineseBrushMetrics (
  baseRadius: number,
  smoothPressure: number,
  speed: number,
  inkLoad: number,
  hasSizePressure: boolean,
  toothIntensity: number
): ChineseBrushMetrics {
  const pNorm = Vec2Math.clamp(smoothPressure, 0, 1)
  const speedNorm = Vec2Math.clamp((speed - 2) / 32, 0, 1)

  // Velocity thinning: slow pause/顿笔 swells smoothly; brisk sweep slims down crisply
  const speedFactor = 1.15 - 0.60 * Math.pow(speedNorm, 0.85)

  // High-contrast calligraphic press curve (p^1.42): needle-fine on light touch -> plush belly on press
  const tipMin = Math.max(0.22, baseRadius * 0.09)
  const bellyMax = Math.max(1.8, baseRadius * 2.45)
  const pressureRadius = hasSizePressure
    ? tipMin + (bellyMax - tipMin) * Math.pow(pNorm, 1.42)
    : bellyMax * 0.68

  const radius = Math.max(0.22, pressureRadius * speedFactor)

  // Continuous dryness [0..1] with zero hard cutoff
  const clampedInk = Vec2Math.clamp(inkLoad, 0, 1)
  const speedDryThreshold = Math.max(0.26, 0.46 - toothIntensity * 0.16)
  const speedDry = Vec2Math.clamp((speedNorm - speedDryThreshold) / (1 - speedDryThreshold), 0, 1)
  const inkDry = Vec2Math.clamp((0.55 - clampedInk) / 0.55, 0, 1)
  const rawDryness = Math.max(speedDry * 0.92, inkDry * 0.78) * (1.12 - pNorm * 0.48)
  const dryness = Vec2Math.clamp(rawDryness, 0, 1)

  return { radius, dryness, speedNorm }
}

export interface ChineseTailTaper {
  length: number
  steps: number
  minRadius: number
}

/**
 * Intelligent velocity-driven exit taper (智能抬笔出锋):
 * Fast flicks (撇/捺/钩/挑) extend a crisp exponentially tapered bristle tip;
 * slow deliberate stops (垂露/顿收) stay naturally rounded with zero artificial spike.
 */
export function computeChineseTailTaper (
  exitSpeed: number,
  endRadius: number,
  baseRadius: number
): ChineseTailTaper {
  if (exitSpeed < 3.6 || endRadius < 0.35) {
    return { length: 0, steps: 0, minRadius: 0.16 }
  }
  const flickFactor = Vec2Math.clamp((exitSpeed - 3.6) / 18, 0, 1)
  const scaleRef = Math.max(2.5, Math.min(baseRadius * 1.5, endRadius * 2.0))
  const length = Vec2Math.clamp(scaleRef * (0.85 + flickFactor * 2.4), 5, Math.max(22, baseRadius * 4.8))
  const minRadius = Math.min(endRadius * 0.2, 0.16)
  const steps = Math.max(10, Math.min(54, Math.ceil(length / 0.45)))
  return { length, steps, minRadius }
}

interface MipmapSet {
  c32: HTMLCanvasElement
  c64: HTMLCanvasElement
  c128: HTMLCanvasElement
  c256?: HTMLCanvasElement
}

type ProceduralStampKind = 'chinese-wet' | 'chinese-dry' | 'watercolor-wash'

interface CrayonTileSet {
  light: HTMLCanvasElement
  mid: HTMLCanvasElement
  heavy: HTMLCanvasElement
}

function periodicNoise2d (x: number, y: number, period: number, seed: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const xf = x - xi
  const yf = y - yi
  const u = xf * xf * (3 - 2 * xf)
  const v = yf * yf * (3 - 2 * yf)
  const x0 = ((xi % period) + period) % period
  const y0 = ((yi % period) + period) % period
  const x1 = (x0 + 1) % period
  const y1 = (y0 + 1) % period

  const n00 = hash2d(x0, y0, seed)
  const n10 = hash2d(x1, y0, seed)
  const n01 = hash2d(x0, y1, seed)
  const n11 = hash2d(x1, y1, seed)
  const nx0 = n00 + (n10 - n00) * u
  const nx1 = n01 + (n11 - n01) * u
  return nx0 + (nx1 - nx0) * v
}

class TextureCache {
  private readonly rawImages: Partial<Record<BRUSH_MODE, HTMLImageElement>> = {}
  private readonly rawTipImages: Partial<Record<ProceduralStampKind, HTMLImageElement>> = {}
  private readonly cache = new Map<string, MipmapSet>()
  private readonly crayonTileCache = new Map<string, CrayonTileSet>()
  private readonly crayonPatternCache = new WeakMap<CanvasRenderingContext2D, Map<string, { light: CanvasPattern | null; mid: CanvasPattern | null; heavy: CanvasPattern | null }>>()
  private readonly maxEntries = 48
  private crayonHeightField: Float32Array | null = null
  private loadPromise: Promise<void> | null = null

  ensureLoaded (): Promise<void> {
    if (typeof Image === 'undefined') return Promise.resolve()
    if (this.loadPromise) return this.loadPromise

    const modeSources: [BRUSH_MODE, string][] = [
      [BRUSH_MODE.Chalk, alphaChalkUrl]
    ]
    const tipSources: [ProceduralStampKind, string][] = [
      ['chinese-wet', chineseTipWetUrl],
      ['chinese-dry', chineseTipDryUrl]
    ]

    this.loadPromise = Promise.all([
      ...modeSources.map(([mode, url]) => new Promise<void>((resolve) => {
        const img = new Image()
        img.crossOrigin = 'anonymous'
        img.onload = () => {
          this.rawImages[mode] = img
          for (const key of Array.from(this.cache.keys())) {
            if (key.startsWith(mode + ':')) this.cache.delete(key)
          }
          resolve()
        }
        img.onerror = () => resolve()
        img.src = url
      })),
      ...tipSources.map(([kind, url]) => new Promise<void>((resolve) => {
        const img = new Image()
        img.crossOrigin = 'anonymous'
        img.onload = () => {
          this.rawTipImages[kind] = img
          for (const key of Array.from(this.cache.keys())) {
            if (key.startsWith(kind + ':')) this.cache.delete(key)
          }
          resolve()
        }
        img.onerror = () => resolve()
        img.src = url
      }))
    ]).then(() => undefined)

    return this.loadPromise
  }

  getMipmaps (mode: BRUSH_MODE, colorCss: string): MipmapSet | null {
    const img = this.rawImages[mode]
    if (!img || !img.complete || img.naturalWidth === 0) return null

    const rgba = parseColorToRGBA(colorCss)
    const key = `${mode}:${rgba.r},${rgba.g},${rgba.b},${Math.round(rgba.a * 255)}`
    const existing = this.cache.get(key)
    if (existing) {
      this.cache.delete(key)
      this.cache.set(key, existing)
      return existing
    }

    const fillStyle = rgbaToCss(rgba)
    const buildLevel = (dim: number): HTMLCanvasElement => {
      const canvas = document.createElement('canvas')
      canvas.width = dim
      canvas.height = dim
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.fillStyle = fillStyle
        ctx.fillRect(0, 0, dim, dim)
        ctx.globalCompositeOperation = 'destination-in'
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, dim, dim)

        if (mode === BRUSH_MODE.Chalk) {
          const imgData = ctx.getImageData(0, 0, dim, dim)
          const d = imgData.data
          for (let i = 3; i < d.length; i += 4) {
            const a = d[i]
            d[i] = a < 45 ? 0 : Math.min(255, Math.round((a - 45) * 1.25))
          }
          ctx.putImageData(imgData, 0, 0)
        }
      }
      return canvas
    }

    const set: MipmapSet = {
      c32: buildLevel(32),
      c64: buildLevel(64),
      c128: buildLevel(128)
    }

    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
    this.cache.set(key, set)
    return set
  }

  private downsampleCanvas (src: HTMLCanvasElement, dim: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas')
    canvas.width = dim
    canvas.height = dim
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(src, 0, 0, dim, dim)
    }
    return canvas
  }

  private buildChineseWetCanvas (r: number, g: number, b: number, aScale: number): HTMLCanvasElement {
    const dim = 256
    const canvas = document.createElement('canvas')
    canvas.width = dim
    canvas.height = dim
    const ctx = canvas.getContext('2d')
    if (!ctx) return canvas

    const imgData = ctx.createImageData(dim, dim)
    const d = imgData.data
    const half = (dim - 1) * 0.5
    const invR = 1 / 108

    for (let py = 0; py < dim; py++) {
      const ny = (py - half) * invR
      for (let px = 0; px < dim; px++) {
        const nx = (px - half) * invR
        // Organic almond brush tuft: plush belly on trailing side, subtle taper toward tip
        const taper = 1 - 0.14 * Math.max(0, nx)
        const dist = Math.hypot(nx, ny / (0.78 * taper))
        if (dist > 1.08) continue

        const theta = Math.atan2(ny, nx)
        // Smooth low-amplitude organic perimeter modulation (no spiky blobs)
        const micro =
          0.028 * Math.sin(theta * 7 + 0.4) +
          0.020 * Math.cos(theta * 13 - 1.1) +
          0.014 * Math.sin(theta * 23 + 2.2)
        const effD = dist + micro

        let alpha = 0
        if (effD <= 0.72) {
          alpha = 1
        } else if (effD < 0.98) {
          const t = (effD - 0.72) / 0.26
          const smooth = 1 - t * t * (3 - 2 * t)
          const fringeGrain = t > 0.35 ? 0.92 + 0.08 * hash2d(px, py, 11) : 1
          alpha = smooth * fringeGrain
        }

        if (alpha > 0.002) {
          const idx = (py * dim + px) * 4
          d[idx] = r
          d[idx + 1] = g
          d[idx + 2] = b
          d[idx + 3] = Math.min(255, Math.round(alpha * aScale * 255))
        }
      }
    }

    ctx.putImageData(imgData, 0, 0)
    return canvas
  }

  private buildChineseDryCanvas (r: number, g: number, b: number, aScale: number): HTMLCanvasElement {
    const dim = 256
    const canvas = document.createElement('canvas')
    canvas.width = dim
    canvas.height = dim
    const ctx = canvas.getContext('2d')
    if (!ctx) return canvas

    const imgData = ctx.createImageData(dim, dim)
    const d = imgData.data
    const half = (dim - 1) * 0.5
    const invR = 1 / 108

    for (let py = 0; py < dim; py++) {
      const ny = (py - half) * invR
      const absNy = Math.abs(ny)
      if (absNy >= 0.92) continue

      // Longitudinal fine bristle filament density across brush width
      const yEnv = 1 - Math.pow(Math.min(1, absNy / 0.90), 2.3)
      const s1 = 0.5 + 0.5 * Math.sin(ny * 28.0 + 0.7)
      const s2 = 0.5 + 0.5 * Math.sin(ny * 53.0 - 1.4)
      const s3 = 0.5 + 0.5 * Math.cos(ny * 13.0 + 2.1)
      const filament = Math.pow(s1 * 0.55 + s2 * 0.30 + s3 * 0.15, 1.85)
      if (filament < 0.24) continue
      const strandMask = Vec2Math.clamp((filament - 0.24) / 0.54, 0, 1)

      for (let px = 0; px < dim; px++) {
        const nx = (px - half) * invR
        const absNx = Math.abs(nx)
        if (absNx >= 0.96) continue

        const xEnv = 1 - Math.pow(Math.min(1, absNx / 0.95), 2.2)
        const breakMod = 0.80 + 0.20 * Math.sin(nx * 9.0 + ny * 31.0)
        const alpha = Vec2Math.clamp(xEnv * yEnv * strandMask * breakMod, 0, 1)

        if (alpha > 0.004) {
          const idx = (py * dim + px) * 4
          d[idx] = r
          d[idx + 1] = g
          d[idx + 2] = b
          d[idx + 3] = Math.min(255, Math.round(alpha * aScale * 255))
        }
      }
    }

    ctx.putImageData(imgData, 0, 0)
    return canvas
  }

  /**
   * Seamless 192x192 multi-octave paper tooth height field shared by all Crayon tiles.
   * Anchoring the CanvasPattern in world coordinates keeps wax locked to fixed paper peaks
   * so overlapping strokes never smear away the grain (Apple Pencil Crayon feel).
   */
  private getCrayonHeightField (): Float32Array {
    if (this.crayonHeightField) return this.crayonHeightField
    const dim = 192
    const field = new Float32Array(dim * dim)
    for (let py = 0; py < dim; py++) {
      for (let px = 0; px < dim; px++) {
        const u = px / dim
        const v = py / dim
        const coarse = periodicNoise2d(u * 24, v * 24, 24, 31)
        const medium = periodicNoise2d(u * 48, v * 48, 48, 67)
        const fine = periodicNoise2d(u * 96, v * 96, 96, 113)
        // Slight directional cold-press tooth weave
        const weave = 0.5 + 0.5 * Math.sin((u * 32 + v * 16) * TWO_PI) * Math.cos((u * 16 - v * 32) * TWO_PI)
        field[py * dim + px] = coarse * 0.44 + medium * 0.34 + fine * 0.16 + weave * 0.06
      }
    }
    this.crayonHeightField = field
    return field
  }

  private buildCrayonTile (r: number, g: number, b: number, aScale: number, threshold: number, softness: number): HTMLCanvasElement {
    const dim = 192
    const canvas = document.createElement('canvas')
    canvas.width = dim
    canvas.height = dim
    const ctx = canvas.getContext('2d')
    if (!ctx) return canvas

    const field = this.getCrayonHeightField()
    const imgData = ctx.createImageData(dim, dim)
    const d = imgData.data

    for (let i = 0; i < field.length; i++) {
      const h = field[i]
      if (h <= threshold) continue
      const t = Vec2Math.clamp((h - threshold) / softness, 0, 1)
      // Crisp waxy ramp so tooth peaks look chunky and tactile, not blurry
      const alpha = Math.pow(t, 0.72) * aScale
      const idx = i * 4
      d[idx] = r
      d[idx + 1] = g
      d[idx + 2] = b
      d[idx + 3] = Math.min(255, Math.round(alpha * 255))
    }

    ctx.putImageData(imgData, 0, 0)
    return canvas
  }

  getCrayonPatterns (
    ctx: CanvasRenderingContext2D,
    colorCss: string
  ): { light: CanvasPattern | null; mid: CanvasPattern | null; heavy: CanvasPattern | null } | null {
    if (typeof document === 'undefined') return null
    const rgba = parseColorToRGBA(colorCss)
    const key = `${rgba.r},${rgba.g},${rgba.b},${Math.round(rgba.a * 255)}`

    let ctxMap = this.crayonPatternCache.get(ctx)
    if (!ctxMap) {
      ctxMap = new Map()
      this.crayonPatternCache.set(ctx, ctxMap)
    }
    const cachedPat = ctxMap.get(key)
    if (cachedPat) return cachedPat

    let tiles = this.crayonTileCache.get(key)
    if (!tiles) {
      tiles = {
        light: this.buildCrayonTile(rgba.r, rgba.g, rgba.b, rgba.a * 0.88, 0.56, 0.24),
        mid: this.buildCrayonTile(rgba.r, rgba.g, rgba.b, rgba.a * 0.96, 0.38, 0.24),
        heavy: this.buildCrayonTile(rgba.r, rgba.g, rgba.b, rgba.a, 0.20, 0.22)
      }
      if (this.crayonTileCache.size >= 24) {
        const oldest = this.crayonTileCache.keys().next().value
        if (oldest !== undefined) this.crayonTileCache.delete(oldest)
      }
      this.crayonTileCache.set(key, tiles)
    }

    const patSet = {
      light: ctx.createPattern(tiles.light, 'repeat'),
      mid: ctx.createPattern(tiles.mid, 'repeat'),
      heavy: ctx.createPattern(tiles.heavy, 'repeat')
    }
    ctxMap.set(key, patSet)
    return patSet
  }

  /**
   * Procedural Apple-Pencil-inspired watercolor puddle stamp (水彩笔):
   * - Soft organic circular wash with translucent center and subtle wet-edge pigment ring (水晕积墨边)
   * - Gentle pigment granulation so strokes feel watery and hand-painted rather than airbrushed.
   */
  private buildWatercolorWashCanvas (r: number, g: number, b: number, aScale: number): HTMLCanvasElement {
    const dim = 256
    const canvas = document.createElement('canvas')
    canvas.width = dim
    canvas.height = dim
    const ctx = canvas.getContext('2d')
    if (!ctx) return canvas

    const imgData = ctx.createImageData(dim, dim)
    const d = imgData.data
    const half = (dim - 1) * 0.5
    const invR = 1 / 108

    for (let py = 0; py < dim; py++) {
      const ny = (py - half) * invR
      for (let px = 0; px < dim; px++) {
        const nx = (px - half) * invR
        const dist = Math.hypot(nx, ny)
        if (dist > 1.08) continue

        const theta = Math.atan2(ny, nx)
        // Gentle organic water-droplet boundary wobble
        const wobble =
          0.042 * Math.sin(theta * 5 + 0.6) +
          0.028 * Math.cos(theta * 9 - 1.3) +
          0.016 * Math.sin(theta * 15 + 2.0)
        const effD = dist + wobble
        if (effD >= 1.0) continue

        // Translucent watery center (~0.56) rising to a wet-edge pigment ring (~0.94 at effD=0.80), then feathered bloom
        let profile: number
        if (effD < 0.78) {
          const t = effD / 0.78
          profile = 0.56 + 0.36 * Math.pow(t, 2.2)
        } else {
          const t = (effD - 0.78) / 0.22
          const smooth = 1 - t * t * (3 - 2 * t)
          profile = 0.92 * smooth
        }

        // Low-frequency watery pigment granulation (subtle blotchy texture)
        const gran =
          0.86 +
          0.08 * Math.sin(nx * 11.0 + ny * 7.0) +
          0.06 * Math.cos(nx * 17.0 - ny * 13.0)
        const alpha = Vec2Math.clamp(profile * gran, 0, 1)

        if (alpha > 0.004) {
          const idx = (py * dim + px) * 4
          d[idx] = r
          d[idx + 1] = g
          d[idx + 2] = b
          d[idx + 3] = Math.min(255, Math.round(alpha * aScale * 255))
        }
      }
    }

    ctx.putImageData(imgData, 0, 0)
    return canvas
  }

  getProceduralMipmaps (kind: ProceduralStampKind, colorCss: string): MipmapSet | null {
    if (typeof document === 'undefined') return null

    const rgba = parseColorToRGBA(colorCss)
    const key = `${kind}:${rgba.r},${rgba.g},${rgba.b},${Math.round(rgba.a * 255)}`
    const existing = this.cache.get(key)
    if (existing) {
      this.cache.delete(key)
      this.cache.set(key, existing)
      return existing
    }

    let c256: HTMLCanvasElement
    const tipImg = this.rawTipImages[kind]
    if (tipImg && tipImg.complete && tipImg.naturalWidth > 0) {
      c256 = document.createElement('canvas')
      c256.width = 256
      c256.height = 256
      const tctx = c256.getContext('2d')
      if (tctx) {
        tctx.fillStyle = rgbaToCss(rgba)
        tctx.fillRect(0, 0, 256, 256)
        tctx.globalCompositeOperation = 'destination-in'
        tctx.imageSmoothingEnabled = true
        tctx.imageSmoothingQuality = 'high'
        tctx.drawImage(tipImg, 0, 0, 256, 256)
      }
    } else if (kind === 'chinese-wet') {
      c256 = this.buildChineseWetCanvas(rgba.r, rgba.g, rgba.b, rgba.a)
    } else if (kind === 'chinese-dry') {
      c256 = this.buildChineseDryCanvas(rgba.r, rgba.g, rgba.b, rgba.a)
    } else {
      c256 = this.buildWatercolorWashCanvas(rgba.r, rgba.g, rgba.b, rgba.a)
    }
    const c128 = this.downsampleCanvas(c256, 128)
    const c64 = this.downsampleCanvas(c128, 64)
    const c32 = this.downsampleCanvas(c64, 32)

    const set: MipmapSet = { c32, c64, c128, c256 }

    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
    this.cache.set(key, set)
    return set
  }
}

export const brushTextureCache = new TextureCache()

/**
 * Reusable streaming stroke renderer supporting 8 physically distinct brushes:
 * 1. Circle       — Smooth round gel pen (签字笔)
 * 2. FlexNib      — Pointed flex dip nib (Copperplate / Spencerian / English Roundhand)
 * 3. Calligraphy  — Broad-edge -42° chisel nib (Gothic / Italic)
 * 4. ChineseBrush — Chinese ink brush (毛笔: tapered tip, plush belly, fast-sweep dry flying-white 飞白)
 * 5. Pencil       — Graphite pencil with paper grain & Wacom side-tilt shading
 * 6. Chalk        — Powdery dry-grain blackboard chalk with dust speckles
 * 7. Square       — Crisp flat-chisel architectural marker
 * 8. Highlighter  — Wide translucent chisel highlighter (uniform non-darkening layer)
 */
export class BrushRenderer {
  private readonly bezier = new BezierLine()
  private config: StrokeConfig
  private radius = 2
  private spacing = 0.2
  private isDrawing = false
  private lastPressure = 1
  private smoothBrushPressure = 1
  private inkLoad = 1
  private lastInputX = 0
  private lastInputY = 0
  private smoothedSpeed = 0
  private exitSpeed = 0
  private hasMoved = false
  private lastDirX = 1
  private lastDirY = 0
  private lastTurnRate = 0
  private lastStepX = 0
  private lastStepY = 0
  private lastChineseRadius = 2
  private lastDryness = 0
  private lastStepOpacity = 1
  private lastStepTiltX = 0
  private lastStepTiltY = 0
  private paperTexture: PAPER_TEXTURE = PAPER_TEXTURE.Notebook
  private paperToothFactor = 0.35
  private outlineSamples: OutlineSample[] = []
  private outlineLiveManaged = false

  constructor (config: StrokeConfig) {
    this.config = { ...config }
    this.updateDerived()
  }

  setPaperSettings (texture: PAPER_TEXTURE, frictionPercent: number): void {
    this.paperTexture = texture
    this.paperToothFactor = Vec2Math.clamp(frictionPercent, 0, 100) / 100
  }

  private updateDerived (): void {
    this.radius = Math.max(0.25, this.config.size / 2)
    this.spacing = computeBrushSpacing(this.config.size, this.config.brushMode)
  }

  setConfig (config: StrokeConfig): void {
    this.config = { ...config }
    this.updateDerived()
  }

  /**
   * Returns effective composite opacity when using the active overlay layer.
   */
  getLayerCompositeOpacity (): number {
    if (this.config.penMode === PEN_MODE.Pen && this.config.brushMode === BRUSH_MODE.Highlighter) {
      return Math.min(this.config.opacity, HIGHLIGHTER_MAX_ALPHA)
    }
    if (this.config.penMode === PEN_MODE.Pen && this.config.brushMode === BRUSH_MODE.Watercolor) {
      return Math.min(this.config.opacity, WATERCOLOR_MAX_ALPHA)
    }
    return this.config.opacity
  }

  usesLayerOpacity (): boolean {
    if (this.config.penMode !== PEN_MODE.Pen) return false
    if (this.config.brushMode === BRUSH_MODE.Highlighter || this.config.brushMode === BRUSH_MODE.Watercolor) {
      return true
    }
    return this.config.opacity < 0.999 && !this.config.hasOpacityPressure
  }

  usesVectorOutline (): boolean {
    return isVectorOutlineBrush(this.config)
  }

  renderLiveVectorStroke (ctx: CanvasRenderingContext2D): void {
    if (!this.isDrawing || this.outlineSamples.length === 0) return
    const outline = buildOutlineFromSamples(this.outlineSamples, this.config, false)
    const alpha = this.usesLayerOpacity() ? 1 : this.config.opacity
    fillStrokeOutline(ctx, outline, this.getStrokeColorCss(), alpha)
  }

  private pickChineseMipmap (set: MipmapSet, radius: number): HTMLCanvasElement {
    if (radius <= 5) return set.c32
    if (radius <= 12) return set.c64
    if (radius <= 28 || !set.c256) return set.c128
    return set.c256
  }

  private drawChineseStamp (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    brushR: number,
    dotOpacity: number,
    pressure: number,
    dryness: number,
    speedNorm: number,
    angleRad: number,
    tiltMag: number,
    tiltRad: number,
    toothAlphaMul: number,
    paperH: number,
    fillStyle: string,
    wetMipmaps: MipmapSet | null,
    dryMipmaps: MipmapSet | null,
    alignBlend: number
  ): void {
    if (brushR <= 0.08) return

    // Real calligraphic wolf-hair brush tip stamp (512px PNG tinted to current ink):
    // In tip texture, +X is the structured calligraphic press shoulder and -X is the razor tip.
    // On press/turns: hold ~-42° calligraphic entry angle for crisp shoulder & bevel;
    // On exit flick (alignBlend -> 1): smoothly rotate so the sharp -X tip points forward along angleRad!
    const tiltNudge = tiltMag > 0.12 ? Math.sin(tiltRad - CHINESE_BASE_ANGLE) * tiltMag * 0.35 : 0
    const pressAngle = CHINESE_BASE_ANGLE + tiltNudge
    const tipForwardAngle = angleRad + Math.PI
    let angleDiff = tipForwardAngle - pressAngle
    while (angleDiff > Math.PI) angleDiff -= TWO_PI
    while (angleDiff < -Math.PI) angleDiff += TWO_PI
    const nibAngle = pressAngle + angleDiff * Vec2Math.clamp(alignBlend, 0, 1)

    // Tip texture footprint spans ~0.45 of canvas half-width; scale so drawn width matches brushR
    const drawR = brushR * (1.48 + alignBlend * 0.08)

    // Subtle Xuan paper ink halo on slow heavy pauses (顿笔微晕)
    if (
      alignBlend < 0.1 &&
      this.paperTexture === PAPER_TEXTURE.Xuan &&
      speedNorm < 0.22 &&
      pressure > 0.38 &&
      dryness < 0.18 &&
      wetMipmaps
    ) {
      const bleedAlpha = Vec2Math.clamp(dotOpacity * 0.025 * (1 - speedNorm * 4.5) * pressure, 0, 0.036)
      if (bleedAlpha > 0.004) {
        const bleedR = drawR * 1.18
        ctx.save()
        ctx.translate(x, y)
        ctx.rotate(nibAngle)
        ctx.globalAlpha = bleedAlpha
        ctx.drawImage(this.pickChineseMipmap(wetMipmaps, bleedR), -bleedR, -bleedR, bleedR * 2, bleedR * 2)
        ctx.restore()
      }
    }

    const baseAlpha = Vec2Math.clamp(dotOpacity * (0.92 + pressure * 0.08), 0.06, 1)
    const wetAlpha = baseAlpha * (1 - dryness * 0.82) * (0.9 + toothAlphaMul * 0.1)
    const dryAlpha = dryness > 0.06
      ? Vec2Math.clamp(dotOpacity * Math.pow(dryness, 0.78) * (0.62 + paperH * 0.55), 0, 0.96)
      : 0

    // 1. High-resolution solid-core calligraphic bristle tip stamp
    if (wetAlpha > 0.02) {
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(nibAngle)
      ctx.globalAlpha = wetAlpha
      if (wetMipmaps) {
        const bmp = this.pickChineseMipmap(wetMipmaps, drawR)
        const xScale = 1.06 + alignBlend * 0.16
        const yScale = (0.84 + pressure * 0.22) * (1 - alignBlend * 0.24)
        ctx.scale(xScale, Math.max(0.55, yScale))
        ctx.drawImage(bmp, -drawR, -drawR, drawR * 2, drawR * 2)
      } else {
        ctx.fillStyle = fillStyle
        ctx.beginPath()
        ctx.ellipse(0, 0, brushR * 1.25, brushR * 0.62, 0, 0, TWO_PI)
        ctx.fill()
      }
      ctx.restore()
    }

    // 2. High-resolution split-bristle dry stamp aligned along sweep direction (飞白)
    if (dryAlpha > 0.02) {
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(tipForwardAngle)
      ctx.globalAlpha = dryAlpha
      if (dryMipmaps) {
        const bmp = this.pickChineseMipmap(dryMipmaps, drawR)
        ctx.scale(1.18, 0.92)
        ctx.drawImage(bmp, -drawR, -drawR, drawR * 2, drawR * 2)
      } else {
        ctx.fillStyle = fillStyle
        ctx.beginPath()
        ctx.ellipse(0, 0, brushR * 1.15, brushR * 0.48, 0, 0, TWO_PI)
        ctx.fill()
      }
      ctx.restore()
    }
  }

  private drawDot (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    size: number,
    dotOpacity: number,
    pressure: number,
    angleDeg: number,
    speed: number,
    tiltX: number,
    tiltY: number,
    fillStyle: string,
    mipmaps: MipmapSet | null,
    chineseWetMipmaps: MipmapSet | null = null,
    chineseDryMipmaps: MipmapSet | null = null
  ): void {
    if (size <= 0) return

    const tiltMag = Math.min(1, Math.hypot(tiltX, tiltY) / 60)
    const tiltRad = tiltMag > 0.08 ? Math.atan2(tiltY, tiltX) : 0
    const angleRad = (angleDeg * Math.PI) / 180

    // Ink-to-paper tooth modulation: light pressure bites primarily onto paper peaks
    const toothIntensity = PAPER_PROFILES[this.paperTexture].toothStrength * this.paperToothFactor
    const paperH = toothIntensity > 0.03 ? samplePaperHeight(this.paperTexture, x, y) : 1
    // Modulate opacity subtly on valleys when pressure is light; heavy press fills paper pores
    const toothAlphaMul = toothIntensity > 0.03
      ? Vec2Math.clamp(1 - toothIntensity * (1 - paperH) * (1 - pressure * 0.72), 0.32, 1)
      : 1

    // --- Eraser ---
    if (this.config.penMode === PEN_MODE.Eraser) {
      ctx.save()
      ctx.globalCompositeOperation = 'destination-out'
      const radgrad = ctx.createRadialGradient(size, size, 0, size, size, size)
      const oFac = Vec2Math.clamp(dotOpacity, 0, 1)
      const sharpness = Math.max(0, Math.min((size - 1) / Math.max(1, size), oFac * oFac))
      const localOpacity = 2 * oFac - oFac * oFac
      radgrad.addColorStop(sharpness, `rgba(255, 255, 255, ${localOpacity})`)
      radgrad.addColorStop(1, 'rgba(255, 255, 255, 0)')
      ctx.fillStyle = radgrad
      ctx.translate(x - size, y - size)
      ctx.fillRect(0, 0, size * 2, size * 2)
      ctx.restore()
      return
    }

    // --- 1. Circle: Smooth round pen (opacity-pressure stamp fallback) ---
    if (this.config.brushMode === BRUSH_MODE.Circle) {
      ctx.globalAlpha = Vec2Math.clamp(dotOpacity, 0, 1)
      ctx.fillStyle = fillStyle
      ctx.beginPath()
      ctx.arc(x, y, size, 0, TWO_PI)
      ctx.fill()
      return
    }

    // --- 2. FlexNib: Pointed flex dip nib (opacity-pressure stamp fallback) ---
    if (this.config.brushMode === BRUSH_MODE.FlexNib) {
      // Hairline floor (~0.3px) + nonlinear spring-flex expansion on firm downward press
      // Downstroke (sin(angle) > 0, i.e. moving down) opens tines fully; upstroke stays crisp hairline
      const downFactor = Math.sin(angleRad) // -1 (up) .. +1 (down)
      const dirAssist = downFactor > 0 ? 1 + downFactor * 0.35 : 0.65 + (downFactor + 1) * 0.35
      const flexExp = Math.pow(Vec2Math.clamp(pressure, 0, 1), 1.65)
      const maxFlexR = Math.max(0.6, this.radius * 1.9)
      const hairlineR = Math.min(0.45, Math.max(0.25, this.radius * 0.14))
      const flexR = this.config.hasSizePressure
        ? hairlineR + (maxFlexR - hairlineR) * flexExp * dirAssist
        : maxFlexR * 0.7 * dirAssist

      ctx.globalAlpha = Vec2Math.clamp(dotOpacity, 0, 1)
      ctx.fillStyle = fillStyle
      ctx.beginPath()
      ctx.arc(x, y, Math.max(0.25, flexR), 0, TWO_PI)
      ctx.fill()
      return
    }

    // --- 2b. BrushPen: 秀丽笔 (elastomer brush pen, stamp fallback when opacity-pressure is enabled) ---
    if (this.config.brushMode === BRUSH_MODE.BrushPen) {
      const flexExp = Math.pow(Vec2Math.clamp(pressure, 0, 1), 1.25)
      const maxBrushR = Math.max(1.2, this.radius * 2.25)
      const tipR = Math.min(0.5, Math.max(0.25, this.radius * 0.16))
      const brushR = this.config.hasSizePressure
        ? tipR + (maxBrushR - tipR) * flexExp
        : maxBrushR * 0.72

      ctx.globalAlpha = Vec2Math.clamp(dotOpacity, 0, 1)
      ctx.fillStyle = fillStyle
      ctx.beginPath()
      ctx.arc(x, y, Math.max(0.25, brushR), 0, TWO_PI)
      ctx.fill()
      return
    }

    // --- 2c. Crayon: 蜡笔 (Apple-Pencil-inspired world-space paper-tooth wax crayon with tilt shading) ---
    if (this.config.brushMode === BRUSH_MODE.Crayon) {
      const pNorm = Vec2Math.clamp(pressure, 0, 1)
      const patterns = brushTextureCache.getCrayonPatterns(ctx, fillStyle)
      // Tilting the stylus onto its side broadens the wax mark & opens up airy paper tooth
      const effDensity = Vec2Math.clamp(pNorm - tiltMag * 0.22, 0, 1)
      const chosenPattern = patterns
        ? (effDensity < 0.36 ? patterns.light : effDensity < 0.72 ? patterns.mid : patterns.heavy)
        : null

      const baseR = Math.max(
        1.4,
        this.radius * (this.config.hasSizePressure ? 0.56 + 0.84 * Math.pow(pNorm, 0.82) : 1.05)
      )
      const rx = baseR * (1 + tiltMag * 0.85)
      const ry = baseR * (1 - tiltMag * 0.12)
      const axisAngle = tiltMag > 0.12 ? tiltRad : angleRad
      const cosA = Math.cos(axisAngle)
      const sinA = Math.sin(axisAngle)

      ctx.save()
      ctx.globalAlpha = Vec2Math.clamp(dotOpacity * (0.68 + 0.32 * pNorm), 0.25, 1)
      ctx.fillStyle = chosenPattern ?? fillStyle

      // Draw a softly jagged 12-vertex waxy footprint in WORLD coordinates (no translate!)
      // so the CanvasPattern stays strictly locked to the paper's fixed grain peaks!
      const verts = 12
      ctx.beginPath()
      for (let i = 0; i < verts; i++) {
        const theta = (i / verts) * TWO_PI
        const rough = 0.86 + 0.24 * hash2d(Math.round(x * 0.5) + i, Math.round(y * 0.5), 41 + i)
        const lx = Math.cos(theta) * rx * rough
        const ly = Math.sin(theta) * ry * rough
        const wx = x + lx * cosA - ly * sinA
        const wy = y + lx * sinA + ly * cosA
        if (i === 0) ctx.moveTo(wx, wy)
        else ctx.lineTo(wx, wy)
      }
      ctx.closePath()
      ctx.fill()

      // Subtle crumbly wax flecks along outer rim
      const crumbCount = Math.min(4, Math.max(1, Math.round(baseR * 0.35)))
      ctx.fillStyle = fillStyle
      for (let i = 0; i < crumbCount; i++) {
        const ang = hash2d(x, y, 130 + i * 3) * TWO_PI
        const dist = (0.78 + hash2d(x, y, 131 + i * 3) * 0.42) * rx
        const cs = 0.7 + hash2d(x, y, 132 + i * 3) * Math.min(1.6, baseR * 0.22)
        ctx.globalAlpha = Vec2Math.clamp(dotOpacity * (0.28 + pNorm * 0.42), 0.14, 0.75)
        ctx.fillRect(x + Math.cos(ang) * dist, y + Math.sin(ang) * dist, cs, cs)
      }
      ctx.restore()
      return
    }

    // --- 2d. Watercolor: 水彩笔 (Apple-Pencil-style translucent wet-edge wash; single-stroke uniform layer) ---
    if (this.config.brushMode === BRUSH_MODE.Watercolor) {
      const pNorm = Vec2Math.clamp(pressure, 0, 1)
      const washR = Math.max(
        1.5,
        this.radius * (this.config.hasSizePressure ? 0.52 + 1.08 * Math.pow(pNorm, 0.85) : 1.18) * (1 + tiltMag * 0.25)
      )
      // Slow pause lets pigment pool softly; organic rotation avoids repetitive bead marks
      const speedNorm = Vec2Math.clamp(speed / 28, 0, 1)
      const poolMul = 1.08 - speedNorm * 0.18
      const stampAlpha = Vec2Math.clamp((0.26 + 0.44 * pNorm) * poolMul, 0.14, 0.78)
      const rot = hash2d(x, y, 17) * TWO_PI
      const drawR = washR * 1.18

      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(rot)
      ctx.globalAlpha = stampAlpha
      if (chineseWetMipmaps) {
        const img = this.pickChineseMipmap(chineseWetMipmaps, drawR)
        ctx.drawImage(img, -drawR, -drawR, drawR * 2, drawR * 2)
      } else {
        ctx.fillStyle = fillStyle
        ctx.beginPath()
        ctx.arc(0, 0, washR, 0, TWO_PI)
        ctx.fill()
      }
      ctx.restore()
      return
    }

    // --- 3. Calligraphy: Broad-edge -42° chisel nib (opacity-pressure stamp fallback) ---
    if (this.config.brushMode === BRUSH_MODE.Calligraphy) {
      ctx.save()
      ctx.globalAlpha = Vec2Math.clamp(dotOpacity, 0, 1)
      ctx.fillStyle = fillStyle
      ctx.translate(x, y)
      const nibAngle = CALLIGRAPHY_BASE_ANGLE + (tiltMag > 0.15 ? Math.sin(tiltRad) * 0.25 : 0)
      ctx.rotate(nibAngle)
      const major = Math.max(0.9, size * 1.45)
      const minor = Math.max(0.35, size * 0.26)
      ctx.beginPath()
      ctx.ellipse(0, 0, major, minor, 0, 0, TWO_PI)
      ctx.fill()
      ctx.restore()
      return
    }

    // --- 4. ChineseBrush: 毛笔 (Apple-Pencil-grade inertia, velocity thinning, procedural bristles, smart 出锋 & 飞白) ---
    if (this.config.brushMode === BRUSH_MODE.ChineseBrush) {
      const pNorm = Vec2Math.clamp(pressure, 0, 1)
      const metrics = computeChineseBrushMetrics(
        this.radius,
        pNorm,
        speed,
        this.inkLoad,
        this.config.hasSizePressure,
        toothIntensity
      )

      // Smooth asymmetric radius damping eliminates step-to-step beading on rapid pressure lifts
      const rAlpha = metrics.radius > this.lastChineseRadius ? 0.52 : 0.28
      const smoothR = this.hasMoved
        ? this.lastChineseRadius + (metrics.radius - this.lastChineseRadius) * rAlpha
        : metrics.radius

      this.lastStepX = x
      this.lastStepY = y
      this.lastChineseRadius = smoothR
      this.lastDryness = metrics.dryness
      this.lastStepOpacity = dotOpacity
      this.lastStepTiltX = tiltX
      this.lastStepTiltY = tiltY

      this.drawChineseStamp(
        ctx,
        x,
        y,
        smoothR,
        dotOpacity,
        pNorm,
        metrics.dryness,
        metrics.speedNorm,
        angleRad,
        tiltMag,
        tiltRad,
        toothAlphaMul,
        paperH,
        fillStyle,
        chineseWetMipmaps,
        chineseDryMipmaps,
        0
      )
      return
    }

    // --- 5. Pencil: Graphite tooth with Wacom side-tilt shading ---
    if (this.config.brushMode === BRUSH_MODE.Pencil) {
      ctx.save()
      ctx.fillStyle = fillStyle
      // Side tilt widens pencil lead dramatically for realistic sketch shading
      const leadWidth = Math.max(0.6, size * (0.85 + tiltMag * 2.1))
      const baseAlpha = Vec2Math.clamp(dotOpacity * (0.22 + pressure * 0.62) * (1 - tiltMag * 0.25), 0.08, 0.85)

      // Faint graphite core
      ctx.globalAlpha = baseAlpha * 0.55
      ctx.beginPath()
      ctx.arc(x, y, Math.max(0.35, leadWidth * 0.65), 0, TWO_PI)
      ctx.fill()

      // Fine papery graphite grain (aligned to paper coordinates so strokes share a consistent paper tooth!)
      const grains = Math.min(14, Math.max(4, Math.round(leadWidth * 2.4)))
      for (let i = 0; i < grains; i++) {
        const ang = hash2d(x, y, 80 + i * 3) * TWO_PI
        const dist = Math.sqrt(hash2d(x, y, 81 + i * 3)) * leadWidth
        const gx = x + Math.cos(ang) * dist
        const gy = y + Math.sin(ang) * dist
        // Paper tooth modulation based on world pixel grid
        const tooth = hash2d(Math.floor(gx * 0.7), Math.floor(gy * 0.7), 99)
        if (tooth < 0.28) continue
        const gSize = 0.45 + tooth * 0.75
        ctx.globalAlpha = Vec2Math.clamp(baseAlpha * tooth * 1.15, 0.06, 0.85)
        ctx.fillRect(gx, gy, gSize, gSize)
      }
      ctx.restore()
      return
    }

    // --- 6. Square: Crisp flat-chisel architectural marker ---
    if (this.config.brushMode === BRUSH_MODE.Square) {
      ctx.save()
      ctx.globalAlpha = Vec2Math.clamp(dotOpacity, 0, 1)
      ctx.fillStyle = fillStyle
      ctx.translate(x, y)
      ctx.rotate(SQUARE_BASE_ANGLE)
      const halfW = Math.max(0.8, size * 1.35)
      const halfH = Math.max(0.55, size * 0.55)
      ctx.fillRect(-halfW, -halfH, halfW * 2, halfH * 2)
      ctx.restore()
      return
    }

    // --- 7. Highlighter: Wide flat translucent chisel marker ---
    if (this.config.brushMode === BRUSH_MODE.Highlighter) {
      ctx.save()
      // Always drawn solid onto the active layer, then composited once at <= 38% opacity
      ctx.globalAlpha = 1
      ctx.fillStyle = fillStyle
      ctx.translate(x, y)
      ctx.rotate(HIGHLIGHTER_ANGLE)
      const halfW = Math.max(1.2, this.radius * 0.55)
      const halfH = Math.max(3.5, this.radius * 2.4)
      ctx.fillRect(-halfW, -halfH, halfW * 2, halfH * 2)
      ctx.restore()
      return
    }

    // --- 8. Chalk: Powdery dry-grain blackboard chalk with dust scatter ---
    ctx.save()
    const chalkRadius = Math.max(1.2, size * 1.35 * (1 + tiltMag * 0.55))
    const grainAlpha = Vec2Math.clamp(dotOpacity * (0.28 + 0.52 * pressure), 0.12, 0.85)
    ctx.globalAlpha = grainAlpha

    if (mipmaps) {
      let targetMipmap = mipmaps.c128
      if (chalkRadius <= 32 && chalkRadius > 14) targetMipmap = mipmaps.c64
      else if (chalkRadius <= 14) targetMipmap = mipmaps.c32

      const jx = (hash2d(x, y, 1) - 0.5) * chalkRadius * 0.35
      const jy = (hash2d(x, y, 2) - 0.5) * chalkRadius * 0.35
      const rot = hash2d(x, y, 3) * TWO_PI

      ctx.translate(x + jx, y + jy)
      ctx.rotate(rot)
      ctx.scale(chalkRadius, chalkRadius * (0.82 + hash2d(x, y, 4) * 0.35))
      ctx.drawImage(targetMipmap, -1, -1, 2, 2)
    } else {
      ctx.fillStyle = fillStyle
      ctx.beginPath()
      ctx.arc(x, y, chalkRadius, 0, TWO_PI)
      ctx.fill()
    }
    ctx.restore()

    ctx.save()
    ctx.fillStyle = fillStyle
    const speckleCount = Math.min(10, Math.max(3, Math.round(chalkRadius * 1.1)))
    for (let i = 0; i < speckleCount; i++) {
      const ang = hash2d(x, y, 10 + i * 3) * TWO_PI
      const dist = Math.sqrt(hash2d(x, y, 11 + i * 3)) * chalkRadius * 1.15
      const dotR = 0.35 + hash2d(x, y, 12 + i * 3) * Math.min(1.1, chalkRadius * 0.22)
      ctx.globalAlpha = Vec2Math.clamp(dotOpacity * (0.18 + hash2d(x, y, 13 + i * 3) * 0.45), 0.08, 0.75)
      ctx.fillRect(x + Math.cos(ang) * dist, y + Math.sin(ang) * dist, dotR, dotR)
    }
    ctx.restore()
  }

  private getEffectiveOpacity (pressure: number): number {
    if (this.usesLayerOpacity()) return 1
    const base = this.config.opacity
    return this.config.hasOpacityPressure ? base * pressure * pressure : base
  }

  private getEffectiveRadius (pressure: number): number {
    if (this.config.brushMode === BRUSH_MODE.Highlighter) {
      return Math.max(1, this.radius)
    }
    return Math.max(0.25, this.radius * (this.config.hasSizePressure ? pressure : 1))
  }

  private getStrokeColorCss (): string {
    return rgbaToCss(parseColorToRGBA(this.config.color))
  }

  private getMinStepPx (): number {
    if (this.config.brushMode === BRUSH_MODE.Chalk) return 1.0
    if (this.config.brushMode === BRUSH_MODE.Pencil) return 0.75
    if (this.config.brushMode === BRUSH_MODE.Watercolor) return 0.9
    if (this.config.brushMode === BRUSH_MODE.Crayon) return 0.85
    return 0.25
  }

  private resolveProceduralStamps (fillStyle: string): [MipmapSet | null, MipmapSet | null] {
    if (this.config.penMode !== PEN_MODE.Pen) return [null, null]
    if (this.config.brushMode === BRUSH_MODE.ChineseBrush) {
      return [
        brushTextureCache.getProceduralMipmaps('chinese-wet', fillStyle),
        brushTextureCache.getProceduralMipmaps('chinese-dry', fillStyle)
      ]
    }
    if (this.config.brushMode === BRUSH_MODE.Watercolor) {
      return [brushTextureCache.getProceduralMipmaps('watercolor-wash', fillStyle), null]
    }
    return [null, null]
  }

  startLine (ctx: CanvasRenderingContext2D, point: PressurePoint, liveManaged = false): void {
    if (this.usesVectorOutline()) {
      this.bezier.reset()
      this.isDrawing = true
      this.outlineLiveManaged = liveManaged
      this.outlineSamples = [{
        x: point.x,
        y: point.y,
        pressure: point.pressure,
        tiltX: point.tiltX ?? 0,
        tiltY: point.tiltY ?? 0
      }]
      if (liveManaged) {
        this.renderLiveVectorStroke(ctx)
      }
      return
    }

    const curve = this.config.pressureCurve ?? PRESSURE_CURVE.Linear
    const p = this.config.penMode === PEN_MODE.Eraser
      ? 1
      : applyPressureCurve(point.pressure, curve)
    const tiltX = point.tiltX ?? 0
    const tiltY = point.tiltY ?? 0

    const localOpacity = this.getEffectiveOpacity(p)
    const localSize = this.getEffectiveRadius(p)
    const fillStyle = this.getStrokeColorCss()
    const mipmaps = this.config.brushMode === BRUSH_MODE.Chalk
      ? brushTextureCache.getMipmaps(BRUSH_MODE.Chalk, fillStyle)
      : null
    const [chineseWet, chineseDry] = this.resolveProceduralStamps(fillStyle)

    this.bezier.reset()
    this.isDrawing = true
    this.lastPressure = p
    this.smoothBrushPressure = p
    this.inkLoad = 1
    this.lastInputX = point.x
    this.lastInputY = point.y
    this.smoothedSpeed = 0
    this.exitSpeed = 0
    this.hasMoved = false
    this.lastDirX = 1
    this.lastDirY = 0
    this.lastTurnRate = 0
    this.lastStepX = point.x
    this.lastStepY = point.y
    this.lastChineseRadius = Math.max(0.25, localSize)
    this.lastDryness = 0
    this.lastStepOpacity = localOpacity
    this.lastStepTiltX = tiltX
    this.lastStepTiltY = tiltY

    ctx.save()
    this.drawDot(
      ctx,
      point.x,
      point.y,
      localSize,
      localOpacity,
      p,
      90,
      0,
      tiltX,
      tiltY,
      fillStyle,
      mipmaps,
      chineseWet,
      chineseDry
    )
    ctx.restore()

    const stepPx = Math.max(this.getMinStepPx(), localSize * this.spacing)
    this.bezier.add(point.x, point.y, stepPx, undefined, p, tiltX, tiltY)
  }

  goLine (ctx: CanvasRenderingContext2D, point: PressurePoint): void {
    if (!this.isDrawing) return

    if (this.usesVectorOutline()) {
      this.outlineSamples.push({
        x: point.x,
        y: point.y,
        pressure: point.pressure,
        tiltX: point.tiltX ?? 0,
        tiltY: point.tiltY ?? 0
      })
      return
    }

    const curve = this.config.pressureCurve ?? PRESSURE_CURVE.Linear
    const p = this.config.penMode === PEN_MODE.Eraser
      ? 1
      : applyPressureCurve(point.pressure, curve)
    const tiltX = point.tiltX ?? 0
    const tiltY = point.tiltY ?? 0

    // Deterministic step-distance speed estimator (works identically during live draw & replay!)
    const segDist = Math.hypot(point.x - this.lastInputX, point.y - this.lastInputY)
    this.smoothedSpeed = this.smoothedSpeed * 0.65 + segDist * 0.35
    this.exitSpeed = this.exitSpeed * 0.45 + segDist * 0.55
    if (segDist > 0.25) {
      const ux = (point.x - this.lastInputX) / segDist
      const uy = (point.y - this.lastInputY) / segDist
      if (!this.hasMoved) {
        this.lastDirX = ux
        this.lastDirY = uy
        this.hasMoved = true
      } else {
        const prevAngle = Math.atan2(this.lastDirY, this.lastDirX)
        const mx = this.lastDirX * 0.55 + ux * 0.45
        const my = this.lastDirY * 0.55 + uy * 0.45
        const ml = Math.hypot(mx, my)
        if (ml > 1e-4) {
          this.lastDirX = mx / ml
          this.lastDirY = my / ml
          let dAng = Math.atan2(this.lastDirY, this.lastDirX) - prevAngle
          while (dAng > Math.PI) dAng -= TWO_PI
          while (dAng < -Math.PI) dAng += TWO_PI
          const clampedTurn = Vec2Math.clamp(dAng / Math.max(1, segDist), -0.025, 0.025)
          this.lastTurnRate = this.lastTurnRate * 0.65 + clampedTurn * 0.35
        }
      }
    }
    this.lastInputX = point.x
    this.lastInputY = point.y

    const isChinese = this.config.penMode === PEN_MODE.Pen && this.config.brushMode === BRUSH_MODE.ChineseBrush
    const effectiveP = isChinese
      ? (this.smoothBrushPressure = stepBrushPressure(this.smoothBrushPressure, p))
      : p

    if (isChinese) {
      const drainRate = (0.00042 + this.paperToothFactor * 0.00038) * (0.7 + this.smoothedSpeed * 0.03)
      this.inkLoad = Vec2Math.clamp(this.inkLoad - segDist * drainRate, 0.22, 1)
    }

    const localSize = this.getEffectiveRadius(effectiveP)
    const localSpacing = Math.max(this.getMinStepPx(), localSize * this.spacing)
    this.lastPressure = effectiveP

    const fillStyle = this.getStrokeColorCss()
    const mipmaps = this.config.brushMode === BRUSH_MODE.Chalk
      ? brushTextureCache.getMipmaps(BRUSH_MODE.Chalk, fillStyle)
      : null
    const [chineseWet, chineseDry] = this.resolveProceduralStamps(fillStyle)
    const speedSnapshot = this.smoothedSpeed

    ctx.save()
    this.bezier.add(
      point.x,
      point.y,
      localSpacing,
      (step: BezierStepPoint) => {
        if (isChinese) {
          const rad = (step.angle * Math.PI) / 180
          const tx = Math.cos(rad)
          const ty = Math.sin(rad)
          const mx = this.lastDirX * 0.5 + tx * 0.5
          const my = this.lastDirY * 0.5 + ty * 0.5
          const ml = Math.hypot(mx, my)
          if (ml > 1e-4) {
            this.lastDirX = mx / ml
            this.lastDirY = my / ml
          }
        }
        const dotOpacity = this.getEffectiveOpacity(step.pressure)
        const dotSize = this.getEffectiveRadius(step.pressure)
        this.drawDot(
          ctx,
          step.x,
          step.y,
          dotSize,
          dotOpacity,
          step.pressure,
          step.angle,
          speedSnapshot,
          step.tiltX,
          step.tiltY,
          fillStyle,
          mipmaps,
          chineseWet,
          chineseDry
        )
      },
      effectiveP,
      tiltX,
      tiltY
    )
    ctx.restore()
  }

  endLine (ctx: CanvasRenderingContext2D, skipTailTaper = false): void {
    if (!this.isDrawing) return

    if (this.usesVectorOutline()) {
      if (!this.outlineLiveManaged) {
        this.renderLiveVectorStroke(ctx)
      }
      this.isDrawing = false
      this.outlineSamples = []
      this.outlineLiveManaged = false
      return
    }

    const localSize = this.getEffectiveRadius(this.lastPressure)
    const localSpacing = Math.max(this.getMinStepPx(), localSize * this.spacing)
    const fillStyle = this.getStrokeColorCss()
    const isChinese = this.config.penMode === PEN_MODE.Pen && this.config.brushMode === BRUSH_MODE.ChineseBrush
    const mipmaps = this.config.brushMode === BRUSH_MODE.Chalk
      ? brushTextureCache.getMipmaps(BRUSH_MODE.Chalk, fillStyle)
      : null
    const [chineseWet, chineseDry] = this.resolveProceduralStamps(fillStyle)
    const speedSnapshot = this.smoothedSpeed

    ctx.save()
    this.bezier.addFinal(localSpacing, (step: BezierStepPoint) => {
      if (isChinese) {
        const rad = (step.angle * Math.PI) / 180
        const tx = Math.cos(rad)
        const ty = Math.sin(rad)
        const mx = this.lastDirX * 0.5 + tx * 0.5
        const my = this.lastDirY * 0.5 + ty * 0.5
        const ml = Math.hypot(mx, my)
        if (ml > 1e-4) {
          this.lastDirX = mx / ml
          this.lastDirY = my / ml
        }
      }
      const dotOpacity = this.getEffectiveOpacity(step.pressure)
      const dotSize = this.getEffectiveRadius(step.pressure)
      this.drawDot(
        ctx,
        step.x,
        step.y,
        dotSize,
        dotOpacity,
        step.pressure,
        step.angle,
        speedSnapshot,
        step.tiltX,
        step.tiltY,
        fillStyle,
        mipmaps,
        chineseWet,
        chineseDry
      )
    })

    // Intelligent curvature-following exit taper (顺势曲率出锋) for fast flicks (撇/捺/钩/挑)
    if (isChinese && !skipTailTaper && this.hasMoved) {
      const taper = computeChineseTailTaper(this.exitSpeed, this.lastChineseRadius, this.radius)
      if (taper.length > 0 && taper.steps > 0) {
        let curAngle = Math.atan2(this.lastDirY, this.lastDirX)
        let curX = this.lastStepX
        let curY = this.lastStepY
        const stepDist = taper.length / taper.steps
        const tiltMag = Math.min(1, Math.hypot(this.lastStepTiltX, this.lastStepTiltY) / 60)
        const tiltRad = tiltMag > 0.08 ? Math.atan2(this.lastStepTiltY, this.lastStepTiltX) : 0
        const toothIntensity = PAPER_PROFILES[this.paperTexture].toothStrength * this.paperToothFactor

        for (let i = 1; i <= taper.steps; i++) {
          const t = i / taper.steps
          // Follow wrist curvature gently, decaying to straight needle tip
          curAngle += this.lastTurnRate * stepDist * (1 - t * 0.75)
          curX += Math.cos(curAngle) * stepDist
          curY += Math.sin(curAngle) * stepDist

          const decay = Math.pow(1 - t, 1.75)
          const r = taper.minRadius + (this.lastChineseRadius - taper.minRadius) * decay
          const paperH = toothIntensity > 0.03 ? samplePaperHeight(this.paperTexture, curX, curY) : 1
          const toothAlphaMul = toothIntensity > 0.03
            ? Vec2Math.clamp(1 - toothIntensity * (1 - paperH) * (0.55 + t * 0.3), 0.35, 1)
            : 1
          const alphaMul = Math.pow(1 - t, 0.42)
          const tailDryness = Vec2Math.clamp(this.lastDryness + t * 0.28, 0, 1)
          const tailPressure = Vec2Math.clamp(this.lastPressure * (1 - t * 0.75), 0.04, 1)

          this.drawChineseStamp(
            ctx,
            curX,
            curY,
            r,
            this.lastStepOpacity * alphaMul,
            tailPressure,
            tailDryness,
            1,
            curAngle,
            tiltMag,
            tiltRad,
            toothAlphaMul,
            paperH,
            fillStyle,
            chineseWet,
            chineseDry,
            Math.min(1, t * 2.2)
          )
        }
      }
    }
    ctx.restore()

    this.isDrawing = false
    this.bezier.reset()
  }

  cancelLine (): void {
    this.isDrawing = false
    this.bezier.reset()
    this.outlineSamples = []
    this.outlineLiveManaged = false
  }

  replayStroke (
    targetCtx: CanvasRenderingContext2D,
    stroke: StrokeData,
    tempLayer?: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; pixelRatio: number },
    isPartial = false
  ): void {
    if (stroke.pointCount <= 0) return
    this.setConfig(stroke.config)

    if (this.usesVectorOutline()) {
      const outline = buildOutlineFromStroke(stroke, false)
      fillStrokeOutline(targetCtx, outline, this.getStrokeColorCss(), this.getLayerCompositeOpacity())
      return
    }

    const needsTemp = this.usesLayerOpacity() && tempLayer !== undefined
    const drawCtx = needsTemp ? tempLayer.ctx : targetCtx

    if (needsTemp) {
      drawCtx.save()
      drawCtx.setTransform(1, 0, 0, 1, 0, 0)
      drawCtx.clearRect(0, 0, tempLayer.canvas.width, tempLayer.canvas.height)
      drawCtx.restore()
    }

    const pts = stroke.points
    for (let i = 0; i < stroke.pointCount; i++) {
      const base = i * STROKE_POINT_STRIDE
      const pt: PressurePoint = {
        x: pts[base],
        y: pts[base + 1],
        pressure: pts[base + 2],
        tiltX: pts[base + 3],
        tiltY: pts[base + 4]
      }
      if (i === 0) {
        this.startLine(drawCtx, pt)
      } else {
        this.goLine(drawCtx, pt)
      }
    }
    this.endLine(drawCtx, isPartial)

    if (needsTemp) {
      targetCtx.save()
      targetCtx.setTransform(1, 0, 0, 1, 0, 0)
      targetCtx.globalAlpha = this.getLayerCompositeOpacity()
      targetCtx.drawImage(tempLayer.canvas, 0, 0)
      targetCtx.restore()
    }
  }
}
