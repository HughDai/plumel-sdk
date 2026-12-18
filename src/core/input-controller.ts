import {
  PAPER_TEXTURE,
  PEN_MODE,
  POINTER_TYPE
} from '../shared/constants'
import type { StrokeConfig, StrokeData } from '../shared/types'
import SVGOverlay from '../shared/svg-overlay'
import { throttle } from '../shared/utils'
import type { CanvasEngine } from './canvas-engine'
import {
  isStylusTailEraser,
  MinDistanceFilter,
  normalizePointerSample,
  PointStabilizer,
  VelocityPressureSimulator
} from './input-filter'
import { PaperFrictionFilter } from './paper-friction'
import type { WritingSoundEngine } from './sound-engine'

const PEN_COOLDOWN_MS = 1500
const MIN_SCREEN_SAMPLE_DIST = 1.8

export interface InputControllerOptions {
  getStrokeConfig: () => StrokeConfig
  getStabilizer?: () => number
  getPressureDeadzone?: () => number
  getSimulateMousePressure?: () => boolean
  getPaperTexture?: () => PAPER_TEXTURE
  getPaperFriction?: () => number
  enableZoomPan?: boolean
  enableTouchGestures?: boolean
  enableTailEraser?: boolean
  enableCursorOverlay?: boolean
  soundEngine?: WritingSoundEngine | null
  isBlocked?: () => boolean
  onStrokeStart?: () => void
  onStrokeEnd?: (stroke: StrokeData | null) => void
  onViewportChange?: () => void
  onPointerTypeChange?: (type: 'pen' | 'mouse' | 'touch') => void
}

/**
 * Framework-agnostic pointer, stylus, palm-rejection, wheel/pinch zoom & pan controller.
 * Wires browser PointerEvents + input filters + optional cursor overlay into CanvasEngine.
 */
export class InputController {
  private readonly container: HTMLElement
  private readonly engine: CanvasEngine
  private readonly opts: InputControllerOptions
  private readonly stabilizer = new PointStabilizer()
  private readonly paperFriction = new PaperFrictionFilter()
  private readonly minDistFilter = new MinDistanceFilter()
  private readonly velocitySim = new VelocityPressureSimulator()
  private readonly overlay: SVGOverlay | null

  private isDrawing = false
  private activePointerId: number | null = null
  private lastPenActivityAt = 0
  private lastPointerType: 'pen' | 'mouse' | 'touch' | '' = ''
  private penDownPending = false
  private pendingTailEraser = false
  private tailEraserActive = false
  private spacePanHeld = false
  private isPanning = false
  private panPointerId: number | null = null
  private panLastClientX = 0
  private panLastClientY = 0

  private readonly activeTouchPoints = new Map<number, { x: number; y: number }>()
  private isTwoFingerGesturing = false
  private lastTwoFingerCenterX = 0
  private lastTwoFingerCenterY = 0
  private lastTwoFingerDist = 0

  private resizeObserver: ResizeObserver | null = null
  private destroyed = false

  private readonly handleResize = throttle(() => {
    if (this.destroyed) return
    const w = this.container.clientWidth || window.innerWidth
    const h = this.container.clientHeight || window.innerHeight
    if (w > 0 && h > 0) {
      this.engine.resize(w, h)
      this.syncCursorAppearance()
      this.opts.onViewportChange?.()
    }
  }, 120)

  constructor (container: HTMLElement, engine: CanvasEngine, opts: InputControllerOptions) {
    this.container = container
    this.engine = engine
    this.opts = opts

    if (opts.enableCursorOverlay !== false) {
      this.overlay = new SVGOverlay()
      this.container.appendChild(this.overlay.getRootElement())
      this.syncCursorAppearance()
    } else {
      this.overlay = null
    }

    this.attach()
  }

  syncCursorAppearance (): void {
    if (!this.overlay) return
    const cfg = this.opts.getStrokeConfig()
    const scale = this.engine.getViewport().scale
    const isEraser = this.tailEraserActive || cfg.penMode === PEN_MODE.Eraser
    this.overlay.updateAppearance({
      radius: Math.max(2, (cfg.size * scale) / 2),
      color: cfg.color,
      isEraser,
      brushMode: cfg.brushMode
    })
  }

