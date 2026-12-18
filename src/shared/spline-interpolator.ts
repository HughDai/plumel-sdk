import { clamp } from './utils'

/**
 * Natural cubic spline interpolator.
 * Reference: http://scaledinnovation.com/analytics/splines/aboutSplines.html
 */
export default class SplineInterpolator {
  private readonly xa: number[] = []
  private readonly ya: number[] = []
  private readonly y2: number[] = []

  constructor (points: readonly [number, number][]) {
    const sorted = [...points].sort((a, b) => a[0] - b[0])
    const n = sorted.length
    const u: number[] = new Array(n).fill(0)
    this.y2 = new Array(n).fill(0)

    for (let i = 0; i < n; i++) {
      this.xa.push(sorted[i][0])
      this.ya.push(sorted[i][1])
    }

    for (let i = 1; i < n - 1; ++i) {
      const wx = this.xa[i + 1] - this.xa[i - 1]
      const sig = (this.xa[i] - this.xa[i - 1]) / wx
      const p = sig * this.y2[i - 1] + 2.0

      this.y2[i] = (sig - 1.0) / p

      const ddydx =
        (this.ya[i + 1] - this.ya[i]) / (this.xa[i + 1] - this.xa[i]) -
        (this.ya[i] - this.ya[i - 1]) / (this.xa[i] - this.xa[i - 1])

      u[i] = (6.0 * ddydx / wx - sig * u[i - 1]) / p
    }
    this.y2[n - 1] = 0

    for (let i = n - 2; i >= 0; --i) {
      this.y2[i] = this.y2[i] * this.y2[i + 1] + u[i]
    }
  }

  interpolate (rawX: number): number {
    const n = this.ya.length
    if (n === 0) return 0
    if (n === 1) return this.ya[0]

    // Clamp to defined domain to prevent wild cubic extrapolation
    const x = clamp(rawX, this.xa[0], this.xa[n - 1])

    let klo = 0
    let khi = n - 1
    while (khi - klo > 1) {
      const k = (khi + klo) >> 1
      if (this.xa[k] > x) {
        khi = k
      } else {
        klo = k
      }
    }

    const h = this.xa[khi] - this.xa[klo]
    if (h === 0) return this.ya[klo]
    const a = (this.xa[khi] - x) / h
    const b = (x - this.xa[klo]) / h

    return (
      a * this.ya[klo] +
      b * this.ya[khi] +
      ((a * a * a - a) * this.y2[klo] + (b * b * b - b) * this.y2[khi]) * (h * h) / 6.0
    )
  }
}
