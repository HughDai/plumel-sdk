import {
  STROKE_POINT_STRIDE,
  type BBox,
  type PressurePoint,
  type StrokeConfig,
  type StrokeData
} from '../shared/types'
import { PRESSURE_CURVE } from '../shared/constants'
import { clamp } from '../shared/utils'

let strokeSeq = 0

export function createStrokeId (): string {
  strokeSeq += 1
  return `stroke_${Date.now()}_${strokeSeq}`
}

export function applyPressureCurve (rawPressure: number, curve: PRESSURE_CURVE = PRESSURE_CURVE.Linear): number {
  const p = clamp(rawPressure, 0, 1)
  switch (curve) {
    case PRESSURE_CURVE.Soft:
      // Sensitive to light touches (gamma < 1)
      return Math.pow(p, 0.65)
    case PRESSURE_CURVE.Hard:
      // Requires firmer press for thick strokes (gamma > 1)
      return Math.pow(p, 1.55)
    case PRESSURE_CURVE.Linear:
    default:
      return p
  }
}

/**
 * Zero-GC dynamic Float32Array builder for recording live stylus points.
 */
export class StrokeBuilder {
  readonly id: string
  readonly config: StrokeConfig
  private buffer: Float32Array
  private count = 0
  private capacity: number
  private minX = Infinity
  private minY = Infinity
  private maxX = -Infinity
  private maxY = -Infinity
  private lastTimestamp: number | null = null

  constructor (config: StrokeConfig, initialCapacity = 128, id = createStrokeId()) {
    this.id = id
    this.config = { ...config }
    this.capacity = Math.max(16, initialCapacity)
    this.buffer = new Float32Array(this.capacity * STROKE_POINT_STRIDE)
  }

  get pointCount (): number {
    return this.count
  }

  push (point: PressurePoint): void {
    if (this.count >= this.capacity) {
      this.grow()
    }
    const offset = this.count * STROKE_POINT_STRIDE
    const x = point.x
    const y = point.y
    const pressure = clamp(point.pressure, 0, 1)
    const tiltX = point.tiltX ?? 0
    const tiltY = point.tiltY ?? 0
    let dt = 0
    if (point.timestamp !== undefined) {
      if (this.lastTimestamp !== null) {
        dt = Math.max(0, point.timestamp - this.lastTimestamp)
      }
      this.lastTimestamp = point.timestamp
    }

    this.buffer[offset] = x
    this.buffer[offset + 1] = y
    this.buffer[offset + 2] = pressure
    this.buffer[offset + 3] = tiltX
    this.buffer[offset + 4] = tiltY
    this.buffer[offset + 5] = dt
    this.count += 1

    if (x < this.minX) this.minX = x
    if (y < this.minY) this.minY = y
    if (x > this.maxX) this.maxX = x
    if (y > this.maxY) this.maxY = y
  }

  private grow (): void {
    this.capacity *= 2
    const next = new Float32Array(this.capacity * STROKE_POINT_STRIDE)
    next.set(this.buffer)
    this.buffer = next
  }

  build (): StrokeData {
    const pad = Math.max(2, this.config.size * 0.75)
    const bbox: BBox = this.count > 0
      ? [this.minX - pad, this.minY - pad, this.maxX + pad, this.maxY + pad]
      : [0, 0, 0, 0]

    return {
      id: this.id,
      config: { ...this.config },
      points: this.buffer.slice(0, this.count * STROKE_POINT_STRIDE),
      pointCount: this.count,
      bbox
    }
  }
}

export function computeStrokeBBox (points: Float32Array, pointCount: number, size: number): BBox {
  if (pointCount <= 0) return [0, 0, 0, 0]
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < pointCount; i++) {
    const base = i * STROKE_POINT_STRIDE
    const x = points[base]
    const y = points[base + 1]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  const pad = Math.max(2, size * 0.75)
  return [minX - pad, minY - pad, maxX + pad, maxY + pad]
}

export function bboxesIntersect (a: BBox, b: BBox): boolean {
  return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3])
}

export function mergeBBoxes (bboxes: BBox[]): BBox | null {
  if (bboxes.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of bboxes) {
    if (b[0] < minX) minX = b[0]
    if (b[1] < minY) minY = b[1]
    if (b[2] > maxX) maxX = b[2]
    if (b[3] > maxY) maxY = b[3]
  }
  return [minX, minY, maxX, maxY]
}
