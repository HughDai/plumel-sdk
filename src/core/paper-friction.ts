import { PAPER_TEXTURE } from '../shared/constants'
import type { Vector2d } from '../shared/types'
import { clamp } from '../shared/utils'
import { PAPER_PROFILES } from './paper-texture'

/**
 * Simulates physical paper-pen friction ("纸张涩感") on smooth Wacom surfaces:
 * 1. Micro static friction anchor on initial touchdown (prevents slippery stroke starts)
 * 2. Pressure-coupled kinetic drag (heavier press = firmer resistance for crisp turns & downstrokes)
 *
 * Intentionally avoids high-frequency random coordinate jitter so Catmull-Rom tangents
 * and vector stroke outlines stay buttery smooth with zero serrated edge artifacts.
 */
export class PaperFrictionFilter {
  private virtualX = 0
  private virtualY = 0
  private initialized = false
  private travelDist = 0

  reset (): void {
    this.initialized = false
    this.travelDist = 0
  }

  apply (
    targetX: number,
    targetY: number,
    pressure: number,
    paperMode: PAPER_TEXTURE,
    frictionPercent: number
  ): Vector2d {
    const f = clamp(frictionPercent, 0, 100) / 100
    if (f <= 0.001 || !this.initialized) {
      this.virtualX = targetX
      this.virtualY = targetY
      this.initialized = true
      this.travelDist = 0
      return { x: targetX, y: targetY }
    }

    const profile = PAPER_PROFILES[paperMode]
    const dx = targetX - this.virtualX
    const dy = targetY - this.virtualY
    const dist = Math.hypot(dx, dy)
    if (dist < 1e-5) {
      return { x: this.virtualX, y: this.virtualY }
    }

    // 1. Subtle static friction anchor over the first ~2px of motion (prevents initial slip)
    const staticFactor = this.travelDist < 2.2 ? 0.55 : 1.0
    this.travelDist += dist

    // 2. Pressure-coupled kinetic drag:
    // Higher pressure + rougher paper = stronger resistance; light upstrokes remain nimble.
    const effectiveFriction = f * (0.35 + profile.roughness * 0.65)
    const pressureResistance = 0.25 + clamp(pressure, 0, 1) * 0.75
    const follow = clamp(1 - effectiveFriction * pressureResistance * 0.58, 0.28, 1) * staticFactor

    this.virtualX += dx * follow
    this.virtualY += dy * follow

    return { x: this.virtualX, y: this.virtualY }
  }
}
