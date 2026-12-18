import type { Segment, Vector2d } from './types'

export const Vec2Math = {
  clamp (val: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, val))
  },
  mix (x: number, y: number, a: number): number {
    return x * (1 - a) + y * a
  },
  dist (ax: number, ay: number, bx: number, by: number): number {
    return Math.hypot(ax - bx, ay - by)
  },
  angleFromPoints (p1: Vector2d, p2: Vector2d): number {
    return Math.atan2(p2.y - p1.y, p2.x - p1.x) * 180 / Math.PI
  }
}

export const Vec2 = {
  add (p1: Vector2d, p2: Vector2d): Vector2d {
    return { x: p1.x + p2.x, y: p1.y + p2.y }
  },
  sub (p1: Vector2d, p2: Vector2d): Vector2d {
    return { x: p1.x - p2.x, y: p1.y - p2.y }
  },
  nor (p: Vector2d): Vector2d {
    const len = Math.hypot(p.x, p.y)
    if (len < 1e-8) {
      return { x: NaN, y: NaN }
    }
    return { x: p.x / len, y: p.y / len }
  },
  len (p: Vector2d): number {
    return Math.hypot(p.x, p.y)
  },
  dist (p1: Vector2d, p2: Vector2d): number {
    return Math.hypot(p1.x - p2.x, p1.y - p2.y)
  },
  mul (p: Vector2d, s: number): Vector2d {
    return { x: p.x * s, y: p.y * s }
  },
  angle (p1: Vector2d, p2: Vector2d): number {
    return Math.atan2(p2.y - p1.y, p2.x - p1.x)
  }
}

/**
 * Operations on a polyline made up of points.
 */
export class PointLine {
  readonly segments: Segment[]
  private readonly totalLength: number

  constructor (points: Vector2d[]) {
    this.segments = new Array(points.length)
    let total = 0
    for (let i = 0; i < points.length; i++) {
      let length = 0
      if (i < points.length - 1) {
        length = Vec2Math.dist(points[i].x, points[i].y, points[i + 1].x, points[i + 1].y)
      }
      total += length
      this.segments[i] = {
        x: points[i].x,
        y: points[i].y,
        length
      }
    }
    this.totalLength = total
  }

  getAtDist (dist: number): Vector2d {
    if (this.segments.length === 0) return { x: 0, y: 0 }
    if (this.segments.length === 1 || this.totalLength <= 1e-8) {
      return { x: this.segments[0].x, y: this.segments[0].y }
    }

    let remainder = Vec2Math.clamp(dist, 0, this.totalLength)
    let i = 0

    for (; i < this.segments.length - 2 && remainder > this.segments[i].length; i++) {
      remainder -= this.segments[i].length
    }

    const segLen = this.segments[i].length
    const fac = segLen > 1e-8 ? Vec2Math.clamp(remainder / segLen, 0, 1) : 0

    return {
      x: this.segments[i].x * (1 - fac) + this.segments[i + 1].x * fac,
      y: this.segments[i].y * (1 - fac) + this.segments[i + 1].y * fac
    }
  }

  getLength (): number {
    return this.totalLength
  }
}

export interface CurveSample {
  x: number
  y: number
  pressure: number
  tiltX: number
  tiltY: number
  spacing: number
}

export interface BezierStepPoint {
  x: number
  y: number
  t: number
  angle: number
  dAngle: number
  pressure: number
  tiltX: number
  tiltY: number
}

const MIN_SPACING = 0.25

/**
 * Converts 4 control points (p0, p1, p2, p3) into the exact cubic Bezier control points
 * [b0, b1, b2, b3] of a Centripetal Catmull-Rom Spline (alpha = 0.5) for segment p1 -> p2.
 *
 * Mathematically guaranteed C1-smooth (0-degree kink) and cusp-free even with uneven point spacing,
 * eliminating sharp corners ("锐化") when drawing fast circles on Wacom tablets.
 */
