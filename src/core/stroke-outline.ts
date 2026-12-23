import { BRUSH_MODE, PEN_MODE, PRESSURE_CURVE } from '../shared/constants'
import {
  STROKE_POINT_STRIDE,
  type PressurePoint,
  type StrokeConfig,
  type StrokeData,
  type Vector2d
} from '../shared/types'
import { centripetalCatmullRomToBezier, Vec2Math } from '../shared/brush-lib'
import { applyPressureCurve } from './stroke'
import { parseColorToRGBA } from './color'

const TWO_PI = Math.PI * 2
const CALLIGRAPHY_BASE_ANGLE = (-42 * Math.PI) / 180
const SQUARE_BASE_ANGLE = (12 * Math.PI) / 180
const HIGHLIGHTER_ANGLE = (-22 * Math.PI) / 180

export interface OutlineSample {
  x: number
  y: number
  pressure: number
  tiltX: number
  tiltY: number
}

interface DenseCurvePoint {
  x: number
  y: number
  tx: number // smooth unit tangent X
  ty: number // smooth unit tangent Y
  pressure: number
  speed: number
  tiltX: number
  tiltY: number
}

interface NibGeometry {
  a: number // semi-major axis (world px)
  b: number // semi-minor axis (world px)
  cosA: number // cos(nibAngle)
  sinA: number // sin(nibAngle)
  /** Exponent p: 2 = exact circle/ellipse, >2 (e.g. 10) = crisp rounded chisel rectangle */
  superP: number
}

export interface InkSheen {
  points: Vector2d[]
  width: number
  opacity: number
}

/** @deprecated Use InkSheen instead. */
export type BallpointSheen = InkSheen

export type StrokeOutline =
  | { kind: 'empty' }
  | { kind: 'circle'; x: number; y: number; r: number; sheen?: boolean }
  | { kind: 'polygon'; points: Vector2d[]; sheen?: InkSheen }

/**
 * Returns true if the brush can be rendered as a single-pass smooth filled vector outline
 * (preserving 100% native Canvas anti-aliasing with zero stamp-overlap edge hardening).
 */
export function isVectorOutlineBrush (config: StrokeConfig): boolean {
  if (config.penMode !== PEN_MODE.Pen) return false
  // Variable per-point opacity requires alpha accumulation per step; keep stamp fallback when enabled
  if (config.hasOpacityPressure) return false
  return (
    config.brushMode === BRUSH_MODE.Circle ||
    config.brushMode === BRUSH_MODE.FlexNib ||
    config.brushMode === BRUSH_MODE.Calligraphy ||
    config.brushMode === BRUSH_MODE.BrushPen ||
    config.brushMode === BRUSH_MODE.Square ||
    config.brushMode === BRUSH_MODE.Highlighter
  )
}

/**
 * Exact support point of a rotated superellipse |x_u/a|^p + |x_v/b|^p = 1
 * in unit direction (dx, dy).
 * - p = 2: exact circle (a=b) or rotated ellipse (Calligraphy)
 * - p = 10: crisp chisel rectangle with smooth micro-rounded corners (Square / Highlighter)
 */
function nibSupportOffset (nib: NibGeometry, dx: number, dy: number): Vector2d {
  const { a, b, cosA, sinA, superP } = nib
  // Project direction onto nib local axes u = (cosA, sinA), v = (-sinA, cosA)
  const nu = dx * cosA + dy * sinA
  const nv = -dx * sinA + dy * cosA

  let lu: number
  let lv: number

  if (superP <= 2.01) {
    if (Math.abs(a - b) < 1e-4) {
      return { x: dx * a, y: dy * a }
    }
    const au = a * nu
    const bv = b * nv
    const denom = Math.hypot(au, bv)
    if (denom < 1e-8) {
      return { x: dx * a, y: dy * b }
    }
    lu = (a * au) / denom
    lv = (b * bv) / denom
  } else {
    // Superellipse dual exponent q = p / (p - 1)
    const q = superP / (superP - 1)
    const au = Math.abs(a * nu)
    const bv = Math.abs(b * nv)
    const maxTerm = Math.max(au, bv)
    if (maxTerm < 1e-8) {
      return { x: dx * a, y: dy * b }
    }
    // Scale by maxTerm for numerical stability
    const su = au / maxTerm
    const sv = bv / maxTerm
    const norm = Math.pow(Math.pow(su, q) + Math.pow(sv, q), 1 / q)
    const invDenom = 1 / (maxTerm * norm)
    const exp = q - 1
    lu = (nu < 0 ? -1 : 1) * a * Math.pow(au * invDenom, exp)
    lv = (nv < 0 ? -1 : 1) * b * Math.pow(bv * invDenom, exp)
  }

  return {
    x: lu * cosA - lv * sinA,
    y: lu * sinA + lv * cosA
  }
}

