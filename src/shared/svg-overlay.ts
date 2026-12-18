import { BRUSH_MODE } from './constants'

export interface CursorAppearance {
  radius?: number
  color?: string
  isEraser?: boolean
  brushMode?: BRUSH_MODE
  visible?: boolean
}

/**
 * GPU-accelerated cursor overlay.
 * Bypasses Vue reactivity and SVG attribute thrashing by using CSS `transform: translate3d()`
 * scheduled inside `requestAnimationFrame` for silky 200Hz Wacom tracking.
 *
 * Features a high-contrast double-ring (visible on both dark chalkboard and white paper, even with black ink)
 * and angled nib previews for Calligraphy, Square, and Highlighter brushes.
 */
export default class SVGOverlay {
  private readonly rootElement: HTMLDivElement
  private readonly outerRing: HTMLDivElement
  private readonly innerDot: HTMLDivElement

  private targetX = 0
  private targetY = 0
  private halfW = 4
  private halfH = 4
  private rotationDeg = 0
  private brushMode: BRUSH_MODE = BRUSH_MODE.Circle
  private isEraser = false
  private baseRadius = 4
  private visible = false
  private rafId: number | null = null
  private dirtyPosition = false

  constructor () {
    this.rootElement = document.createElement('div')
    Object.assign(this.rootElement.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
      pointerEvents: 'none',
      userSelect: 'none',
      overflow: 'hidden',
      zIndex: '5'
    })

    this.outerRing = document.createElement('div')
    Object.assign(this.outerRing.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      borderRadius: '50%',
      border: '1.5px solid rgba(255, 255, 255, 0.92)',
      boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.72), inset 0 0 0 1px rgba(0, 0, 0, 0.55)',
      boxSizing: 'border-box',
      willChange: 'transform',
      opacity: '0',
      pointerEvents: 'none'
    })

    this.innerDot = document.createElement('div')
    Object.assign(this.innerDot.style, {
      position: 'absolute',
      top: '50%',
      left: '50%',
      width: '3px',
      height: '3px',
      marginTop: '-1.5px',
      marginLeft: '-1.5px',
      borderRadius: '50%',
      backgroundColor: 'rgba(255, 255, 255, 0.95)',
      boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.65)'
    })

    this.outerRing.appendChild(this.innerDot)
    this.rootElement.appendChild(this.outerRing)
    this.updateAppearance({
      radius: 4,
      color: 'rgba(255, 0, 0, 1)',
      isEraser: false,
      brushMode: BRUSH_MODE.Circle,
      visible: false
    })
  }

  getRootElement (): HTMLDivElement {
    return this.rootElement
  }

  moveTo (screenX: number, screenY: number): void {
    this.targetX = screenX
    this.targetY = screenY
    if (!this.visible) {
      // Position synchronously before showing so the cursor never flashes at (0, 0)
      this.applyTransform()
      this.visible = true
      this.outerRing.style.opacity = '1'
      this.dirtyPosition = false
      return
    }
    this.dirtyPosition = true
    if (this.rafId === null) {
      this.rafId = window.requestAnimationFrame(this.flushPosition)
    }
  }

  private applyTransform (): void {
    const x = this.targetX - this.halfW
    const y = this.targetY - this.halfH
    if (this.rotationDeg !== 0) {
      this.outerRing.style.transform = `translate3d(${x}px, ${y}px, 0) rotate(${this.rotationDeg}deg)`
    } else {
      this.outerRing.style.transform = `translate3d(${x}px, ${y}px, 0)`
    }
  }

  private flushPosition = (): void => {
    this.rafId = null
    if (!this.dirtyPosition) return
    this.dirtyPosition = false
    this.applyTransform()
  }

  hide (): void {
    if (!this.visible) return
    this.visible = false
    this.outerRing.style.opacity = '0'
  }

  private syncShape (): void {
    const r = this.baseRadius
    if (!this.isEraser && this.brushMode === BRUSH_MODE.Calligraphy) {
      this.halfW = Math.max(3, r * 1.45)
      this.halfH = Math.max(2, r * 0.36)
      this.rotationDeg = -42
      this.outerRing.style.borderRadius = '50%'
    } else if (!this.isEraser && this.brushMode === BRUSH_MODE.Square) {
      this.halfW = Math.max(3, r * 1.35)
      this.halfH = Math.max(2, r * 0.55)
      this.rotationDeg = 12
      this.outerRing.style.borderRadius = '2px'
    } else if (!this.isEraser && this.brushMode === BRUSH_MODE.Highlighter) {
      this.halfW = Math.max(2.5, r * 0.55)
      this.halfH = Math.max(5, r * 2.4)
      this.rotationDeg = -22
      this.outerRing.style.borderRadius = '2px'
    } else if (!this.isEraser && this.brushMode === BRUSH_MODE.Crayon) {
      this.halfW = Math.max(3, r * 1.05)
      this.halfH = Math.max(3, r * 1.05)
      this.rotationDeg = 0
      this.outerRing.style.borderRadius = '50%'
    } else if (!this.isEraser && this.brushMode === BRUSH_MODE.Watercolor) {
      this.halfW = Math.max(3, r * 1.15)
      this.halfH = Math.max(3, r * 1.15)
      this.rotationDeg = 0
      this.outerRing.style.borderRadius = '50%'
    } else {
      this.halfW = r
      this.halfH = r
      this.rotationDeg = 0
      this.outerRing.style.borderRadius = '50%'
    }

    this.outerRing.style.width = `${this.halfW * 2}px`
    this.outerRing.style.height = `${this.halfH * 2}px`
    if (this.visible) {
      this.applyTransform()
    }
  }

  updateAppearance (opts: CursorAppearance): void {
    let shapeDirty = false
    if (opts.radius !== undefined) {
      this.baseRadius = Math.max(2, opts.radius)
      shapeDirty = true
    }
    if (opts.brushMode !== undefined && opts.brushMode !== this.brushMode) {
      this.brushMode = opts.brushMode
      shapeDirty = true
    }
    if (opts.isEraser !== undefined) {
      if (opts.isEraser !== this.isEraser) {
        this.isEraser = opts.isEraser
        shapeDirty = true
      }
      this.outerRing.style.borderStyle = opts.isEraser ? 'dashed' : 'solid'
      this.outerRing.style.borderColor = 'rgba(255, 255, 255, 0.94)'
    }

    if (opts.color !== undefined && !this.isEraser) {
      // Keep outer ring high-contrast white/black; tint the center dot with the active ink color
      this.innerDot.style.backgroundColor = opts.color
    } else if (this.isEraser) {
      this.innerDot.style.backgroundColor = 'rgba(255, 255, 255, 0.95)'
    }

    if (shapeDirty) {
      this.syncShape()
    }

    if (opts.visible !== undefined) {
      this.visible = opts.visible
      this.outerRing.style.opacity = opts.visible ? '1' : '0'
    }
  }

  destroy (): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.rootElement.remove()
  }
}