export function centripetalCatmullRomToBezier (
  p0: Vector2d,
  p1: Vector2d,
  p2: Vector2d,
  p3: Vector2d
): [Vector2d, Vector2d, Vector2d, Vector2d] {
  const d1 = Math.sqrt(Math.max(1e-4, Math.hypot(p1.x - p0.x, p1.y - p0.y)))
  const d2 = Math.sqrt(Math.max(1e-4, Math.hypot(p2.x - p1.x, p2.y - p1.y)))
  const d3 = Math.sqrt(Math.max(1e-4, Math.hypot(p3.x - p2.x, p3.y - p2.y)))

  const d1sq = d1 * d1
  const d2sq = d2 * d2
  const d3sq = d3 * d3

  const b1Denom = 3 * d1 * (d1 + d2)
  const b2Denom = 3 * d3 * (d3 + d2)

  const b1: Vector2d = {
    x: (d1sq * p2.x - d2sq * p0.x + (2 * d1sq + 3 * d1 * d2 + d2sq) * p1.x) / b1Denom,
    y: (d1sq * p2.y - d2sq * p0.y + (2 * d1sq + 3 * d1 * d2 + d2sq) * p1.y) / b1Denom
  }

  const b2: Vector2d = {
    x: (d3sq * p1.x - d2sq * p3.x + (2 * d3sq + 3 * d3 * d2 + d2sq) * p2.x) / b2Denom,
    y: (d3sq * p1.y - d2sq * p3.y + (2 * d3sq + 3 * d3 * d2 + d2sq) * p2.y) / b2Denom
  }

  return [p1, b1, b2, p2]
}

/**
 * Streaming Centripetal Catmull-Rom curve interpolator.
 * Maintains a 4-point sliding window with synchronized pressure & tilt interpolation
 * and high-resolution adaptive sampling for silky-smooth fast circles and calligraphy.
 */
export class BezierLine {
  private window: CurveSample[] = []
  private lastDot = 0
  private lastCallbackPoint: Vector2d | null = null
  private lastAngle = 0
  private lastSpacing = MIN_SPACING

  reset (): void {
    this.window = []
    this.lastDot = 0
    this.lastCallbackPoint = null
    this.lastAngle = 0
    this.lastSpacing = MIN_SPACING
  }