function computeNibGeometry (
  config: StrokeConfig,
  pressure: number,
  smoothTy: number,
  tiltX: number,
  tiltY: number,
  isMask: boolean
): NibGeometry {
  const baseR = Math.max(0.25, config.size / 2)
  const p = isMask ? 1 : Vec2Math.clamp(pressure, 0, 1)
  const linearR = Math.max(0.25, baseR * (!isMask && config.hasSizePressure ? p : 1))

  if (isMask) {
    return { a: linearR, b: linearR, cosA: 1, sinA: 0, superP: 2 }
  }

  switch (config.brushMode) {
    case BRUSH_MODE.FlexNib: {
      // Smooth downward tine-flex assist using analytic tangent Y (no chord-angle jitter)
      const downFactor = Vec2Math.clamp(smoothTy, -1, 1)
      const dirAssist = downFactor > 0 ? 1 + downFactor * 0.35 : 0.65 + (downFactor + 1) * 0.35
      const flexExp = Math.pow(p, 1.65)
      const maxFlexR = Math.max(0.6, baseR * 1.9)
      const hairlineR = Math.min(0.45, Math.max(0.25, baseR * 0.14))
      const r = config.hasSizePressure
        ? hairlineR + (maxFlexR - hairlineR) * flexExp * dirAssist
        : maxFlexR * 0.7 * dirAssist
      const clampedR = Math.max(0.25, r)
      return { a: clampedR, b: clampedR, cosA: 1, sinA: 0, superP: 2 }
    }

    case BRUSH_MODE.Calligraphy: {
      const tiltMag = Math.min(1, Math.hypot(tiltX, tiltY) / 60)
      const tiltRad = tiltMag > 0.08 ? Math.atan2(tiltY, tiltX) : 0
      const angle = CALLIGRAPHY_BASE_ANGLE + (tiltMag > 0.15 ? Math.sin(tiltRad) * 0.25 : 0)
      const major = Math.max(0.9, linearR * 1.45)
      const minor = Math.max(0.35, linearR * 0.26)
      return { a: major, b: minor, cosA: Math.cos(angle), sinA: Math.sin(angle), superP: 2 }
    }

    case BRUSH_MODE.Square: {
      const halfW = Math.max(0.8, linearR * 1.35)
      const halfH = Math.max(0.55, linearR * 0.55)
      return {
        a: halfW,
        b: halfH,
        cosA: Math.cos(SQUARE_BASE_ANGLE),
        sinA: Math.sin(SQUARE_BASE_ANGLE),
        superP: 10
      }
    }

    case BRUSH_MODE.Highlighter: {
      const halfW = Math.max(1.2, baseR * 0.55)
      const halfH = Math.max(3.5, baseR * 2.4)
      return {
        a: halfW,
        b: halfH,
        cosA: Math.cos(HIGHLIGHTER_ANGLE),
        sinA: Math.sin(HIGHLIGHTER_ANGLE),
        superP: 10
      }
    }

    case BRUSH_MODE.BrushPen: {
      // Apple Pencil / Pentel Touch elastomer brush pen (秀丽笔):
      // Needle-crisp hairline on light touch -> plush expressive belly on press,
      // with subtle stylus-tilt ovality for crisp natural side-strokes.
      const flexExp = Math.pow(p, 1.32)
      const maxBrushR = Math.max(1.3, baseR * 2.35)
      const tipR = Math.min(0.42, Math.max(0.22, baseR * 0.12))
      const r = config.hasSizePressure
        ? tipR + (maxBrushR - tipR) * flexExp
        : maxBrushR * 0.72
      const clampedR = Math.max(0.22, r)
      const tiltMag = Math.min(1, Math.hypot(tiltX, tiltY) / 60)
      if (tiltMag > 0.14) {
        const tiltRad = Math.atan2(tiltY, tiltX)
        const a = clampedR * (1 + tiltMag * 0.26)
        const b = Math.max(0.22, clampedR * (1 - tiltMag * 0.14))
        return { a, b, cosA: Math.cos(tiltRad), sinA: Math.sin(tiltRad), superP: 2 }
      }
      return { a: clampedR, b: clampedR, cosA: 1, sinA: 0, superP: 2 }
    }

    case BRUSH_MODE.Crayon: {
      // Used by SVG export for chunky textured wax crayon strokes
      const r = Math.max(0.9, baseR * (config.hasSizePressure ? 0.52 + 0.88 * Math.pow(p, 0.85) : 1.05))
      return { a: r, b: r, cosA: 1, sinA: 0, superP: 2 }
    }

    case BRUSH_MODE.Watercolor: {
      // Used by SVG export for soft wide translucent watercolor washes
      const r = Math.max(0.8, baseR * (config.hasSizePressure ? 0.55 + 1.05 * Math.pow(p, 0.85) : 1.15))
      return { a: r, b: r, cosA: 1, sinA: 0, superP: 2 }
    }

    case BRUSH_MODE.ChineseBrush: {
      // Used by SVG export for smooth tapered ChineseBrush vector curves (calligraphic nib angle)
      const r = Math.max(0.25, baseR * 0.15 + baseR * 2.05 * Math.pow(p, 0.92))
      const a = r * 1.08
      const b = Math.max(0.22, r * 0.86)
      return { a, b, cosA: Math.cos(-0.66), sinA: Math.sin(-0.66), superP: 2 }
    }

    case BRUSH_MODE.Circle:
    default: {
      // Smooth gel pen (签字笔): fixed roller tip gives restrained width range
      // (0.64x on light touch -> 1.12x on firm press) with crisp, even flow.
      const ballR = config.hasSizePressure
        ? Math.max(0.35, baseR * (0.64 + 0.48 * Math.pow(p, 0.9)))
        : Math.max(0.35, baseR)
      return { a: ballR, b: ballR, cosA: 1, sinA: 0, superP: 2 }
    }
  }
}

