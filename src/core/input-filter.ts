import { PEN_BUTTON, POINTER_TYPE } from '../shared/constants'
import type { PressurePoint, Vector2d } from '../shared/types'
import { clamp } from '../shared/utils'

/**
 * Exponential moving average stabilizer for smoother calligraphy & line art.
 * strength: 0 (off) .. 100 (heavy smoothing)
 */
export class PointStabilizer {
  private lastX = 0
  private lastY = 0
  private lastP = 0
  private initialized = false
  private pressureInitialized = false

  reset (): void {
    this.initialized = false
    this.pressureInitialized = false
  }

  filter (x: number, y: number, strength: number): Vector2d {
    const s = clamp(strength, 0, 100)
    if (s <= 0 || !this.initialized) {
      this.lastX = x
      this.lastY = y
      this.initialized = true
      return { x, y }
    }
    // Map strength 0..100 -> alpha 1.0..0.15
    const alpha = 1 - (s / 100) * 0.85
    this.lastX = this.lastX + (x - this.lastX) * alpha
    this.lastY = this.lastY + (y - this.lastY) * alpha
    return { x: this.lastX, y: this.lastY }
  }

  /**
   * Synchronized pressure smoothing (Procreate-style Pressure StreamLine):
   * Dampens high-frequency stylus force jitter while keeping initial touch crisp.
   */
  filterPressure (pressure: number, strength: number, isStart = false): number {
    const s = clamp(strength, 0, 100)
    if (s <= 0 || isStart || !this.pressureInitialized) {
      this.lastP = pressure
      this.pressureInitialized = true
      return pressure
    }
    // Slightly gentler lag than position so pressure swells stay responsive
    const alpha = 1 - (s / 100) * 0.72
    this.lastP = this.lastP + (pressure - this.lastP) * alpha
    return this.lastP
  }
}

/**
 * Filters out sub-pixel quantization micro-jitter from high-frequency Wacom coalesced events
 * so tiny sideways steps (0.1-1.5px) do not distort curve tangents on fast circles.
 */
export class MinDistanceFilter {
  private lastX = 0
  private lastY = 0
  private initialized = false

  reset (): void {
    this.initialized = false
  }

  accept (x: number, y: number, minDist: number): boolean {
    if (!this.initialized) {
      this.lastX = x
      this.lastY = y
      this.initialized = true
      return true
    }
    if (Math.hypot(x - this.lastX, y - this.lastY) >= minDist) {
      this.lastX = x
      this.lastY = y
      return true
    }
    return false
  }
}

/**
 * Velocity-based simulated pressure for mouse users when real pressure isn't available.
 * Slower movement -> heavier pressure; faster movement -> lighter, tapered stroke.
 */
export class VelocityPressureSimulator {
  private lastX = 0
  private lastY = 0
  private lastTime = 0
  private smoothedPressure = 0.65
  private initialized = false

  reset (): void {
    this.initialized = false
    this.smoothedPressure = 0.65
  }

  sample (x: number, y: number, timestamp: number): number {
    if (!this.initialized) {
      this.lastX = x
      this.lastY = y
      this.lastTime = timestamp
      this.initialized = true
      return 0.65
    }
    const dt = Math.max(1, timestamp - this.lastTime)
    const dist = Math.hypot(x - this.lastX, y - this.lastY)
    const velocity = dist / dt // px per ms
    // Map velocity 0..2.5 px/ms -> pressure 0.95..0.2
    const target = clamp(0.95 - velocity * 0.3, 0.2, 0.95)
    this.smoothedPressure = this.smoothedPressure * 0.7 + target * 0.3
    this.lastX = x
    this.lastY = y
    this.lastTime = timestamp
    return this.smoothedPressure
  }
}

/**
 * Strict physical contact check:
 * - For Wacom pens, BOTH tip/eraser button bit (`buttons & (1 | 32)`) AND `pressure > minPenPressure`
 *   must be active. Hovering (even with tail flipped, barrel held, or tiny residual sensor drift) returns false.
 * - For mouse, primary button bit (`buttons & 1`) must be active.
 */
export function isPointerInContact (
  e: Pick<PointerEvent, 'pointerType' | 'buttons' | 'pressure'>,
  minPenPressure = 0
): boolean {
  if (e.pointerType === POINTER_TYPE.Pen) {
    const hasContactButton = (e.buttons & (PEN_BUTTON.Tip | PEN_BUTTON.Eraser)) !== 0
    if (!hasContactButton) return false
    return minPenPressure > 0 ? e.pressure >= minPenPressure : e.pressure > 0
  }
  return (e.buttons & PEN_BUTTON.Tip) !== 0
}

/**
 * Detects whether the Wacom stylus tail eraser end is active.
 */
export function isStylusTailEraser (e: PointerEvent): boolean {
  return (
    e.pointerType === POINTER_TYPE.Pen &&
    ((e.buttons & PEN_BUTTON.Eraser) !== 0 || e.button === 5)
  )
}

/**
 * Extracts high-frequency coalesced events (133Hz-200Hz+ on Wacom tablets) when supported.
 */
export function extractCoalescedEvents (e: PointerEvent): PointerEvent[] {
  if (typeof e.getCoalescedEvents === 'function') {
    const coalesced = e.getCoalescedEvents()
    if (coalesced && coalesced.length > 0) {
      return coalesced
    }
  }
  return [e]
}

export interface NormalizePointOptions {
  worldPos: Vector2d
  event: PointerEvent
  isEraser: boolean
  simulateMousePressure: boolean
  velocitySim: VelocityPressureSimulator
  stabilizer: PointStabilizer
  stabilizerStrength: number
  isStart?: boolean
}

export function normalizePointerSample (opts: NormalizePointOptions): PressurePoint {
  const {
    worldPos,
    event,
    isEraser,
    simulateMousePressure,
    velocitySim,
    stabilizer,
    stabilizerStrength,
    isStart
  } = opts

  const pos = stabilizer.filter(worldPos.x, worldPos.y, stabilizerStrength)
  const timestamp = event.timeStamp || performance.now()

  let pressure: number
  if (isEraser) {
    pressure = 1
  } else if (event.pointerType === POINTER_TYPE.Pen) {
    pressure = clamp(event.pressure, 0, 1)
  } else if (event.pointerType === POINTER_TYPE.Mouse) {
    pressure = simulateMousePressure
      ? velocitySim.sample(pos.x, pos.y, timestamp)
      : 1
  } else {
    // Touch: use reported real force if meaningful, otherwise fall back to velocity-simulated pressure when enabled
    const hasRealTouchPressure = event.pressure > 0 && event.pressure !== 0.5 && event.pressure !== 1
    if (hasRealTouchPressure) {
      pressure = clamp(event.pressure, 0, 1)
    } else if (simulateMousePressure) {
      pressure = velocitySim.sample(pos.x, pos.y, timestamp)
    } else {
      pressure = 0.85
    }
  }

  if (!isEraser) {
    pressure = stabilizer.filterPressure(pressure, stabilizerStrength, isStart)
  }

  return {
    x: pos.x,
    y: pos.y,
    pressure,
    tiltX: event.tiltX || 0,
    tiltY: event.tiltY || 0,
    twist: (event as PointerEvent & { twist?: number }).twist || 0,
    timestamp
  }
}