  getBezierPoints (
    p1: Vector2d,
    p2: Vector2d,
    p3: Vector2d,
    p4: Vector2d,
    resolution: number
  ): Vector2d[] {
    const steps = Math.max(4, resolution)
    const curvePoints: Vector2d[] = new Array(steps + 1)
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const mt = 1 - t
      const mt2 = mt * mt
      const t2 = t * t
      curvePoints[i] = {
        x: mt2 * mt * p1.x + 3 * mt2 * t * p2.x + 3 * mt * t2 * p3.x + t2 * t * p4.x,
        y: mt2 * mt * p1.y + 3 * mt2 * t * p2.y + 3 * mt * t2 * p3.y + t2 * t * p4.y
      }
    }
    return curvePoints
  }

  private emitSegment (
    p0: Vector2d,
    s1: CurveSample,
    s2: CurveSample,
    p3: Vector2d,
    callback?: (step: BezierStepPoint) => void
  ): void {
    const chord = Vec2.dist(s1, s2)
    if (chord < 1e-6) return

    const [b0, b1, b2, b3] = centripetalCatmullRomToBezier(p0, s1, s2, p3)
    // High adaptive resolution (~1.5px per chord, up to 64 segments) prevents polygonal faceting
    const resolution = Math.max(8, Math.min(64, Math.ceil(chord / 1.5)))
    const pointLine = callback
      ? new PointLine(this.getBezierPoints(b0, b1, b2, b3, resolution))
      : new PointLine([b0, b3])

    const len = pointLine.getLength()
    if (len <= 1e-6) return

    const startSpacing = Math.max(MIN_SPACING, this.lastSpacing)
    const endSpacing = Math.max(MIN_SPACING, s2.spacing)

    let d = this.lastDot
    let tempSpacing = Math.max(
      MIN_SPACING,
      Vec2Math.mix(startSpacing, endSpacing, Vec2Math.clamp(d / len, 0, 1))
    )

    for (; d <= len; d += tempSpacing) {
      const t = Vec2Math.clamp(d / len, 0, 1)
      tempSpacing = Math.max(MIN_SPACING, Vec2Math.mix(startSpacing, endSpacing, t))
      const point = pointLine.getAtDist(d)
      const angle = this.lastCallbackPoint
        ? Vec2Math.angleFromPoints(this.lastCallbackPoint, point)
        : Vec2Math.angleFromPoints(s1, s2)

      if (callback) {
        callback({
          x: point.x,
          y: point.y,
          t,
          angle,
          dAngle: this.lastCallbackPoint ? angle - this.lastAngle : 0,
          pressure: Vec2Math.mix(s1.pressure, s2.pressure, t),
          tiltX: Vec2Math.mix(s1.tiltX, s2.tiltX, t),
          tiltY: Vec2Math.mix(s1.tiltY, s2.tiltY, t)
        })
      }
      this.lastCallbackPoint = point
      this.lastAngle = angle
    }

    this.lastDot = callback ? d - len : 0
    this.lastSpacing = endSpacing
  }

  add (
    x: number,
    y: number,
    rawSpacing: number,
    callback?: (step: BezierStepPoint) => void,
    pressure = 1,
    tiltX = 0,
    tiltY = 0
  ): void {
    const last = this.window[this.window.length - 1]
    if (last && Math.hypot(x - last.x, y - last.y) < 1e-4) {
      return
    }

    const spacing = Math.max(MIN_SPACING, rawSpacing)
    const sample: CurveSample = { x, y, pressure, tiltX, tiltY, spacing }
    this.window.push(sample)

    if (this.window.length === 1) {
      this.lastSpacing = spacing
      this.lastDot = spacing
      this.lastCallbackPoint = { x, y }
      return
    }

    if (this.window.length === 2) {
      this.lastSpacing = spacing
      return
    }

    if (this.window.length === 3) {
      // Emit first segment [0 -> 1] with mirrored phantom start point p0 = 2*w0 - w1
      const w0 = this.window[0]
      const w1 = this.window[1]
      const w2 = this.window[2]
      const phantom0: Vector2d = { x: 2 * w0.x - w1.x, y: 2 * w0.y - w1.y }
      this.emitSegment(phantom0, w0, w1, w2, callback)
      return
    }

    // Window has 4 points: emit middle segment [1 -> 2] using true neighbors [0] and [3]
    if (this.window.length > 4) {
      this.window.shift()
    }
    const [w0, w1, w2, w3] = this.window
    this.emitSegment(w0, w1, w2, w3, callback)
  }

  addFinal (
    rawSpacing: number,
    callback?: (step: BezierStepPoint) => void
  ): void {
    const len = this.window.length
    if (len < 2) return

    if (len === 2) {
      const w0 = this.window[0]
      const w1 = this.window[1]
      const phantomStart: Vector2d = { x: 2 * w0.x - w1.x, y: 2 * w0.y - w1.y }
      const phantomEnd: Vector2d = { x: 2 * w1.x - w0.x, y: 2 * w1.y - w0.y }
      this.emitSegment(phantomStart, w0, { ...w1, spacing: Math.max(MIN_SPACING, rawSpacing) }, phantomEnd, callback)
      return
    }

    // Emit the final pending segment [len-2 -> len-1] with mirrored phantom end point
    const wPrev = this.window[len - 3]
    const wStart = this.window[len - 2]
    const wEnd = this.window[len - 1]
    const phantomEnd: Vector2d = { x: 2 * wEnd.x - wStart.x, y: 2 * wEnd.y - wStart.y }
    this.emitSegment(
      wPrev,
      wStart,
      { ...wEnd, spacing: Math.max(MIN_SPACING, rawSpacing) },
      phantomEnd,
      callback
    )
  }
}