/**
 * Evaluates a dense C1-smooth Centripetal Catmull-Rom centerline with analytic derivatives
 * (tangents) and smoothly interpolated pressure & tilt.
 */
function sampleSmoothCenterline (samples: readonly OutlineSample[]): DenseCurvePoint[] {
  // Deduplicate near-coincident consecutive points to prevent degenerate tangents
  const clean: OutlineSample[] = []
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    if (clean.length === 0) {
      clean.push(s)
    } else {
      const prev = clean[clean.length - 1]
      if (Math.hypot(s.x - prev.x, s.y - prev.y) >= 0.05) {
        clean.push(s)
      }
    }
  }

  const n = clean.length
  if (n < 2) return []

  const dense: DenseCurvePoint[] = []

  const pushPoint = (
    x: number,
    y: number,
    tx: number,
    ty: number,
    pressure: number,
    speed: number,
    tiltX: number,
    tiltY: number
  ) => {
    const len = Math.hypot(tx, ty)
    let ux: number
    let uy: number
    if (len > 1e-6) {
      ux = tx / len
      uy = ty / len
    } else if (dense.length > 0) {
      ux = dense[dense.length - 1].tx
      uy = dense[dense.length - 1].ty
    } else {
      ux = 1
      uy = 0
    }
    if (dense.length > 0) {
      const prev = dense[dense.length - 1]
      if (Math.hypot(x - prev.x, y - prev.y) < 0.05) return
    }
    dense.push({ x, y, tx: ux, ty: uy, pressure, speed, tiltX, tiltY })
  }

  for (let i = 0; i < n - 1; i++) {
    const s1 = clean[i]
    const s2 = clean[i + 1]
    const p0: Vector2d = i > 0
      ? clean[i - 1]
      : { x: 2 * s1.x - s2.x, y: 2 * s1.y - s2.y }
    const p3: Vector2d = i + 2 < n
      ? clean[i + 2]
      : { x: 2 * s2.x - s1.x, y: 2 * s2.y - s1.y }

    const [b0, b1, b2, b3] = centripetalCatmullRomToBezier(p0, s1, s2, p3)
    const chord = Math.hypot(s2.x - s1.x, s2.y - s1.y)
    // Adaptive density (~1.4px per step, min 3, max 24) ensures silky curves without excess vertices
    const steps = Math.max(3, Math.min(24, Math.ceil(chord / 1.4)))
    const startStep = i === 0 ? 0 : 1

    for (let k = startStep; k <= steps; k++) {
      const t = k / steps
      const mt = 1 - t
      const mt2 = mt * mt
      const t2 = t * t

      const x = mt2 * mt * b0.x + 3 * mt2 * t * b1.x + 3 * mt * t2 * b2.x + t2 * t * b3.x
      const y = mt2 * mt * b0.y + 3 * mt2 * t * b1.y + 3 * mt * t2 * b2.y + t2 * t * b3.y

      // Exact analytic first derivative B'(t)
      const dx = 3 * mt2 * (b1.x - b0.x) + 6 * mt * t * (b2.x - b1.x) + 3 * t2 * (b3.x - b2.x)
      const dy = 3 * mt2 * (b1.y - b0.y) + 6 * mt * t * (b2.y - b1.y) + 3 * t2 * (b3.y - b2.y)

      // Smoothstep pressure interpolation avoids linear slope kinks at control points
      const pT = t * t * (3 - 2 * t)
      pushPoint(
        x,
        y,
        dx,
        dy,
        Vec2Math.mix(s1.pressure, s2.pressure, pT),
        chord,
        Vec2Math.mix(s1.tiltX, s2.tiltX, t),
        Vec2Math.mix(s1.tiltY, s2.tiltY, t)
      )
    }
  }

  return dense
}

