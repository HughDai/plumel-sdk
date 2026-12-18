import { describe, expect, it } from 'vitest'
import { BezierLine, centripetalCatmullRomToBezier, PointLine } from '../../src/shared/brush-lib'
import SplineInterpolator from '../../src/shared/spline-interpolator'
import { MinDistanceFilter } from '../../src/core/input-filter'

describe('PointLine & Centripetal Catmull-Rom BezierLine', () => {
  it('PointLine computes exact length without duplicating last segment', () => {
    const line = new PointLine([
      { x: 0, y: 0 },
      { x: 3, y: 4 },
      { x: 3, y: 14 }
    ])
    expect(line.getLength()).toBeCloseTo(15, 6)
    expect(line.segments[2].length).toBe(0)

    const mid = line.getAtDist(10)
    expect(mid.x).toBeCloseTo(3, 5)
    expect(mid.y).toBeCloseTo(9, 5)
  })

  it('PointLine handles coincident duplicate points without NaN', () => {
    const line = new PointLine([
      { x: 10, y: 10 },
      { x: 10, y: 10 },
      { x: 20, y: 10 }
    ])
    const pt = line.getAtDist(0)
    expect(Number.isNaN(pt.x)).toBe(false)
    expect(Number.isNaN(pt.y)).toBe(false)
  })

  it('produces C1-continuous (zero-kink) curves on a fast circle with uneven spacing', () => {
    const R = 100
    const angles = [0, 10, 45, 50, 90, 125, 130, 175, 210, 250, 260, 300, 335, 360, 370, 405]
    const pts = angles.map(a => ({
      x: R * Math.cos((a * Math.PI) / 180),
      y: R * Math.sin((a * Math.PI) / 180)
    }))

    let prevEndTan: number | null = null
    let maxKinkDeg = 0

    for (let i = 1; i < pts.length - 2; i++) {
      const [b0, b1, b2, b3] = centripetalCatmullRomToBezier(pts[i - 1], pts[i], pts[i + 1], pts[i + 2])
      const startTan = Math.atan2(b1.y - b0.y, b1.x - b0.x)
      if (prevEndTan !== null) {
        let diff = Math.abs(startTan - prevEndTan) * (180 / Math.PI)
        if (diff > 180) diff = 360 - diff
        maxKinkDeg = Math.max(maxKinkDeg, diff)
      }
      prevEndTan = Math.atan2(b3.y - b2.y, b3.x - b2.x)
    }

    // Mathematically C1 smooth across every junction (< 0.001 deg)
    expect(maxKinkDeg).toBeLessThan(0.001)
  })

  it('BezierLine guards tiny spacing against explosive loops and handles backtrack points safely', () => {
    const bez = new BezierLine()
    let count = 0
    const cb = (step: { x: number; y: number; pressure: number }) => {
      expect(Number.isNaN(step.x)).toBe(false)
      expect(Number.isNaN(step.y)).toBe(false)
      expect(Number.isNaN(step.pressure)).toBe(false)
      count++
    }

    bez.add(0, 0, 0.001, cb, 0.2)
    bez.add(100, 0, 0.001, cb, 0.6)
    bez.add(0, 0, 0.001, cb, 0.9)
    bez.addFinal(0.001, cb)

    expect(count).toBeGreaterThan(50)
    expect(count).toBeLessThan(1200)
  })

  it('MinDistanceFilter filters sub-pixel quantization jitter', () => {
    const filter = new MinDistanceFilter()
    expect(filter.accept(10, 10, 1.8)).toBe(true)
    expect(filter.accept(10.5, 10.4, 1.8)).toBe(false)
    expect(filter.accept(12.2, 10.5, 1.8)).toBe(true)
  })

  it('SplineInterpolator clamps out-of-domain inputs and does not mutate input array', () => {
    const input: [number, number][] = [[100, 2], [0, 15], [30, 3]]
    const copy = [...input]
    const spline = new SplineInterpolator(input)
    expect(input).toEqual(copy)

    expect(spline.interpolate(-50)).toBeCloseTo(15, 5)
    expect(spline.interpolate(500)).toBeCloseTo(2, 5)
  })
})