  private attach (): void {
    const el = this.container
    el.addEventListener('touchstart', this.onTouchBlock, { passive: false })
    el.addEventListener('touchmove', this.onTouchBlock, { passive: false })
    el.addEventListener('pointerdown', this.onPointerDown)
    el.addEventListener('pointermove', this.onPointerMove)
    el.addEventListener('pointerleave', this.onPointerLeave)
    el.addEventListener('contextmenu', this.onContextMenu)
    el.addEventListener('wheel', this.onWheel, { passive: false })
    el.addEventListener('gesturestart', this.onGestureBlock, { passive: false })
    el.addEventListener('gesturechange', this.onGestureBlock, { passive: false })

    window.addEventListener('pointerup', this.onWindowPointerUp, { capture: true })
    window.addEventListener('pointercancel', this.onWindowPointerUp, { capture: true })
    window.addEventListener('keydown', this.onKeyDown)
    window.addEventListener('keyup', this.onKeyUp)
    window.addEventListener('blur', this.onWindowBlur)
    window.addEventListener('resize', this.handleResize)

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize())
      this.resizeObserver.observe(el)
    }
  }

  private isPenActiveRecently (): boolean {
    return performance.now() - this.lastPenActivityAt < PEN_COOLDOWN_MS
  }

  private isEventInsideContainer (e: PointerEvent): boolean {
    const rect = this.container.getBoundingClientRect()
    return (
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom
    )
  }

  private setPointerType (type: string): void {
    if (type !== 'pen' && type !== 'mouse' && type !== 'touch') return
    if (type === this.lastPointerType) return
    this.lastPointerType = type
    this.opts.onPointerTypeChange?.(type)
  }

  private applySample (
    worldPos: { x: number; y: number },
    e: PointerEvent,
    isEraser: boolean,
    isStart: boolean
  ) {
    const sample = normalizePointerSample({
      worldPos,
      event: e,
      isEraser,
      simulateMousePressure: this.opts.getSimulateMousePressure?.() ?? true,
      velocitySim: this.velocitySim,
      stabilizer: this.stabilizer,
      stabilizerStrength: this.opts.getStabilizer?.() ?? 0,
      isStart
    })

    const friction = this.opts.getPaperFriction?.() ?? 0
    if (!isEraser && friction > 0) {
      const dragged = this.paperFriction.apply(
        sample.x,
        sample.y,
        sample.pressure,
        this.opts.getPaperTexture?.() ?? PAPER_TEXTURE.Notebook,
        friction
      )
      sample.x = dragged.x
      sample.y = dragged.y
    }
    return sample
  }

  private startStroke (e: PointerEvent, tailEraser: boolean): void {
    this.activePointerId = e.pointerId
    this.isDrawing = true
    this.penDownPending = false
    this.pendingTailEraser = false
    this.tailEraserActive = tailEraser
    this.syncCursorAppearance()

    this.stabilizer.reset()
    this.paperFriction.reset()
    this.minDistFilter.reset()
    this.velocitySim.reset()

    const screenPos = this.engine.clientToScreen(e.clientX, e.clientY)
    this.overlay?.moveTo(screenPos.x, screenPos.y)

    const cfg = this.opts.getStrokeConfig()
    const effectivePenMode = tailEraser ? PEN_MODE.Eraser : cfg.penMode
    const worldPos = this.engine.clientToWorld(e.clientX, e.clientY)
    const sample = this.applySample(worldPos, e, effectivePenMode === PEN_MODE.Eraser, true)

    if (effectivePenMode !== PEN_MODE.Eraser) {
      this.opts.soundEngine?.unlock()
    }

    this.engine.beginStroke(sample, {
      ...cfg,
      penMode: effectivePenMode
    })
    this.opts.onStrokeStart?.()
  }

  endCurrentStroke (commit = true): void {
    this.penDownPending = false
    this.pendingTailEraser = false
    if (!this.isDrawing) return
    this.isDrawing = false
    this.activePointerId = null
    this.opts.soundEngine?.stop()
    if (this.tailEraserActive) {
      this.tailEraserActive = false
      this.syncCursorAppearance()
    }
    if (commit) {
      const stroke = this.engine.endStroke()
      this.opts.onStrokeEnd?.(stroke)
    } else {
      this.engine.cancelLiveStroke()
      this.opts.onStrokeEnd?.(null)
    }
  }

  private readonly onTouchBlock = (e: TouchEvent): void => {
    e.preventDefault()
  }

  private readonly onContextMenu = (e: MouseEvent): void => {
    e.preventDefault()
  }

  private readonly onGestureBlock = (e: Event): void => {
    e.preventDefault()
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (this.opts.isBlocked?.()) return
    if (e.pointerType === POINTER_TYPE.Pen) {
      this.lastPenActivityAt = performance.now()
    }
    this.setPointerType(e.pointerType)

    if (e.pointerType === POINTER_TYPE.Touch && this.opts.enableTouchGestures !== false) {
      this.activeTouchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (this.activeTouchPoints.size >= 2) {
        if (this.isDrawing) this.endCurrentStroke(false)
        this.isTwoFingerGesturing = true
        const pts = Array.from(this.activeTouchPoints.values())
        this.lastTwoFingerCenterX = (pts[0].x + pts[1].x) / 2
        this.lastTwoFingerCenterY = (pts[0].y + pts[1].y) / 2
        this.lastTwoFingerDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
        return
      }
      if (this.isPenActiveRecently()) return
    }

    if (this.opts.enableZoomPan !== false && (this.spacePanHeld || e.button === 1)) {
      this.isPanning = true
      this.panPointerId = e.pointerId
      this.panLastClientX = e.clientX
      this.panLastClientY = e.clientY
      this.overlay?.hide()
      try { this.container.setPointerCapture(e.pointerId) } catch { /* noop */ }
      return
    }

    if (e.button !== 0 && e.button !== 5) return
    if (!this.engine.isClientPointInPaper(e.clientX, e.clientY)) return

    const tailEraser = this.opts.enableTailEraser !== false && isStylusTailEraser(e)
    const deadzone = this.opts.getPressureDeadzone?.() ?? 0
    if (e.pointerType === POINTER_TYPE.Pen && deadzone > 0 && e.pressure < deadzone / 100) {
      this.penDownPending = true
      this.pendingTailEraser = tailEraser
      this.activePointerId = e.pointerId
      return
    }

    try { this.container.setPointerCapture(e.pointerId) } catch { /* noop */ }
    this.startStroke(e, tailEraser)
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (this.opts.isBlocked?.()) return
    if (e.pointerType === POINTER_TYPE.Pen) {
      this.lastPenActivityAt = performance.now()
    }
    this.setPointerType(e.pointerType)

    if (e.pointerType === POINTER_TYPE.Touch && this.activeTouchPoints.has(e.pointerId)) {
      this.activeTouchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (this.isTwoFingerGesturing && this.activeTouchPoints.size >= 2 && this.opts.enableZoomPan !== false) {
        const pts = Array.from(this.activeTouchPoints.values())
        const cx = (pts[0].x + pts[1].x) / 2
        const cy = (pts[0].y + pts[1].y) / 2
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
        const dx = cx - this.lastTwoFingerCenterX
        const dy = cy - this.lastTwoFingerCenterY
        const zoomFactor = this.lastTwoFingerDist > 10 && dist > 10 ? dist / this.lastTwoFingerDist : 1
        const anchor = this.engine.clientToScreen(cx, cy)
        this.engine.transformViewportBy(dx, dy, zoomFactor, anchor.x, anchor.y)
        this.lastTwoFingerCenterX = cx
        this.lastTwoFingerCenterY = cy
        this.lastTwoFingerDist = dist
        this.syncCursorAppearance()
        this.opts.onViewportChange?.()
        return
      }
    }

    if (this.isPanning && e.pointerId === this.panPointerId) {
      const dx = e.clientX - this.panLastClientX
      const dy = e.clientY - this.panLastClientY
      this.panLastClientX = e.clientX
      this.panLastClientY = e.clientY
      this.engine.panBy(dx, dy)
      this.opts.onViewportChange?.()
      return
    }

    if (this.overlay && !this.spacePanHeld && !this.isPanning) {
      if (this.isEventInsideContainer(e) && this.engine.isClientPointInPaper(e.clientX, e.clientY)) {
        const screenPos = this.engine.clientToScreen(e.clientX, e.clientY)
        this.overlay.moveTo(screenPos.x, screenPos.y)
      } else {
        this.overlay.hide()
      }
    }

    if (this.penDownPending && e.pointerId === this.activePointerId) {
      const deadzone = this.opts.getPressureDeadzone?.() ?? 0
      if (e.pressure >= deadzone / 100) {
        this.startStroke(e, this.pendingTailEraser)
      }
      return
    }

    if (!this.isDrawing || e.pointerId !== this.activePointerId) return

    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e]
    const list = events.length > 0 ? events : [e]
    const cfg = this.opts.getStrokeConfig()
    const isEraser = this.tailEraserActive || cfg.penMode === PEN_MODE.Eraser
    const scale = this.engine.getViewport().scale
    const minWorldDist = MIN_SCREEN_SAMPLE_DIST / Math.max(0.25, scale)

    const samples = []
    for (const ev of list) {
      const worldPos = this.engine.clientToWorld(ev.clientX, ev.clientY)
      if (!this.minDistFilter.accept(worldPos.x, worldPos.y, minWorldDist)) continue
      samples.push(this.applySample(worldPos, ev, isEraser, false))
    }
    if (samples.length > 0) {
      this.engine.appendPoints(samples)
    }
  }

  private readonly onWindowPointerUp = (e: PointerEvent): void => {
    if (e.pointerType === POINTER_TYPE.Touch) {
      this.activeTouchPoints.delete(e.pointerId)
      if (this.activeTouchPoints.size < 2) {
        this.isTwoFingerGesturing = false
      }
    }
    if (this.isPanning && e.pointerId === this.panPointerId) {
      this.isPanning = false
      this.panPointerId = null
      try { this.container.releasePointerCapture(e.pointerId) } catch { /* noop */ }
      return
    }
    if (e.pointerId === this.activePointerId) {
      try { this.container.releasePointerCapture(e.pointerId) } catch { /* noop */ }
      this.endCurrentStroke(true)
    }
  }

  private readonly onPointerLeave = (): void => {
    this.overlay?.hide()
  }

  private readonly onWheel = (e: WheelEvent): void => {
    if (this.opts.enableZoomPan === false || this.opts.isBlocked?.()) return
    e.preventDefault()
    const screenPos = this.engine.clientToScreen(e.clientX, e.clientY)
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * 0.004)
      this.engine.zoomAtScreenPoint(factor, screenPos.x, screenPos.y)
    } else {
      this.engine.panBy(-e.deltaX, -e.deltaY)
    }
    this.syncCursorAppearance()
    this.opts.onViewportChange?.()
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (this.opts.enableZoomPan === false || this.opts.isBlocked?.()) return
    if (e.code === 'Space' && !this.isDrawing && !e.repeat) {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      this.spacePanHeld = true
      this.overlay?.hide()
    }
  }

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (e.code === 'Space') {
      this.spacePanHeld = false
      this.isPanning = false
      this.panPointerId = null
    }
  }

  private readonly onWindowBlur = (): void => {
    this.spacePanHeld = false
    this.isPanning = false
    this.panPointerId = null
    this.activeTouchPoints.clear()
    this.isTwoFingerGesturing = false
    this.endCurrentStroke(true)
    this.overlay?.hide()
  }

  destroy (): void {
    if (this.destroyed) return
    this.destroyed = true
    this.endCurrentStroke(false)
    this.handleResize.cancel()
    this.resizeObserver?.disconnect()
    this.resizeObserver = null

    const el = this.container
    el.removeEventListener('touchstart', this.onTouchBlock)
    el.removeEventListener('touchmove', this.onTouchBlock)
    el.removeEventListener('pointerdown', this.onPointerDown)
    el.removeEventListener('pointermove', this.onPointerMove)
    el.removeEventListener('pointerleave', this.onPointerLeave)
    el.removeEventListener('contextmenu', this.onContextMenu)
    el.removeEventListener('wheel', this.onWheel)
    el.removeEventListener('gesturestart', this.onGestureBlock)
    el.removeEventListener('gesturechange', this.onGestureBlock)

    window.removeEventListener('pointerup', this.onWindowPointerUp, { capture: true })
    window.removeEventListener('pointercancel', this.onWindowPointerUp, { capture: true })
    window.removeEventListener('keydown', this.onKeyDown)
    window.removeEventListener('keyup', this.onKeyUp)
    window.removeEventListener('blur', this.onWindowBlur)
    window.removeEventListener('resize', this.handleResize)

    this.overlay?.destroy()
  }
}