function appendCapArc (
  out: Vector2d[],
  cx: number,
  cy: number,
  nib: NibGeometry,
  startNx: number,
  startNy: number,
  midTx: number,
  midTy: number,
  segments: number
): void {
  // Sweep direction d(phi) = cos(phi)*startN + sin(phi)*midT for phi in (0, PI)
  for (let i = 1; i < segments; i++) {
    const phi = (i / segments) * Math.PI
    const c = Math.cos(phi)
    const s = Math.sin(phi)
    const dx = startNx * c + midTx * s
    const dy = startNy * c + midTy * s
    const off = nibSupportOffset(nib, dx, dy)
    out.push({ x: cx + off.x, y: cy + off.y })
  }
}

function appendCornerJoin (
  out: Vector2d[],
  cx: number,
  cy: number,
  nib: NibGeometry,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number
): void {
  const dot = Vec2Math.clamp(fromX * toX + fromY * toY, -1, 1)
  const angle = Math.acos(dot)
  if (angle < 0.35) return // < ~20 deg needs no extra join points

  const steps = Math.max(2, Math.min(8, Math.ceil(angle / 0.32)))
  const sinA = Math.sin(angle)
  if (sinA < 1e-4) return

  for (let i = 1; i < steps; i++) {
    const frac = i / steps
    const w0 = Math.sin((1 - frac) * angle) / sinA
    const w1 = Math.sin(frac * angle) / sinA
    const dx = fromX * w0 + toX * w1
    const dy = fromY * w0 + toY * w1
    const len = Math.hypot(dx, dy)
    if (len > 1e-6) {
      const off = nibSupportOffset(nib, dx / len, dy / len)
      out.push({ x: cx + off.x, y: cy + off.y })
    }
  }
}

/**
 * Builds the smooth closed vector outline for a sequence of raw stroke samples.
 */
