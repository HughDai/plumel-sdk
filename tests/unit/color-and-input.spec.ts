import { describe, expect, it, vi } from 'vitest'
import { parseColorToRGBA, rgbaToCss } from '../../src/core/color'
import { applyPressureCurve } from '../../src/core/stroke'
import { isPointerInContact, normalizePointerSample, PointStabilizer, VelocityPressureSimulator } from '../../src/core/input-filter'
import { PEN_BUTTON, POINTER_TYPE, PRESSURE_CURVE } from '../../src/shared/constants'
import { debounce, throttle } from '../../src/shared/utils'

describe('Color parsing & input filters', () => {
  it('parses hex, rgb, rgba, hsl, and hsv color strings accurately', () => {
    expect(parseColorToRGBA('#ff0000')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
    expect(parseColorToRGBA('#0f8')).toEqual({ r: 0, g: 255, b: 136, a: 1 })
    expect(parseColorToRGBA('rgba(10, 20, 30, 0.5)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 })
    expect(parseColorToRGBA('hsl(0, 100%, 50%)')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
    expect(parseColorToRGBA('hsv(120, 100%, 100%)')).toEqual({ r: 0, g: 255, b: 0, a: 1 })
    expect(rgbaToCss({ r: 255, g: 0, b: 0, a: 0.5 })).toBe('rgba(255, 0, 0, 0.5)')
  })

  it('applies soft/linear/hard pressure curves monotonically', () => {
    const soft = applyPressureCurve(0.5, PRESSURE_CURVE.Soft)
    const linear = applyPressureCurve(0.5, PRESSURE_CURVE.Linear)
    const hard = applyPressureCurve(0.5, PRESSURE_CURVE.Hard)
    expect(soft).toBeGreaterThan(linear)
    expect(linear).toBeGreaterThan(hard)
  })

  it('PointStabilizer passes through raw points at 0 and smooths jitter at > 0', () => {
    const stab = new PointStabilizer()
    expect(stab.filter(10, 20, 0)).toEqual({ x: 10, y: 20 })
    expect(stab.filter(50, 60, 0)).toEqual({ x: 50, y: 60 })

    stab.reset()
    stab.filter(0, 0, 80)
    const smoothed = stab.filter(100, 0, 80)
    expect(smoothed.x).toBeGreaterThan(0)
    expect(smoothed.x).toBeLessThan(50)

    // Pressure StreamLine passes through at 0 / stroke start, and smooths spikes at > 0
    expect(stab.filterPressure(0.2, 60, true)).toBeCloseTo(0.2, 5)
    const smoothedP = stab.filterPressure(0.9, 60, false)
    expect(smoothedP).toBeGreaterThan(0.2)
    expect(smoothedP).toBeLessThan(0.7)
  })

  it('rejects hovering Wacom pen events and only accepts genuine contact', () => {
    // Hovering pen: buttons=0, pressure=0 -> false
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.None, pressure: 0 })).toBe(false)
    // Hovering with tail flipped (buttons=32) but pressure=0 -> false
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Eraser, pressure: 0 })).toBe(false)
    // Hovering with barrel button held -> false
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Barrel, pressure: 0 })).toBe(false)
    // Genuine pen tip contact -> true
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Tip, pressure: 0.004 })).toBe(true)
    // Respects hover deadzone & hysteresis release thresholds (blocks stuck btns=1 with 0.0001..0.004 noise)
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Tip, pressure: 0.0002 }, 0.01)).toBe(false)
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Tip, pressure: 0.004 }, 0.02)).toBe(false)
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Tip, pressure: 0.03 }, 0.02)).toBe(true)
    // Genuine pen tail eraser contact -> true
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Pen, buttons: PEN_BUTTON.Eraser, pressure: 0.25 })).toBe(true)
    // Mouse button released -> false; pressed -> true
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Mouse, buttons: 0, pressure: 0 })).toBe(false)
    expect(isPointerInContact({ pointerType: POINTER_TYPE.Mouse, buttons: 1, pressure: 0.5 })).toBe(true)
  })

  it('uses velocity-simulated pressure for mouse and pressure-less touch when enabled', () => {
    const velocitySim = new VelocityPressureSimulator()
    const stabilizer = new PointStabilizer()

    const mkEvt = (pointerType: string, pressure: number, timeStamp: number) =>
      ({ pointerType, pressure, timeStamp, tiltX: 0, tiltY: 0 }) as PointerEvent

    // Touch with default pressure=0.5 (iOS/Android finger) uses velocity simulation when enabled
    const t0 = normalizePointerSample({
      worldPos: { x: 0, y: 0 },
      event: mkEvt(POINTER_TYPE.Touch, 0.5, 100),
      isEraser: false,
      simulateMousePressure: true,
      velocitySim,
      stabilizer,
      stabilizerStrength: 0,
      isStart: true
    })
    const tFast = normalizePointerSample({
      worldPos: { x: 120, y: 0 },
      event: mkEvt(POINTER_TYPE.Touch, 0.5, 120),
      isEraser: false,
      simulateMousePressure: true,
      velocitySim,
      stabilizer,
      stabilizerStrength: 0,
      isStart: false
    })
    expect(t0.pressure).toBeCloseTo(0.65, 3)
    expect(tFast.pressure).toBeLessThan(t0.pressure)

    // When disabled, touch falls back to constant 0.85
    const tConst = normalizePointerSample({
      worldPos: { x: 140, y: 0 },
      event: mkEvt(POINTER_TYPE.Touch, 0.5, 140),
      isEraser: false,
      simulateMousePressure: false,
      velocitySim,
      stabilizer,
      stabilizerStrength: 0,
      isStart: false
    })
    expect(tConst.pressure).toBeCloseTo(0.85, 3)

    // Real pen pressure is never overridden by velocity simulation
    const penPt = normalizePointerSample({
      worldPos: { x: 150, y: 0 },
      event: mkEvt(POINTER_TYPE.Pen, 0.37, 160),
      isEraser: false,
      simulateMousePressure: true,
      velocitySim,
      stabilizer,
      stabilizerStrength: 0,
      isStart: true
    })
    expect(penPt.pressure).toBeCloseTo(0.37, 3)
  })

  it('debounce and throttle support cancel() to prevent post-unmount timer leaks', () => {
    vi.useFakeTimers()
    try {
      const fn1 = vi.fn()
      const d = debounce(fn1, 100)
      d()
      d.cancel()
      vi.advanceTimersByTime(200)
      expect(fn1).not.toHaveBeenCalled()

      const fn2 = vi.fn()
      const t = throttle(fn2, 100)
      t()
      expect(fn2).toHaveBeenCalledTimes(1)
      t()
      t.cancel()
      vi.advanceTimersByTime(200)
      expect(fn2).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