export function buildOutlineFromSamples (
  samples: readonly OutlineSample[],
  config: StrokeConfig,
  isMask = false
): StrokeOutline {
  if (samples.length === 0) return { kind: 'empty' }

  const curve = config.pressureCurve ?? PRESSURE_CURVE.Linear
  const mapped: OutlineSample[] = samples.map((s) => ({
    x: s.x,
    y: s.y,
    pressure: isMask ? 1 : applyPressureCurve(s.pressure, curve),
    tiltX: s.tiltX,
    tiltY: s.tiltY
  }))

  const dense = sampleSmoothCenterline(mapped)

  // Single dot / tap stroke
  if (dense.length < 2) {
    const first = mapped[0]
    const nib = computeNibGeometry(config, first.pressure, 1, first.tiltX, first.tiltY, isMask)
    if (nib.superP <= 2.01 && Math.abs(nib.a - nib.b) < 1e-4) {
      return {
        kind: 'circle',
        x: first.x,
        y: first.y,
        r: nib.a,
        sheen: !isMask && config.brushMode === BRUSH_MODE.Circle
      }
    }
    const pts: Vector2d[] = []
    const segs = 20
    for (let i = 0; i < segs; i++) {
      const ang = (i / segs) * TWO_PI
      const off = nibSupportOffset(nib, Math.cos(ang), Math.sin(ang))
      pts.push({ x: first.x + off.x, y: first.y + off.y })
    }
    return { kind: 'polygon', points: pts }
  }

  // Forward-backward zero-phase smoothing for Apple-Pencil / Perfect-Freehand fluidity
  const len = dense.length
  const smoothTy = new Float32Array(len)
  const smoothP = new Float32Array(len)
  const smoothSpd = new Float32Array(len)
  const arcLen = new Float32Array(len)

  for (let i = 0; i < len; i++) {
    smoothTy[i] = dense[i].ty
    smoothP[i] = dense[i].pressure
    smoothSpd[i] = dense[i].speed
    if (i > 0) {
      arcLen[i] = arcLen[i - 1] + Math.hypot(dense[i].x - dense[i - 1].x, dense[i].y - dense[i - 1].y)
    }
  }
  const totalArcLen = arcLen[len - 1]

  const isFlexNib = !isMask && config.brushMode === BRUSH_MODE.FlexNib
  const isCalligraphicExpressive =
    !isMask && (config.brushMode === BRUSH_MODE.BrushPen || config.brushMode === BRUSH_MODE.ChineseBrush)

  if (isFlexNib) {
    // Zero-phase bidirectional smoothing for tangent Y, pressure, and speed (Procreate StreamLine feel):
    // Eliminates micro pressure jitter ("beading") while preserving crisp upstroke-to-downstroke swells.
    let tyFwd = smoothTy[0]
    let pFwd = smoothP[0]
    let sFwd = smoothSpd[0]
    for (let i = 0; i < len; i++) {
      tyFwd = tyFwd * 0.76 + smoothTy[i] * 0.24
      pFwd = pFwd * 0.78 + smoothP[i] * 0.22
      sFwd = sFwd * 0.82 + smoothSpd[i] * 0.18
      smoothTy[i] = tyFwd
      smoothP[i] = pFwd
      smoothSpd[i] = sFwd
    }
    let tyBwd = smoothTy[len - 1]
    let pBwd = smoothP[len - 1]
    let sBwd = smoothSpd[len - 1]
    for (let i = len - 1; i >= 0; i--) {
      tyBwd = tyBwd * 0.76 + smoothTy[i] * 0.24
      pBwd = pBwd * 0.78 + smoothP[i] * 0.22
      sBwd = sBwd * 0.82 + smoothSpd[i] * 0.18
      smoothTy[i] = tyBwd
      smoothP[i] = pBwd
      smoothSpd[i] = sBwd
    }
  }

  if (isCalligraphicExpressive) {
    // Zero-phase bidirectional pressure & speed smoothing eliminates stylus jitter ("beading")
    let pFwd = smoothP[0]
    let sFwd = smoothSpd[0]
    for (let i = 0; i < len; i++) {
      pFwd = pFwd * 0.76 + smoothP[i] * 0.24
      sFwd = sFwd * 0.84 + smoothSpd[i] * 0.16
      smoothP[i] = pFwd
      smoothSpd[i] = sFwd
    }
    let pBwd = smoothP[len - 1]
    let sBwd = smoothSpd[len - 1]
    for (let i = len - 1; i >= 0; i--) {
      pBwd = pBwd * 0.76 + smoothP[i] * 0.24
      sBwd = sBwd * 0.84 + smoothSpd[i] * 0.16
      smoothP[i] = pBwd
      smoothSpd[i] = sBwd
    }
  }

  const isGelPen = !isMask && config.brushMode === BRUSH_MODE.Circle

  if (isGelPen) {
    // Gentle zero-phase pressure smoothing for silky gel pen flow
    let pFwd = smoothP[0]
    for (let i = 0; i < len; i++) {
      pFwd = pFwd * 0.7 + smoothP[i] * 0.3
      smoothP[i] = pFwd
    }
    let pBwd = smoothP[len - 1]
    for (let i = len - 1; i >= 0; i--) {
      pBwd = pBwd * 0.7 + smoothP[i] * 0.3
      smoothP[i] = pBwd
    }
  }

  const baseR = Math.max(0.25, config.size / 2)
  const startSpeed = smoothSpd[0]
  const endSpeed = smoothSpd[len - 1]
  const endPressure = smoothP[len - 1]

  const hasTaper = isCalligraphicExpressive || isFlexNib
  // Natural curve-following entry & exit tapers (Procreate / Copperplate style):
  // Brisk or light entry/exit strokes sharpen cleanly into fine needle hairlines; heavy deliberate stops stay rounded.
  const entryFlick = hasTaper
    ? Vec2Math.clamp((startSpeed - 2.2) / 14 + (0.6 - smoothP[0]) * 0.75, 0, 1)
    : 0
  const exitFlick = hasTaper
    ? Vec2Math.clamp((endSpeed - 2.0) / 15 + (0.65 - endPressure) * 0.8, 0, 1)
    : 0
  const startTaperLen = isCalligraphicExpressive
    ? Math.min(totalArcLen * 0.26, Math.max(7, baseR * (1.2 + entryFlick * 2.2)))
    : isFlexNib
      ? Math.min(totalArcLen * 0.22, Math.max(5, baseR * (0.9 + entryFlick * 1.8)))
      : 0
  const endTaperLen = isCalligraphicExpressive
    ? Math.min(totalArcLen * 0.36, Math.max(12, baseR * (1.6 + exitFlick * 3.8)))
    : isFlexNib
      ? Math.min(totalArcLen * 0.28, Math.max(8, baseR * (1.2 + exitFlick * 2.6)))
      : 0

  const leftPts: Vector2d[] = []
  const rightPts: Vector2d[] = []
  const nibs: NibGeometry[] = new Array(len)

  for (let i = 0; i < len; i++) {
    const pt = dense[i]
    let nib = computeNibGeometry(config, smoothP[i], smoothTy[i], pt.tiltX, pt.tiltY, isMask)

    if (hasTaper) {
      // Velocity thinning for BrushPen/ChineseBrush; subtle entry/exit tip taper for FlexNib & BrushPen
      let velScale = 1
      if (isCalligraphicExpressive) {
        const speedNorm = Vec2Math.clamp((smoothSpd[i] - 2) / 28, 0, 1)
        velScale = config.brushMode === BRUSH_MODE.ChineseBrush
          ? 1.12 - 0.44 * Math.pow(speedNorm, 0.85)
          : 1.08 - 0.36 * Math.pow(speedNorm, 0.88)
      }

      let taperScale = 1
      if (startTaperLen > 1 && arcLen[i] < startTaperLen && entryFlick > 0.1) {
        const u = arcLen[i] / startTaperLen
        const ease = u * u * (3 - 2 * u)
        const minEntry = isFlexNib
          ? Math.max(0.22, 1 - entryFlick * 0.72)
          : 1 - entryFlick * 0.72
        taperScale *= minEntry + (1 - minEntry) * ease
      }
      const rem = totalArcLen - arcLen[i]
      if (endTaperLen > 1 && rem < endTaperLen && exitFlick > 0.08) {
        const u = rem / endTaperLen
        const ease = Math.pow(u, 1.35)
        const minExit = isFlexNib
          ? Math.max(0.16, 1 - exitFlick * 0.82)
          : Math.max(0.06, 1 - exitFlick * 0.94)
        taperScale *= minExit + (1 - minExit) * ease
      }

      const scale = velScale * taperScale
      const minR = isFlexNib ? 0.16 : 0.18
      nib = {
        ...nib,
        a: Math.max(minR, nib.a * scale),
        b: Math.max(minR, nib.b * scale)
      }
    }

    nibs[i] = nib

    // Left normal N = (-ty, tx), right normal -N = (ty, -tx)
    const nx = -pt.ty
    const ny = pt.tx

    if (i > 0) {
      const prev = dense[i - 1]
      const dot = prev.tx * pt.tx + prev.ty * pt.ty
      const cross = prev.tx * pt.ty - prev.ty * pt.tx
      const prevNx = -prev.ty
      const prevNy = prev.tx
      if (dot < -0.5) {
        // Sharp hairpin reversal (>120°): sweep smoothly around the fold-back tip
        appendCapArc(leftPts, pt.x, pt.y, nib, prevNx, prevNy, prev.tx, prev.ty, 6)
      } else if (cross < -0.15) {
        // Outer bend on left (+N) side
        appendCornerJoin(leftPts, pt.x, pt.y, nib, prevNx, prevNy, nx, ny)
      } else if (cross > 0.15) {
        // Outer bend on right (-N) side
        appendCornerJoin(rightPts, pt.x, pt.y, nib, -prevNx, -prevNy, -nx, -ny)
      }
    }

    const leftOff = nibSupportOffset(nib, nx, ny)
    const rightOff = nibSupportOffset(nib, -nx, -ny)
    leftPts.push({ x: pt.x + leftOff.x, y: pt.y + leftOff.y })
    rightPts.push({ x: pt.x + rightOff.x, y: pt.y + rightOff.y })
  }

  const first = dense[0]
  const last = dense[dense.length - 1]
  const firstNib = nibs[0]
  const lastNib = nibs[dense.length - 1]
  const capSegs = (config.brushMode === BRUSH_MODE.Square || config.brushMode === BRUSH_MODE.Highlighter) ? 10 : 8

  const contour: Vector2d[] = []

  // 1. Left side forward
  for (let i = 0; i < leftPts.length; i++) {
    contour.push(leftPts[i])
  }

  // 2. End cap: sweep +N -> +T -> -N
  appendCapArc(
    contour,
    last.x,
    last.y,
    lastNib,
    -last.ty,
    last.tx,
    last.tx,
    last.ty,
    capSegs
  )

  // 3. Right side backward
  for (let i = rightPts.length - 1; i >= 0; i--) {
    contour.push(rightPts[i])
  }

  // 4. Start cap: sweep -N -> -T -> +N
  appendCapArc(
    contour,
    first.x,
    first.y,
    firstNib,
    first.ty,
    -first.tx,
    -first.tx,
    -first.ty,
    capSegs
  )

  if (isGelPen) {
    // Build subtle specular ink sheen ridge slightly offset toward upper-left light source
    let sumR = 0
    let sumP = 0
    const sheenPts: Vector2d[] = []
    // Subsample dense centerline slightly so sheen path stays ultra-lightweight
    const stride = len > 120 ? 2 : 1
    for (let i = 0; i < len; i += stride) {
      const pt = dense[i]
      const r = nibs[i].a
      sumR += r
      sumP += smoothP[i]
      const offset = r * 0.22
      sheenPts.push({ x: pt.x - offset, y: pt.y - offset })
    }
    if ((len - 1) % stride !== 0) {
      const pt = dense[len - 1]
      const r = nibs[len - 1].a
      const offset = r * 0.22
      sheenPts.push({ x: pt.x - offset, y: pt.y - offset })
    }
    const count = Math.max(1, Math.ceil(len / stride))
    const avgR = sumR / count
    const avgP = sumP / count
    const sheen: InkSheen = {
      points: sheenPts,
      width: Math.max(0.45, avgR * 0.56),
      opacity: Vec2Math.clamp(0.22 + avgP * 0.18, 0.2, 0.4)
    }
    return { kind: 'polygon', points: contour, sheen }
  }

  return { kind: 'polygon', points: contour }
}

/**
 * Convenience helper to build a StrokeOutline directly from packed Float32Array StrokeData.
 */
export function buildOutlineFromStroke (stroke: StrokeData, isMask = false): StrokeOutline {
  const n = stroke.pointCount
  if (n <= 0) return { kind: 'empty' }
  const pts = stroke.points
  const samples: OutlineSample[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const base = i * STROKE_POINT_STRIDE
    samples[i] = {
      x: pts[base],
      y: pts[base + 1],
      pressure: pts[base + 2],
      tiltX: pts[base + 3],
      tiltY: pts[base + 4]
    }
  }
  return buildOutlineFromSamples(samples, stroke.config, isMask)
}

/**
 * Convenience helper to convert PressurePoint[] into OutlineSample[].
 */
export function pressurePointsToSamples (points: readonly PressurePoint[]): OutlineSample[] {
  return points.map((p) => ({
    x: p.x,
    y: p.y,
    pressure: p.pressure,
    tiltX: p.tiltX ?? 0,
    tiltY: p.tiltY ?? 0
  }))
}

function computeSheenScale (fillStyle: string): number {
  const rgba = parseColorToRGBA(fillStyle)
  const lum = (0.299 * rgba.r + 0.587 * rgba.g + 0.114 * rgba.b) / 255
  // Rich dark/saturated inks show crisp specular oil gloss; near-white ink scales back subtly
  if (lum > 0.86) return 0.35
  if (lum > 0.65) return 0.65
  return 1.0
}

/**
 * Draws a StrokeOutline directly onto a Canvas 2D context in a SINGLE fill() call,
 * preserving native browser sub-pixel anti-aliasing with zero edge overdraw.
 * For Gel Pen strokes, adds a crisp specular gloss ridge on top.
 */
export function fillStrokeOutline (
  ctx: CanvasRenderingContext2D,
  outline: StrokeOutline,
  fillStyle: string,
  alpha: number
): void {
  if (outline.kind === 'empty') return

  const clampedAlpha = Vec2Math.clamp(alpha, 0, 1)
  ctx.save()
  ctx.globalAlpha = clampedAlpha
  ctx.fillStyle = fillStyle
  ctx.beginPath()

  if (outline.kind === 'circle') {
    ctx.arc(outline.x, outline.y, outline.r, 0, TWO_PI)
    ctx.fill()
    if (outline.sheen && outline.r >= 0.7) {
      const sheenScale = computeSheenScale(fillStyle)
      ctx.globalAlpha = clampedAlpha * 0.34 * sheenScale
      ctx.fillStyle = '#ffffff'
      ctx.beginPath()
      ctx.arc(outline.x - outline.r * 0.24, outline.y - outline.r * 0.24, Math.max(0.35, outline.r * 0.32), 0, TWO_PI)
      ctx.fill()
    }
    ctx.restore()
    return
  }

  const pts = outline.points
  const len = pts.length
  if (len < 3) {
    ctx.restore()
    return
  }

  // Closed midpoint quadratic Bezier spline: C1 smooth around the entire perimeter
  const last = pts[len - 1]
  const first = pts[0]
  ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5)
  for (let i = 0; i < len; i++) {
    const curr = pts[i]
    const next = pts[(i + 1) % len]
    ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5)
  }
  ctx.closePath()
  ctx.fill('nonzero')

  // Specular ink sheen pass for Gel Pen (gives crisp glossy ink luminosity)
  if (outline.sheen && outline.sheen.points.length >= 2) {
    const sp = outline.sheen.points
    const sheenScale = computeSheenScale(fillStyle)
    const sheenAlpha = clampedAlpha * outline.sheen.opacity * sheenScale
    if (sheenAlpha > 0.015) {
      ctx.beginPath()
      ctx.moveTo(sp[0].x, sp[0].y)
      if (sp.length === 2) {
        ctx.lineTo(sp[1].x, sp[1].y)
      } else {
        for (let i = 1; i < sp.length - 1; i++) {
          const midX = (sp[i].x + sp[i + 1].x) * 0.5
          const midY = (sp[i].y + sp[i + 1].y) * 0.5
          ctx.quadraticCurveTo(sp[i].x, sp[i].y, midX, midY)
        }
        const tail = sp[sp.length - 1]
        ctx.lineTo(tail.x, tail.y)
      }
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      // Soft outer gloss halo + crisp bright core ridge
      ctx.strokeStyle = '#ffffff'
      ctx.globalAlpha = sheenAlpha * 0.55
      ctx.lineWidth = outline.sheen.width * 1.45
      ctx.stroke()

      ctx.globalAlpha = sheenAlpha
      ctx.lineWidth = outline.sheen.width * 0.65
      ctx.stroke()
    }
  }

  ctx.restore()
}

function fmtSvg (n: number): string {
  return Number.isFinite(n) ? Number(n.toFixed(2)).toString() : '0'
}

/**
 * Converts a StrokeOutline into an SVG element string (`<circle>`, `<path>`, or `<g>` with sheen).
 */
export function outlineToSvgElement (
  outline: StrokeOutline,
  fill: string,
  opacityAttr: string
): string {
  if (outline.kind === 'empty') return ''
  if (outline.kind === 'circle') {
    const main = `<circle cx="${fmtSvg(outline.x)}" cy="${fmtSvg(outline.y)}" r="${fmtSvg(outline.r)}" fill="${fill}"${opacityAttr} />`
    if (outline.sheen && outline.r >= 0.7) {
      const sheenOp = fmtSvg(0.34 * computeSheenScale(fill))
      const dot = `<circle cx="${fmtSvg(outline.x - outline.r * 0.24)}" cy="${fmtSvg(outline.y - outline.r * 0.24)}" r="${fmtSvg(Math.max(0.35, outline.r * 0.32))}" fill="#ffffff" fill-opacity="${sheenOp}" />`
      return `<g>${main}${dot}</g>`
    }
    return main
  }

  const pts = outline.points
  const len = pts.length
  if (len < 3) return ''

  const last = pts[len - 1]
  const first = pts[0]
  const parts: string[] = [
    `M ${fmtSvg((last.x + first.x) * 0.5)} ${fmtSvg((last.y + first.y) * 0.5)}`
  ]
  for (let i = 0; i < len; i++) {
    const curr = pts[i]
    const next = pts[(i + 1) % len]
    parts.push(
      `Q ${fmtSvg(curr.x)} ${fmtSvg(curr.y)} ${fmtSvg((curr.x + next.x) * 0.5)} ${fmtSvg((curr.y + next.y) * 0.5)}`
    )
  }
  parts.push('Z')
  const mainPath = `<path d="${parts.join(' ')}" fill="${fill}"${opacityAttr} />`

  if (outline.sheen && outline.sheen.points.length >= 2) {
    const sp = outline.sheen.points
    const sheenOp = outline.sheen.opacity * computeSheenScale(fill)
    if (sheenOp > 0.015) {
      const sParts: string[] = [`M ${fmtSvg(sp[0].x)} ${fmtSvg(sp[0].y)}`]
      if (sp.length === 2) {
        sParts.push(`L ${fmtSvg(sp[1].x)} ${fmtSvg(sp[1].y)}`)
      } else {
        for (let i = 1; i < sp.length - 1; i++) {
          const midX = (sp[i].x + sp[i + 1].x) * 0.5
          const midY = (sp[i].y + sp[i + 1].y) * 0.5
          sParts.push(`Q ${fmtSvg(sp[i].x)} ${fmtSvg(sp[i].y)} ${fmtSvg(midX)} ${fmtSvg(midY)}`)
        }
        const tail = sp[sp.length - 1]
        sParts.push(`L ${fmtSvg(tail.x)} ${fmtSvg(tail.y)}`)
      }
      const sheenPath = `<path d="${sParts.join(' ')}" fill="none" stroke="#ffffff" stroke-width="${fmtSvg(outline.sheen.width)}" stroke-opacity="${fmtSvg(sheenOp)}" stroke-linecap="round" stroke-linejoin="round" />`
      return `<g>${mainPath}${sheenPath}</g>`
    }
  }

  return mainPath
}
