import { CANVAS_ASPECT, EXPORT_ASPECT, GUIDELINE_MODE, PAPER_TEXTURE, PEN_MODE } from '../shared/constants'
import { STROKE_POINT_STRIDE, type BBox, type CanvasImageItem, type DrawingDocument, type PressurePoint, type StrokeConfig, type StrokeData, type Vector2d } from '../shared/types'
import { mergeBBoxes, StrokeBuilder } from './stroke'
import { BrushRenderer, brushTextureCache } from './brush-engine'
import { computeImageBBox, drawCanvasImageItem } from './canvas-image'
import {
  computeExportFraming,
  computePaperFitViewport,
  detectCanvasAspectFromSize,
  getCanvasPresetSize,
  type PaperSize
} from './canvas-framing'
import { renderGuidelines } from './guidelines'
import { renderPaperTexture } from './paper-texture'
import { drawExportWatermark, ensureWatermarkReady, isDarkBackground, type WatermarkOptions } from './watermark'
import { CommandHistory, DEFAULT_MAX_HISTORY_STEPS, type HistoryCommand } from './history'
import { parseColorToRGBA, rgbaToCss } from './color'
import { clamp } from '../shared/utils'

export interface CanvasInkColorStat {
  color: string
  count: number
}

function isSameRgba (a: string, b: string): boolean {
  const ca = parseColorToRGBA(a)
  const cb = parseColorToRGBA(b)
  return ca.r === cb.r && ca.g === cb.g && ca.b === cb.b && Math.abs(ca.a - cb.a) < 0.02
}

export interface ViewportTransform {
  scale: number
  offsetX: number
  offsetY: number
}

export interface ReferenceImageState {
  image: HTMLImageElement | null
  opacity: number // 0.05..1
  scale: number // 0.2..3
  visible: boolean
}

/**
 * Multi-layer 2D drawing engine:
 * - z0: paperCanvas  (procedural seamless paper grain)
 * - z1: refCanvas    (optional tracing/reference image layer, never exported in PNG)
 * - z2: guideCanvas  (viewport-aware calligraphy guidelines, never exported in PNG)
 * - z3: staticCanvas (committed ink strokes)
 * - z4: activeCanvas (live stroke overlay — zero alpha overlap darkening)
 *
 * Offscreen `baseCanvas` caches strokes older than the 15-step undo window so Undo/Travel
 * replays <= 15 commands (< 2ms, pixel-exact) and Redo is O(1) incremental draw.
 */
export class CanvasEngine {
  readonly history: CommandHistory
  private readonly container: HTMLElement
  private readonly wrapper: HTMLDivElement
  private readonly contentClipEl: HTMLDivElement
  private readonly paperCanvas: HTMLCanvasElement
  private readonly paperCtx: CanvasRenderingContext2D
  private readonly refCanvas: HTMLCanvasElement
  private readonly refCtx: CanvasRenderingContext2D
  private readonly underImageCanvas: HTMLCanvasElement
  private readonly underImageCtx: CanvasRenderingContext2D
  private readonly guideCanvas: HTMLCanvasElement
  private readonly guideCtx: CanvasRenderingContext2D
  private readonly staticCanvas: HTMLCanvasElement
  private readonly staticCtx: CanvasRenderingContext2D
  private readonly activeCanvas: HTMLCanvasElement
  private readonly activeCtx: CanvasRenderingContext2D
  private readonly overImageCanvas: HTMLCanvasElement
  private readonly overImageCtx: CanvasRenderingContext2D
  private readonly baseCanvas: HTMLCanvasElement
  private readonly baseCtx: CanvasRenderingContext2D
  private readonly tempCanvas: HTMLCanvasElement
  private readonly tempCtx: CanvasRenderingContext2D
  private readonly renderer: BrushRenderer
  private readonly unsubBake: () => void

  private pixelRatio: number
  private width = 0
  private height = 0
  private wrapperLeft = 0
  private wrapperTop = 0
  private paperRect: PaperSize | null = null
  private paperFitMode: 'contain' | 'width' = 'contain'
  private bgColor: string
  private watermark: WatermarkOptions | false | undefined = undefined
  private paperTexture: PAPER_TEXTURE = PAPER_TEXTURE.Notebook
  private paperFriction = 35
  private guidelineMode: GUIDELINE_MODE = GUIDELINE_MODE.None
  private viewport: ViewportTransform = { scale: 1, offsetX: 0, offsetY: 0 }
  private refState: ReferenceImageState = {
    image: null,
    opacity: 0.35,
    scale: 1,
    visible: true
  }
  private images: CanvasImageItem[] = []
  private readonly imageBitmaps = new Map<string, HTMLImageElement>()

  private currentBuilder: StrokeBuilder | null = null
  private currentConfig: StrokeConfig
  private isLiveDrawing = false
  private liveVectorDirty = false
  private liveVectorRafId: number | null = null
  private activeDirtyPx: [number, number, number, number] | null = null
  private baseDirty = false
  private replayCachedUpTo = -1
  private replayCacheCanvas: HTMLCanvasElement | null = null
  private replayCacheCtx: CanvasRenderingContext2D | null = null
  private dprMediaQuery: MediaQueryList | null = null
  private dprChangeHandler: (() => void) | null = null

  constructor (
    container: HTMLElement,
    initialConfig: StrokeConfig,
    bgColor: string,
    width: number,
    height: number,
    maxHistorySteps = DEFAULT_MAX_HISTORY_STEPS
  ) {
    this.container = container
    this.currentConfig = { ...initialConfig }
    this.bgColor = bgColor
    this.pixelRatio = this.computePixelRatio(width, height)
    this.history = new CommandHistory(bgColor, maxHistorySteps)
    this.renderer = new BrushRenderer(initialConfig)

    this.wrapper = document.createElement('div')
    Object.assign(this.wrapper.style, {
      position: 'relative',
      width: '100%',
      height: '100%',
      userSelect: 'none',
      touchAction: 'none',
      overflow: 'hidden'
    })
    this.wrapper.setAttribute('role', 'presentation')

    this.contentClipEl = document.createElement('div')
    Object.assign(this.contentClipEl.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
      pointerEvents: 'auto'
    })

    this.paperCanvas = this.createLayerCanvas(0)
    this.paperCanvas.style.pointerEvents = 'none'
    this.refCanvas = this.createLayerCanvas(1)
    this.refCanvas.style.pointerEvents = 'none'
    this.underImageCanvas = this.createLayerCanvas(2)
    this.underImageCanvas.style.pointerEvents = 'none'
    this.guideCanvas = this.createLayerCanvas(3)
    this.guideCanvas.style.pointerEvents = 'none'
    this.staticCanvas = this.createLayerCanvas(4)
    this.activeCanvas = this.createLayerCanvas(5)
    this.activeCanvas.style.pointerEvents = 'none'
    this.overImageCanvas = this.createLayerCanvas(6)
    this.overImageCanvas.style.pointerEvents = 'none'

    this.baseCanvas = document.createElement('canvas')
    this.tempCanvas = document.createElement('canvas')

    this.paperCtx = this.paperCanvas.getContext('2d') as CanvasRenderingContext2D
    this.refCtx = this.refCanvas.getContext('2d') as CanvasRenderingContext2D
    this.underImageCtx = this.underImageCanvas.getContext('2d') as CanvasRenderingContext2D
    this.guideCtx = this.guideCanvas.getContext('2d') as CanvasRenderingContext2D
    this.staticCtx = this.staticCanvas.getContext('2d') as CanvasRenderingContext2D
    this.activeCtx = this.activeCanvas.getContext('2d') as CanvasRenderingContext2D
    this.overImageCtx = this.overImageCanvas.getContext('2d') as CanvasRenderingContext2D
    this.baseCtx = this.baseCanvas.getContext('2d') as CanvasRenderingContext2D
    this.tempCtx = this.tempCanvas.getContext('2d') as CanvasRenderingContext2D

    this.wrapper.appendChild(this.paperCanvas)
    this.contentClipEl.appendChild(this.refCanvas)
    this.contentClipEl.appendChild(this.underImageCanvas)
    this.contentClipEl.appendChild(this.guideCanvas)
    this.contentClipEl.appendChild(this.staticCanvas)
    this.contentClipEl.appendChild(this.activeCanvas)
    this.contentClipEl.appendChild(this.overImageCanvas)
    this.wrapper.appendChild(this.contentClipEl)
    this.container.appendChild(this.wrapper)

    this.unsubBake = this.history.onBake((baked) => {
      this.applyBakedCommand(baked)
    })

    this.setBackgroundColor(bgColor, false)
    this.resize(width, height)
    this.watchDevicePixelRatio()
  }

  private computePixelRatio (width: number, height: number): number {
    const nativeDpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1
    // Minimum 2x backing store gives 2x SSAA anti-aliasing on 1x (1080p/non-Retina) displays,
    // while safely capping total canvas area so 4K monitors don't blow GPU memory.
    const desired = clamp(Math.max(2, nativeDpr), 2, 3)
    const w = Math.max(1, width)
    const h = Math.max(1, height)
    const maxByArea = Math.sqrt((4096 * 2560) / (w * h))
    const maxByEdge = 4096 / Math.max(w, h)
    const safeCap = Math.min(maxByArea, maxByEdge)
    return Math.max(1, Math.min(desired, Math.max(nativeDpr, safeCap)))
  }

  private watchDevicePixelRatio (): void {
    this.unwatchDevicePixelRatio()
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const currentDpr = window.devicePixelRatio || 1
    const mq = window.matchMedia(`(resolution: ${currentDpr}dppx)`)
    const handler = () => {
      if (this.width > 0 && this.height > 0) {
        this.resize(this.width, this.height)
      }
      this.watchDevicePixelRatio()
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler, { once: true })
    }
    this.dprMediaQuery = mq
    this.dprChangeHandler = handler
  }

  private unwatchDevicePixelRatio (): void {
    if (this.dprMediaQuery && this.dprChangeHandler) {
      if (typeof this.dprMediaQuery.removeEventListener === 'function') {
        this.dprMediaQuery.removeEventListener('change', this.dprChangeHandler)
      }
    }
    this.dprMediaQuery = null
    this.dprChangeHandler = null
  }

  private createLayerCanvas (zIndex: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas')
    Object.assign(canvas.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      padding: '0',
      margin: '0',
      border: '0',
      background: 'transparent',
      zIndex: String(zIndex)
    })
    return canvas
  }

  getSize (): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }

  getPaperSize (): PaperSize | null {
    return this.paperRect ? { ...this.paperRect } : null
  }

  getCanvasAspect (): CANVAS_ASPECT {
    if (!this.paperRect) return CANVAS_ASPECT.Free
    return detectCanvasAspectFromSize(this.paperRect.width, this.paperRect.height)
  }

  getPaperFitMode (): 'contain' | 'width' {
    return this.paperFitMode
  }

  getViewport (): ViewportTransform {
    return { ...this.viewport }
  }

  isDefaultViewport (): boolean {
    if (!this.paperRect) {
      return (
        Math.abs(this.viewport.scale - 1) < 0.005 &&
        Math.abs(this.viewport.offsetX) < 1 &&
        Math.abs(this.viewport.offsetY) < 1
      )
    }
    const ideal = computePaperFitViewport(
      this.paperRect.width,
      this.paperRect.height,
      this.width,
      this.height,
      'contain'
    )
    return (
      Math.abs(this.viewport.scale - ideal.scale) < 0.006 &&
      Math.abs(this.viewport.offsetX - ideal.offsetX) < 2 &&
      Math.abs(this.viewport.offsetY - ideal.offsetY) < 2
    )
  }

  getBackgroundColor (): string {
    return this.bgColor
  }

  getPaperTexture (): PAPER_TEXTURE {
    return this.paperTexture
  }

  getPaperFriction (): number {
    return this.paperFriction
  }

  getWatermark (): WatermarkOptions | false | undefined {
    return this.watermark
  }

  setWatermark (watermark: WatermarkOptions | false | undefined): void {
    this.watermark = watermark
  }

  setBrushConfig (config: StrokeConfig): void {
    this.currentConfig = { ...config }
    if (!this.isLiveDrawing) {
      this.renderer.setConfig(this.currentConfig)
    }
  }

  setPaperSettings (texture: PAPER_TEXTURE, friction: number): void {
    const textureChanged = this.paperTexture !== texture
    this.paperTexture = texture
    this.paperFriction = friction
    this.renderer.setPaperSettings(texture, friction)
    if (textureChanged) {
      this.redrawPaperTexture()
    }
  }

  setGuidelineMode (mode: GUIDELINE_MODE): void {
    if (this.guidelineMode === mode) return
    this.guidelineMode = mode
    this.redrawGuidelines()
  }

  // --- Canvas Images (Photos & Stamps — persisted and exported) ---

  getImages (): CanvasImageItem[] {
    return this.images.map(img => ({ ...img }))
  }

  getImageBitmap (src: string): HTMLImageElement | null {
    const bmp = this.imageBitmaps.get(src)
    return bmp && bmp.complete && bmp.naturalWidth > 0 ? bmp : null
  }

  private ensureImageBitmap (src: string): Promise<HTMLImageElement | null> {
    const existing = this.imageBitmaps.get(src)
    if (existing && existing.complete && existing.naturalWidth > 0) {
      return Promise.resolve(existing)
    }
    if (typeof Image === 'undefined') return Promise.resolve(null)
    return new Promise((resolve) => {
      const img = new Image()
      img.onload = () => {
        this.imageBitmaps.set(src, img)
        resolve(img)
      }
      img.onerror = () => resolve(null)
      img.src = src
    })
  }

  async ensureAllImageBitmaps (): Promise<void> {
    if (this.images.length === 0) return
    await Promise.all(this.images.map(item => this.ensureImageBitmap(item.src)))
  }

  async addImage (item: CanvasImageItem): Promise<void> {
    await this.ensureImageBitmap(item.src)
    this.images.push({ ...item })
    this.redrawImages()
  }

  updateImage (id: string, patch: Partial<Omit<CanvasImageItem, 'id' | 'src'>>): void {
    const idx = this.images.findIndex(i => i.id === id)
    if (idx === -1) return
    this.images[idx] = { ...this.images[idx], ...patch }
    this.redrawImages()
  }

  removeImage (id: string): void {
    const next = this.images.filter(i => i.id !== id)
    if (next.length === this.images.length) return
    this.images = next
    this.redrawImages()
  }

  clearImages (): void {
    if (this.images.length === 0) return
    this.images = []
    this.redrawImages()
  }

  private ensureOptionalLayer (canvas: HTMLCanvasElement, active: boolean): boolean {
    if (!active || this.width <= 0 || this.height <= 0) {
      if (canvas.width !== 0 || canvas.height !== 0) {
        canvas.width = 0
        canvas.height = 0
      }
      if (canvas.style.display !== 'none') {
        canvas.style.display = 'none'
      }
      return false
    }
    const pw = Math.round(this.width * this.pixelRatio)
    const ph = Math.round(this.height * this.pixelRatio)
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw
      canvas.height = ph
    }
    const cssW = `${this.width}px`
    const cssH = `${this.height}px`
    if (canvas.style.width !== cssW) canvas.style.width = cssW
    if (canvas.style.height !== cssH) canvas.style.height = cssH
    if (canvas.style.display !== '') {
      canvas.style.display = ''
    }
    return true
  }

  private refreshWrapperOffset (): void {
    const rect = this.wrapper.getBoundingClientRect()
    this.wrapperLeft = rect.left
    this.wrapperTop = rect.top
  }

  redrawImages (): void {
    const hasUnder = this.images.some(i => i.placement === 'under')
    const hasOver = this.images.some(i => i.placement === 'over')
    const underReady = this.ensureOptionalLayer(this.underImageCanvas, hasUnder)
    const overReady = this.ensureOptionalLayer(this.overImageCanvas, hasOver)
    if (!underReady && !overReady) return

    if (underReady) {
      this.clearCanvasRaw(this.underImageCtx, this.underImageCanvas)
      this.applyTransform(this.underImageCtx)
    }
    if (overReady) {
      this.clearCanvasRaw(this.overImageCtx, this.overImageCanvas)
      this.applyTransform(this.overImageCtx)
    }
    for (const item of this.images) {
      const bmp = this.getImageBitmap(item.src)
      if (!bmp) continue
      if (item.placement === 'over' && overReady) {
        drawCanvasImageItem(this.overImageCtx, item, bmp)
      } else if (item.placement === 'under' && underReady) {
        drawCanvasImageItem(this.underImageCtx, item, bmp)
      }
    }
  }

  // --- Tracing / Reference Image Layer ---

  setReferenceImage (image: HTMLImageElement | null, opts?: Partial<Omit<ReferenceImageState, 'image'>>): void {
    this.refState = {
      image,
      opacity: opts?.opacity ?? this.refState.opacity,
      scale: opts?.scale ?? this.refState.scale,
      visible: opts?.visible ?? true
    }
    this.redrawReferenceImage()
  }

  updateReferenceImage (opts: Partial<Omit<ReferenceImageState, 'image'>>): void {
    if (opts.opacity !== undefined) this.refState.opacity = clamp(opts.opacity, 0.05, 1)
    if (opts.scale !== undefined) this.refState.scale = clamp(opts.scale, 0.2, 3)
    if (opts.visible !== undefined) this.refState.visible = opts.visible
    this.redrawReferenceImage()
  }

  private redrawReferenceImage (): void {
    const { image, opacity, scale, visible } = this.refState
    if (!this.ensureOptionalLayer(this.refCanvas, Boolean(image && visible))) return
    this.clearCanvasRaw(this.refCtx, this.refCanvas)
    if (!image) return

    this.refCtx.save()
    this.applyTransform(this.refCtx)
    this.refCtx.globalAlpha = opacity

    // Fit naturally within 75% of paper (or canvas) dimensions, then apply user scale
    const targetW = this.paperRect ? this.paperRect.width : this.width
    const targetH = this.paperRect ? this.paperRect.height : this.height
    const maxW = targetW * 0.75
    const maxH = targetH * 0.75
    const baseScale = Math.min(maxW / Math.max(1, image.naturalWidth), maxH / Math.max(1, image.naturalHeight), 1)
    const drawW = image.naturalWidth * baseScale * scale
    const drawH = image.naturalHeight * baseScale * scale
    const drawX = (targetW - drawW) / 2
    const drawY = (targetH - drawH) / 2

    this.refCtx.drawImage(image, drawX, drawY, drawW, drawH)
    this.refCtx.restore()
  }

  private syncWrapperBackdrop (): void {
    this.wrapper.style.backgroundColor = this.paperRect ? '#0b110f' : this.bgColor
  }

  private syncPaperClip (): void {
    if (!this.paperRect) {
      if (this.contentClipEl.style.clipPath !== '') {
        this.contentClipEl.style.clipPath = ''
      }
      return
    }
    const sx = this.viewport.offsetX
    const sy = this.viewport.offsetY
    const sw = this.paperRect.width * this.viewport.scale
    const sh = this.paperRect.height * this.viewport.scale
    const top = Math.max(0, sy)
    const left = Math.max(0, sx)
    const right = Math.max(0, this.width - (sx + sw))
    const bottom = Math.max(0, this.height - (sy + sh))
    this.contentClipEl.style.clipPath = `inset(${top.toFixed(2)}px ${right.toFixed(2)}px ${bottom.toFixed(2)}px ${left.toFixed(2)}px)`
  }

  private redrawPaperTexture (): void {
    const needsPaperCanvas = this.paperRect !== null || this.paperTexture !== PAPER_TEXTURE.Smooth
    if (!this.ensureOptionalLayer(this.paperCanvas, needsPaperCanvas)) return
    if (!this.paperRect) {
      renderPaperTexture(
        this.paperCtx,
        this.paperTexture,
        this.width,
        this.height,
        this.pixelRatio,
        this.viewport,
        this.bgColor
      )
      return
    }

    const dpr = this.pixelRatio
    const sx = this.viewport.offsetX
    const sy = this.viewport.offsetY
    const sw = this.paperRect.width * this.viewport.scale
    const sh = this.paperRect.height * this.viewport.scale

    if (this.paperTexture !== PAPER_TEXTURE.Smooth) {
      renderPaperTexture(
        this.paperCtx,
        this.paperTexture,
        this.width,
        this.height,
        dpr,
        this.viewport,
        this.bgColor
      )
      // Mask procedural texture strictly inside the paper bounds
      this.paperCtx.save()
      this.paperCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      this.paperCtx.globalCompositeOperation = 'destination-in'
      this.paperCtx.fillStyle = '#000000'
      this.paperCtx.fillRect(sx, sy, sw, sh)
      this.paperCtx.restore()
    } else {
      this.clearCanvasRaw(this.paperCtx, this.paperCanvas)
    }

    // Paint solid paper body + soft atelier drop shadow underneath the texture
    this.paperCtx.save()
    this.paperCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.paperCtx.globalCompositeOperation = 'destination-over'
    this.paperCtx.shadowColor = 'rgba(0, 0, 0, 0.56)'
    this.paperCtx.shadowBlur = 36
    this.paperCtx.shadowOffsetX = 0
    this.paperCtx.shadowOffsetY = 12
    this.paperCtx.fillStyle = this.bgColor
    this.paperCtx.fillRect(sx, sy, sw, sh)
    this.paperCtx.restore()

    // Subtle crisp paper perimeter hairline
    this.paperCtx.save()
    this.paperCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.paperCtx.strokeStyle = isDarkBackground(this.bgColor)
      ? 'rgba(242, 238, 230, 0.16)'
      : 'rgba(12, 18, 16, 0.14)'
    this.paperCtx.lineWidth = 1
    this.paperCtx.strokeRect(sx + 0.5, sy + 0.5, Math.max(0, sw - 1), Math.max(0, sh - 1))
    this.paperCtx.restore()
  }

  private redrawGuidelines (): void {
    if (!this.ensureOptionalLayer(this.guideCanvas, this.guidelineMode !== GUIDELINE_MODE.None)) return
    renderGuidelines(
      this.guideCtx,
      this.guidelineMode,
      this.width,
      this.height,
      this.pixelRatio,
      this.viewport,
      this.bgColor
    )
  }

  setBackgroundColor (color: string, recordHistory = false): void {
    if (recordHistory && color !== this.bgColor) {
      const from = this.bgColor
      this.bgColor = color
      this.syncWrapperBackdrop()
      this.redrawPaperTexture()
      this.redrawGuidelines()
      this.history.push({ type: 'changeBg', from, to: color })
      return
    }
    this.bgColor = color
    this.syncWrapperBackdrop()
    this.redrawPaperTexture()
    this.redrawGuidelines()
  }

  private applyTransform (ctx: CanvasRenderingContext2D): void {
    const dpr = this.pixelRatio
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.setTransform(
      dpr * this.viewport.scale,
      0,
      0,
      dpr * this.viewport.scale,
      dpr * this.viewport.offsetX,
      dpr * this.viewport.offsetY
    )
  }

  private applyAllTransforms (): void {
    this.applyTransform(this.staticCtx)
    this.applyTransform(this.activeCtx)
    this.applyTransform(this.baseCtx)
    this.applyTransform(this.tempCtx)
  }

  resize (width: number, height: number): void {
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    this.width = w
    this.height = h
    this.pixelRatio = this.computePixelRatio(w, h)

    const pw = Math.round(w * this.pixelRatio)
    const ph = Math.round(h * this.pixelRatio)

    // Only always-active drawing layers keep persistent backing stores;
    // paper/ref/underImage/guide/overImage allocate lazily only when non-empty.
    for (const c of [this.staticCanvas, this.activeCanvas]) {
      c.width = pw
      c.height = ph
      c.style.width = `${w}px`
      c.style.height = `${h}px`
    }
    this.baseCanvas.width = pw
    this.baseCanvas.height = ph
    this.tempCanvas.width = pw
    this.tempCanvas.height = ph

    this.refreshWrapperOffset()

    if (this.paperRect) {
      this.viewport = computePaperFitViewport(
        this.paperRect.width,
        this.paperRect.height,
        w,
        h,
        this.paperFitMode
      )
    }
    this.syncWrapperBackdrop()
    this.syncPaperClip()
    this.applyAllTransforms()
    this.redrawPaperTexture()
    this.redrawReferenceImage()
    this.redrawImages()
    this.redrawGuidelines()
    this.rebuildBaseAndStatic()
  }

  clientToWorld (clientX: number, clientY: number): Vector2d {
    const sx = clientX - this.wrapperLeft
    const sy = clientY - this.wrapperTop
    return {
      x: (sx - this.viewport.offsetX) / this.viewport.scale,
      y: (sy - this.viewport.offsetY) / this.viewport.scale
    }
  }

  clientToScreen (clientX: number, clientY: number): Vector2d {
    return {
      x: clientX - this.wrapperLeft,
      y: clientY - this.wrapperTop
    }
  }

  /**
   * Returns true if the given client coordinates fall within the writable paper bounds.
   * Always true in Fullscreen (Free) mode.
   */
  isClientPointInPaper (clientX: number, clientY: number): boolean {
    if (!this.paperRect) return true
    const pt = this.clientToWorld(clientX, clientY)
    return pt.x >= 0 && pt.x <= this.paperRect.width && pt.y >= 0 && pt.y <= this.paperRect.height
  }

  setViewport (next: Partial<ViewportTransform>): void {
    const scale = clamp(next.scale ?? this.viewport.scale, 0.2, 8)
    const offsetX = next.offsetX ?? this.viewport.offsetX
    const offsetY = next.offsetY ?? this.viewport.offsetY
    if (scale === this.viewport.scale && offsetX === this.viewport.offsetX && offsetY === this.viewport.offsetY) {
      return
    }
    this.viewport = { scale, offsetX, offsetY }
    this.syncPaperClip()
    this.applyAllTransforms()
    this.redrawPaperTexture()
    this.redrawReferenceImage()
    this.redrawImages()
    this.redrawGuidelines()
    this.rebuildBaseAndStatic()
  }

  zoomAtScreenPoint (factor: number, screenX: number, screenY: number): void {
    const nextScale = clamp(this.viewport.scale * factor, 0.2, 8)
    const ratio = nextScale / this.viewport.scale
    const nextOffsetX = screenX - (screenX - this.viewport.offsetX) * ratio
    const nextOffsetY = screenY - (screenY - this.viewport.offsetY) * ratio
    this.setViewport({ scale: nextScale, offsetX: nextOffsetX, offsetY: nextOffsetY })
  }

  panBy (dx: number, dy: number): void {
    this.setViewport({
      offsetX: this.viewport.offsetX + dx,
      offsetY: this.viewport.offsetY + dy
    })
  }

  /**
   * Applies simultaneous pan + pinch-zoom around a screen anchor point in a single redraw pass.
   */
  transformViewportBy (
    dx: number,
    dy: number,
    zoomFactor: number,
    screenX: number,
    screenY: number
  ): void {
    const pannedOffsetX = this.viewport.offsetX + dx
    const pannedOffsetY = this.viewport.offsetY + dy
    const nextScale = clamp(this.viewport.scale * zoomFactor, 0.2, 8)
    const ratio = nextScale / this.viewport.scale
    const nextOffsetX = screenX - (screenX - pannedOffsetX) * ratio
    const nextOffsetY = screenY - (screenY - pannedOffsetY) * ratio
    this.setViewport({
      scale: nextScale,
      offsetX: nextOffsetX,
      offsetY: nextOffsetY
    })
  }

  resetViewport (): void {
    if (this.paperRect) {
      this.fitPaperToViewport('contain')
      return
    }
    this.setViewport({ scale: 1, offsetX: 0, offsetY: 0 })
  }

  fitPaperToViewport (mode: 'contain' | 'width' = 'contain'): void {
    if (!this.paperRect) {
      this.resetViewport()
      return
    }
    this.paperFitMode = mode
    this.setViewport(
      computePaperFitViewport(
        this.paperRect.width,
        this.paperRect.height,
        this.width,
        this.height,
        mode
      )
    )
  }

  setCanvasAspect (aspect: CANVAS_ASPECT, fitMode: 'contain' | 'width' = 'contain'): void {
    const nextPaper = getCanvasPresetSize(aspect)
    const nextW = nextPaper ? nextPaper.width : this.width
    const nextH = nextPaper ? nextPaper.height : this.height
    const prevCx = this.paperRect ? this.paperRect.width / 2 : this.width / 2
    const prevCy = this.paperRect ? this.paperRect.height / 2 : this.height / 2

    // Keep strokes & images at their exact 1:1 size and center-align them to the new paper frame.
    // Never destructively downscale strokes when switching canvas ratios (lossless round-trip).
    const dx = nextW / 2 - prevCx
    const dy = nextH / 2 - prevCy
    if (dx !== 0 || dy !== 0) {
      if (this.history.hasVisibleStrokes) {
        this.history.translateAllStrokes(dx, dy)
      }
      for (const img of this.images) {
        img.x += dx
        img.y += dy
      }
    }

    this.paperRect = nextPaper
    this.paperFitMode = fitMode
    this.viewport = nextPaper
      ? computePaperFitViewport(nextPaper.width, nextPaper.height, this.width, this.height, fitMode)
      : { scale: 1, offsetX: 0, offsetY: 0 }

    this.syncWrapperBackdrop()
    this.syncPaperClip()
    this.applyAllTransforms()
    this.redrawPaperTexture()
    this.redrawReferenceImage()
    this.redrawImages()
    this.redrawGuidelines()
    this.rebuildBaseAndStatic()
  }

  fitToContent (): void {
    const strokes = this.history.getActiveStrokes()
    const bboxes: BBox[] = [
      ...strokes.map(s => s.bbox),
      ...this.images.map(img => computeImageBBox(img))
    ]
    const merged = mergeBBoxes(bboxes)
    if (!merged) {
      this.resetViewport()
      return
    }
    const contentW = Math.max(1, merged[2] - merged[0])
    const contentH = Math.max(1, merged[3] - merged[1])
    const padTop = 78
    const padBottom = 112
    const padX = this.width < 720 ? 18 : 42
    const availW = Math.max(100, this.width - padX * 2)
    const availH = Math.max(100, this.height - padTop - padBottom)
    const scale = clamp(Math.min(availW / contentW, availH / contentH, 1), 0.2, 1)
    const cx = (merged[0] + merged[2]) / 2
    const cy = (merged[1] + merged[3]) / 2
    this.setViewport({
      scale,
      offsetX: this.width / 2 - cx * scale,
      offsetY: padTop + availH / 2 - cy * scale
    })
  }

  // --- Live Drawing Lifecycle ---

  private expandActiveDirtyPx (point: PressurePoint, strokeSize: number): void {
    const pw = this.activeCanvas.width
    const ph = this.activeCanvas.height
    if (pw <= 0 || ph <= 0) return
    const px = (point.x * this.viewport.scale + this.viewport.offsetX) * this.pixelRatio
    const py = (point.y * this.viewport.scale + this.viewport.offsetY) * this.pixelRatio
    const pad = Math.ceil((Math.max(strokeSize, 12) * 2.6 * this.viewport.scale + 28) * this.pixelRatio)
    const minX = Math.max(0, Math.floor(px - pad))
    const minY = Math.max(0, Math.floor(py - pad))
    const maxX = Math.min(pw, Math.ceil(px + pad))
    const maxY = Math.min(ph, Math.ceil(py + pad))
    if (maxX <= minX || maxY <= minY) return

    if (!this.activeDirtyPx) {
      this.activeDirtyPx = [minX, minY, maxX, maxY]
    } else {
      if (minX < this.activeDirtyPx[0]) this.activeDirtyPx[0] = minX
      if (minY < this.activeDirtyPx[1]) this.activeDirtyPx[1] = minY
      if (maxX > this.activeDirtyPx[2]) this.activeDirtyPx[2] = maxX
      if (maxY > this.activeDirtyPx[3]) this.activeDirtyPx[3] = maxY
    }
  }

  private clearActiveDirtyRegion (): void {
    if (!this.activeDirtyPx) {
      this.clearCanvasRaw(this.activeCtx, this.activeCanvas)
      return
    }
    const [x0, y0, x1, y1] = this.activeDirtyPx
    const rw = x1 - x0
    const rh = y1 - y0
    if (rw <= 0 || rh <= 0) return
    this.activeCtx.save()
    this.activeCtx.setTransform(1, 0, 0, 1, 0, 0)
    this.activeCtx.clearRect(x0, y0, rw, rh)
    this.activeCtx.restore()
  }

  private cancelLiveVectorRaf (): void {
    if (this.liveVectorRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.liveVectorRafId)
    }
    this.liveVectorRafId = null
    this.liveVectorDirty = false
  }

  private flushLiveVectorRender (): void {
    this.liveVectorRafId = null
    if (!this.liveVectorDirty || !this.isLiveDrawing || !this.currentBuilder) return
    this.liveVectorDirty = false
    this.clearActiveDirtyRegion()
    this.applyTransform(this.activeCtx)
    this.renderer.renderLiveVectorStroke(this.activeCtx)
  }

  private scheduleLiveVectorRender (): void {
    this.liveVectorDirty = true
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      this.flushLiveVectorRender()
      return
    }
    if (this.liveVectorRafId === null) {
      this.liveVectorRafId = window.requestAnimationFrame(() => {
        this.flushLiveVectorRender()
      })
    }
  }

  beginStroke (point: PressurePoint, overrideConfig?: Partial<StrokeConfig>): void {
    if (this.isLiveDrawing) {
      this.endStroke()
    }
    const strokeConfig: StrokeConfig = {
      ...this.currentConfig,
      ...overrideConfig
    }
    this.renderer.setConfig(strokeConfig)
    this.currentBuilder = new StrokeBuilder(strokeConfig)
    this.currentBuilder.push(point)
    this.isLiveDrawing = true
    this.cancelLiveVectorRaf()

    const useActiveLayer = strokeConfig.penMode === PEN_MODE.Pen
    if (useActiveLayer) {
      if (this.activeDirtyPx) {
        this.clearActiveDirtyRegion()
        this.activeDirtyPx = null
      }
      this.expandActiveDirtyPx(point, strokeConfig.size)
      this.applyTransform(this.activeCtx)
      this.activeCanvas.style.opacity = this.renderer.usesLayerOpacity()
        ? String(this.renderer.getLayerCompositeOpacity())
        : '1'
      this.renderer.startLine(this.activeCtx, point, true)
    } else {
      this.applyTransform(this.staticCtx)
      this.renderer.startLine(this.staticCtx, point, false)
    }
  }

  appendPoint (point: PressurePoint): void {
    if (!this.isLiveDrawing || !this.currentBuilder) return
    this.currentBuilder.push(point)
    const isPen = this.currentBuilder.config.penMode === PEN_MODE.Pen
    if (isPen) {
      this.expandActiveDirtyPx(point, this.currentBuilder.config.size)
    }
    this.renderer.goLine(isPen ? this.activeCtx : this.staticCtx, point)
    if (isPen && this.renderer.usesVectorOutline()) {
      this.scheduleLiveVectorRender()
    }
  }

  appendPoints (points: readonly PressurePoint[]): void {
    if (!this.isLiveDrawing || !this.currentBuilder || points.length === 0) return
    const isPen = this.currentBuilder.config.penMode === PEN_MODE.Pen
    const ctx = isPen ? this.activeCtx : this.staticCtx
    const strokeSize = this.currentBuilder.config.size
    for (let i = 0; i < points.length; i++) {
      const pt = points[i]
      this.currentBuilder.push(pt)
      if (isPen) {
        this.expandActiveDirtyPx(pt, strokeSize)
      }
      this.renderer.goLine(ctx, pt)
    }
    if (isPen && this.renderer.usesVectorOutline()) {
      this.scheduleLiveVectorRender()
    }
  }

  endStroke (): StrokeData | null {
    if (!this.isLiveDrawing || !this.currentBuilder) return null
    const isPen = this.currentBuilder.config.penMode === PEN_MODE.Pen
    const ctx = isPen ? this.activeCtx : this.staticCtx

    if (isPen && this.liveVectorDirty) {
      if (this.liveVectorRafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(this.liveVectorRafId)
        this.liveVectorRafId = null
      }
      this.flushLiveVectorRender()
    } else {
      this.cancelLiveVectorRaf()
    }

    this.renderer.endLine(ctx)

    const stroke = this.currentBuilder.build()

    if (isPen) {
      this.staticCtx.save()
      this.staticCtx.setTransform(1, 0, 0, 1, 0, 0)
      this.staticCtx.globalAlpha = this.renderer.usesLayerOpacity()
        ? this.renderer.getLayerCompositeOpacity()
        : 1
      if (this.activeDirtyPx) {
        const [x0, y0, x1, y1] = this.activeDirtyPx
        const rw = x1 - x0
        const rh = y1 - y0
        if (rw > 0 && rh > 0) {
          this.staticCtx.drawImage(this.activeCanvas, x0, y0, rw, rh, x0, y0, rw, rh)
        }
      } else {
        this.staticCtx.drawImage(this.activeCanvas, 0, 0)
      }
      this.staticCtx.restore()
      this.applyTransform(this.staticCtx)
      this.clearActiveDirtyRegion()
      this.activeDirtyPx = null
      this.activeCanvas.style.opacity = '1'
    }

    this.isLiveDrawing = false
    this.currentBuilder = null

    if (stroke.pointCount > 0) {
      this.history.push({ type: 'addStroke', stroke })
    }

    return stroke
  }

  cancelLiveStroke (): void {
    this.cancelLiveVectorRaf()
    if (this.isLiveDrawing) {
      this.isLiveDrawing = false
      this.currentBuilder = null
      this.renderer.cancelLine()
    }
    this.clearActiveDirtyRegion()
    this.activeDirtyPx = null
    this.activeCanvas.style.opacity = '1'
  }

  // --- Commands: Undo / Redo / Clear / Document ---

  clear (): void {
    this.cancelLiveStroke()
    this.clearCanvasRaw(this.tempCtx, this.tempCanvas)
    this.clearCanvasRaw(this.staticCtx, this.staticCanvas)
    this.applyTransform(this.staticCtx)

    const active = this.history.getActiveStrokes()
    if (active.length === 0) return
    this.history.push({ type: 'clear', clearedStrokes: active })
  }

  getUsedStrokeColors (): CanvasInkColorStat[] {
    const active = this.history.getActiveStrokes()
    const buckets = new Map<string, CanvasInkColorStat>()
    for (const stroke of active) {
      if (stroke.config.penMode !== PEN_MODE.Pen) continue
      const rgba = parseColorToRGBA(stroke.config.color)
      const alphaByte = Math.round(rgba.a * 255)
      const key = `${rgba.r},${rgba.g},${rgba.b},${alphaByte}`
      const existing = buckets.get(key)
      if (existing) {
        existing.count += 1
      } else {
        buckets.set(key, {
          color: rgbaToCss({ r: rgba.r, g: rgba.g, b: rgba.b, a: alphaByte / 255 }),
          count: 1
        })
      }
    }
    return Array.from(buckets.values()).sort((a, b) => b.count - a.count)
  }

  recolorStrokes (toColor: string, filterFromColor?: string): number {
    if (this.isLiveDrawing) this.endStroke()
    const active = this.history.getActiveStrokes()
    const fromColors: Record<string, string> = {}
    let count = 0

    for (const stroke of active) {
      if (stroke.config.penMode !== PEN_MODE.Pen) continue
      if (filterFromColor && !isSameRgba(stroke.config.color, filterFromColor)) continue
      if (isSameRgba(stroke.config.color, toColor)) continue
      fromColors[stroke.id] = stroke.config.color
      count += 1
    }

    if (count === 0) return 0
    this.history.push({
      type: 'recolor',
      fromColors,
      toColor
    })
    this.redrawFromBase(this.history.index)
    return count
  }

  undo (): HistoryCommand | null {
    if (this.isLiveDrawing) this.endStroke()
    const undone = this.history.undo()
    if (!undone) return null

    if (undone.type === 'changeBg') {
      this.setBackgroundColor(undone.from, false)
      return undone
    }

    this.redrawFromBase(this.history.index)
    return undone
  }

  redo (): HistoryCommand | null {
    if (this.isLiveDrawing) this.endStroke()
    const redone = this.history.redo()
    if (!redone) return null

    if (redone.type === 'changeBg') {
      this.setBackgroundColor(redone.to, false)
      return redone
    }

    if (redone.type === 'clear') {
      this.clearCanvasRaw(this.staticCtx, this.staticCanvas)
      this.clearCanvasRaw(this.activeCtx, this.activeCanvas)
      this.applyTransform(this.staticCtx)
      return redone
    }

    if (redone.type === 'recolor') {
      this.redrawFromBase(this.history.index)
      return redone
    }

    this.applyTransform(this.staticCtx)
    this.applyTransform(this.tempCtx)
    this.renderer.replayStroke(this.staticCtx, redone.stroke, {
      canvas: this.tempCanvas,
      ctx: this.tempCtx,
      pixelRatio: this.pixelRatio
    })
    this.applyTransform(this.staticCtx)
    return redone
  }

  travelTo (cursor: number): void {
    if (this.isLiveDrawing) this.endStroke()
    const prev = this.history.index
    const next = this.history.travel(cursor)
    if (prev === next) return
    const bg = this.history.getActiveBgColor(next)
    this.setBackgroundColor(bg, false)
    this.redrawFromBase(next)
  }

  async loadDocument (doc: DrawingDocument, autoFit = false): Promise<void> {
    await brushTextureCache.ensureLoaded()
    this.cancelLiveStroke()
    const detectedAspect = detectCanvasAspectFromSize(doc.metadata.width, doc.metadata.height)
    this.paperRect = detectedAspect !== CANVAS_ASPECT.Free
      ? { width: Math.round(doc.metadata.width), height: Math.round(doc.metadata.height) }
      : null
    this.paperFitMode = 'contain'
    this.setBackgroundColor(doc.metadata.backgroundColor || this.bgColor, false)
    this.history.loadStrokes(doc.strokes, doc.metadata.backgroundColor || this.bgColor)
    this.images = (doc.images ?? []).map(img => ({ ...img }))
    await this.ensureAllImageBitmaps()

    if (this.paperRect) {
      this.viewport = computePaperFitViewport(
        this.paperRect.width,
        this.paperRect.height,
        this.width,
        this.height,
        'contain'
      )
      this.syncWrapperBackdrop()
      this.syncPaperClip()
      this.applyAllTransforms()
      this.redrawPaperTexture()
      this.redrawReferenceImage()
      this.redrawImages()
      this.redrawGuidelines()
      this.rebuildBaseAndStatic()
    } else if (autoFit) {
      this.syncWrapperBackdrop()
      this.syncPaperClip()
      this.fitToContent()
    } else {
      this.viewport = { scale: 1, offsetX: 0, offsetY: 0 }
      this.syncWrapperBackdrop()
      this.syncPaperClip()
      this.applyAllTransforms()
      this.redrawPaperTexture()
      this.redrawReferenceImage()
      this.redrawImages()
      this.redrawGuidelines()
      this.rebuildBaseAndStatic()
    }
  }

  getDocument (): DrawingDocument {
    return {
      metadata: {
        width: this.paperRect ? this.paperRect.width : this.width,
        height: this.paperRect ? this.paperRect.height : this.height,
        backgroundColor: this.bgColor
      },
      strokes: this.history.getActiveStrokes(),
      ...(this.images.length > 0 ? { images: this.getImages() } : {})
    }
  }

  // --- Replay Helpers (incremental O(1) cache for completed strokes) ---

  renderReplaySnapshot (strokes: StrokeData[], activeStrokeIdx: number, pointsInActive: number): void {
    const pw = this.staticCanvas.width
    const ph = this.staticCanvas.height
    if (!this.replayCacheCanvas || this.replayCacheCanvas.width !== pw || this.replayCacheCanvas.height !== ph) {
      this.replayCacheCanvas = document.createElement('canvas')
      this.replayCacheCanvas.width = pw
      this.replayCacheCanvas.height = ph
      this.replayCacheCtx = this.replayCacheCanvas.getContext('2d')
      this.replayCachedUpTo = -1
    }

    const cacheCtx = this.replayCacheCtx!
    const targetCompleted = Math.min(strokes.length, Math.max(0, activeStrokeIdx))

    // Rebuild cache only if seeking backward or uninitialized; otherwise advance incrementally!
    if (this.replayCachedUpTo < 0 || targetCompleted < this.replayCachedUpTo) {
      this.clearCanvasRaw(cacheCtx, this.replayCacheCanvas)
      this.replayCachedUpTo = 0
    }

    if (this.replayCachedUpTo < targetCompleted) {
      this.applyTransform(cacheCtx)
      this.applyTransform(this.tempCtx)
      for (let i = this.replayCachedUpTo; i < targetCompleted; i++) {
        this.renderer.replayStroke(cacheCtx, strokes[i], {
          canvas: this.tempCanvas,
          ctx: this.tempCtx,
          pixelRatio: this.pixelRatio
        })
      }
      this.replayCachedUpTo = targetCompleted
    }

    // Blit cached completed strokes + draw only the single active partial stroke
    this.clearCanvasRaw(this.staticCtx, this.staticCanvas)
    this.clearCanvasRaw(this.activeCtx, this.activeCanvas)
    this.staticCtx.save()
    this.staticCtx.setTransform(1, 0, 0, 1, 0, 0)
    this.staticCtx.drawImage(this.replayCacheCanvas, 0, 0)
    this.staticCtx.restore()
    this.applyTransform(this.staticCtx)
    this.applyTransform(this.tempCtx)

    const active = strokes[activeStrokeIdx]
    if (active && pointsInActive > 0) {
      const count = Math.min(active.pointCount, pointsInActive)
      const partial: StrokeData = {
        ...active,
        points: active.points.subarray(0, count * STROKE_POINT_STRIDE),
        pointCount: count
      }
      this.renderer.replayStroke(this.staticCtx, partial, {
        canvas: this.tempCanvas,
        ctx: this.tempCtx,
        pixelRatio: this.pixelRatio
      }, count < active.pointCount)
    }
    this.applyTransform(this.staticCtx)
  }

  restoreAfterReplay (): void {
    this.replayCachedUpTo = -1
    if (this.replayCacheCanvas) {
      this.releaseCanvas(this.replayCacheCanvas)
      this.replayCacheCanvas = null
    }
    this.replayCacheCtx = null
    this.redrawFromBase(this.history.index)
  }

  // --- Export Helpers ---

  private buildExportCanvas (
    includeBackground: boolean,
    includePaper: boolean,
    exportAspect: EXPORT_ASPECT = EXPORT_ASPECT.Original
  ): HTMLCanvasElement | null {
    // Fast path: Free fullscreen canvas exported as Original
    if (exportAspect === EXPORT_ASPECT.Original && !this.paperRect) {
      const exportCanvas = document.createElement('canvas')
      exportCanvas.width = this.staticCanvas.width
      exportCanvas.height = this.staticCanvas.height
      const ctx = exportCanvas.getContext('2d')
      if (!ctx) {
        this.releaseCanvas(exportCanvas)
        return null
      }

      if (includeBackground) {
        ctx.fillStyle = this.bgColor
        ctx.fillRect(0, 0, exportCanvas.width, exportCanvas.height)
      }
      if (includePaper && this.paperTexture !== PAPER_TEXTURE.Smooth && this.paperCanvas.width > 0) {
        ctx.drawImage(this.paperCanvas, 0, 0)
      }
      if (this.underImageCanvas.width > 0) {
        ctx.drawImage(this.underImageCanvas, 0, 0)
      }
      ctx.drawImage(this.staticCanvas, 0, 0)
      if (this.overImageCanvas.width > 0) {
        ctx.drawImage(this.overImageCanvas, 0, 0)
      }
      drawExportWatermark(
        ctx,
        this.width,
        this.height,
        includeBackground ? this.bgColor : undefined,
        this.pixelRatio,
        this.watermark
      )
      return exportCanvas
    }

    // Framed / Fixed-paper lossless vector re-render path (supports 9:16, 3:4, 1:1, 16:9, or zoomed fixed paper)
    const strokes = this.history.getActiveStrokes()
    const framing = computeExportFraming(
      strokes,
      { width: this.width, height: this.height },
      this.viewport,
      this.paperRect,
      exportAspect,
      this.images
    )

    const maxEdge = Math.max(framing.width, framing.height)
    const dpr = maxEdge * 2 > 3840 ? 3840 / maxEdge : 2
    const pw = Math.max(1, Math.round(framing.width * dpr))
    const ph = Math.max(1, Math.round(framing.height * dpr))

    const exportCanvas = document.createElement('canvas')
    exportCanvas.width = pw
    exportCanvas.height = ph
    const ctx = exportCanvas.getContext('2d')
    if (!ctx) {
      this.releaseCanvas(exportCanvas)
      return null
    }

    if (includePaper && this.paperTexture !== PAPER_TEXTURE.Smooth) {
      renderPaperTexture(
        ctx,
        this.paperTexture,
        framing.width,
        framing.height,
        dpr,
        framing.viewport,
        this.bgColor
      )
    }
    if (includeBackground) {
      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalCompositeOperation = 'destination-over'
      ctx.fillStyle = this.bgColor
      ctx.fillRect(0, 0, pw, ph)
      ctx.restore()
    }

    const applyExportVp = (c: CanvasRenderingContext2D) => {
      c.imageSmoothingEnabled = true
      c.imageSmoothingQuality = 'high'
      c.setTransform(
        dpr * framing.viewport.scale,
        0,
        0,
        dpr * framing.viewport.scale,
        dpr * framing.viewport.offsetX,
        dpr * framing.viewport.offsetY
      )
    }

    // Draw 'under' images (photos) beneath ink strokes
    if (this.images.length > 0) {
      ctx.save()
      applyExportVp(ctx)
      for (const imgItem of this.images) {
        if (imgItem.placement !== 'under') continue
        const bmp = this.getImageBitmap(imgItem.src)
        if (bmp) drawCanvasImageItem(ctx, imgItem, bmp)
      }
      ctx.restore()
    }

    const inkCanvas = document.createElement('canvas')
    inkCanvas.width = pw
    inkCanvas.height = ph
    const inkCtx = inkCanvas.getContext('2d')

    const tempCanvas = document.createElement('canvas')
    tempCanvas.width = pw
    tempCanvas.height = ph
    const tempCtx = tempCanvas.getContext('2d')

    if (inkCtx && tempCtx && strokes.length > 0) {
      applyExportVp(inkCtx)
      applyExportVp(tempCtx)

      const exportRenderer = new BrushRenderer(strokes[0].config)
      exportRenderer.setPaperSettings(this.paperTexture, this.paperFriction)
      for (const stroke of strokes) {
        exportRenderer.replayStroke(inkCtx, stroke, {
          canvas: tempCanvas,
          ctx: tempCtx,
          pixelRatio: dpr
        })
      }

      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalCompositeOperation = 'source-over'
      ctx.drawImage(inkCanvas, 0, 0)
      ctx.restore()
    }

    this.releaseCanvas(inkCanvas)
    this.releaseCanvas(tempCanvas)

    // Draw 'over' images (stamps/seals) above ink strokes
    if (this.images.length > 0) {
      ctx.save()
      applyExportVp(ctx)
      for (const imgItem of this.images) {
        if (imgItem.placement !== 'over') continue
        const bmp = this.getImageBitmap(imgItem.src)
        if (bmp) drawCanvasImageItem(ctx, imgItem, bmp)
      }
      ctx.restore()
    }

    drawExportWatermark(
      ctx,
      framing.width,
      framing.height,
      includeBackground ? this.bgColor : undefined,
      dpr,
      this.watermark
    )
    return exportCanvas
  }

  exportPNGDataURL (
    includeBackground = true,
    includePaper = true,
    exportAspect: EXPORT_ASPECT = EXPORT_ASPECT.Original
  ): string {
    const exportCanvas = this.buildExportCanvas(includeBackground, includePaper, exportAspect)
    if (!exportCanvas) return ''
    try {
      return exportCanvas.toDataURL('image/png', 1)
    } finally {
      this.releaseCanvas(exportCanvas)
    }
  }

  async exportPNGBlob (
    includeBackground = true,
    includePaper = true,
    exportAspect: EXPORT_ASPECT = EXPORT_ASPECT.Original
  ): Promise<Blob | null> {
    await Promise.all([ensureWatermarkReady(), this.ensureAllImageBitmaps()])
    const exportCanvas = this.buildExportCanvas(includeBackground, includePaper, exportAspect)
    if (!exportCanvas) return null
    return new Promise((resolve) => {
      exportCanvas.toBlob((blob) => {
        this.releaseCanvas(exportCanvas)
        resolve(blob)
      }, 'image/png', 1)
    })
  }

  exportThumbnailDataURL (maxW = 320, maxH = 200): string {
    if (this.staticCanvas.width <= 0 || this.staticCanvas.height <= 0) return ''
    const paper = this.paperRect
    const srcW = paper ? paper.width * this.viewport.scale * this.pixelRatio : this.staticCanvas.width
    const srcH = paper ? paper.height * this.viewport.scale * this.pixelRatio : this.staticCanvas.height
    const srcX = paper ? this.viewport.offsetX * this.pixelRatio : 0
    const srcY = paper ? this.viewport.offsetY * this.pixelRatio : 0

    const safeSrcW = Math.max(1, srcW)
    const safeSrcH = Math.max(1, srcH)
    const ratio = Math.min(maxW / safeSrcW, maxH / safeSrcH, 1)
    const tw = Math.max(1, Math.round(safeSrcW * ratio))
    const th = Math.max(1, Math.round(safeSrcH * ratio))

    const thumb = document.createElement('canvas')
    thumb.width = tw
    thumb.height = th
    const ctx = thumb.getContext('2d')
    if (!ctx) {
      this.releaseCanvas(thumb)
      return ''
    }

    try {
      ctx.fillStyle = this.bgColor
      ctx.fillRect(0, 0, tw, th)
      if (this.underImageCanvas.width > 0) {
        ctx.drawImage(this.underImageCanvas, srcX, srcY, safeSrcW, safeSrcH, 0, 0, tw, th)
      }
      ctx.drawImage(this.staticCanvas, srcX, srcY, safeSrcW, safeSrcH, 0, 0, tw, th)
      if (this.overImageCanvas.width > 0) {
        ctx.drawImage(this.overImageCanvas, srcX, srcY, safeSrcW, safeSrcH, 0, 0, tw, th)
      }
      return thumb.toDataURL('image/webp', 0.72)
    } finally {
      this.releaseCanvas(thumb)
    }
  }

  private releaseCanvas (canvas: HTMLCanvasElement): void {
    canvas.width = 0
    canvas.height = 0
  }

  // --- Internal Base Canvas & Redraw Helpers ---

  private clearCanvasRaw (ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.restore()
  }

  private applyBakedCommand (_cmd: HistoryCommand): void {
    // Defer offscreen baseCanvas rasterization until Undo/Travel actually needs it
    // so writing past 60 strokes incurs zero baking overhead per stroke.
    this.baseDirty = true
  }

  private rebuildBaseOnly (): void {
    this.clearCanvasRaw(this.baseCtx, this.baseCanvas)
    this.applyTransform(this.baseCtx)
    this.applyTransform(this.tempCtx)

    for (const stroke of this.history.getBaseStrokes()) {
      this.renderer.replayStroke(this.baseCtx, stroke, {
        canvas: this.tempCanvas,
        ctx: this.tempCtx,
        pixelRatio: this.pixelRatio
      })
    }
    this.applyTransform(this.baseCtx)
    this.baseDirty = false
  }

  private rebuildBaseAndStatic (): void {
    this.baseDirty = true
    this.redrawFromBase(this.history.index)
  }

  private redrawFromBase (targetCursor: number): void {
    this.clearCanvasRaw(this.staticCtx, this.staticCanvas)
    this.clearCanvasRaw(this.activeCtx, this.activeCanvas)

    let startIdx = 0
    let hasClear = false
    let hasRecolor = false
    for (let i = targetCursor - 1; i >= 0; i--) {
      const cmd = this.history.getCommand(i)
      if (cmd?.type === 'recolor') {
        hasRecolor = true
      }
      if (cmd?.type === 'clear') {
        startIdx = i + 1
        hasClear = true
        break
      }
    }

    if (hasRecolor) {
      this.applyTransform(this.staticCtx)
      this.applyTransform(this.tempCtx)
      for (const stroke of this.history.getActiveStrokes(targetCursor)) {
        this.renderer.replayStroke(this.staticCtx, stroke, {
          canvas: this.tempCanvas,
          ctx: this.tempCtx,
          pixelRatio: this.pixelRatio
        })
      }
      this.applyTransform(this.staticCtx)
      return
    }

    if (!hasClear) {
      if (this.baseDirty) {
        this.rebuildBaseOnly()
      }
      this.staticCtx.save()
      this.staticCtx.setTransform(1, 0, 0, 1, 0, 0)
      this.staticCtx.drawImage(this.baseCanvas, 0, 0)
      this.staticCtx.restore()
    }

    this.applyTransform(this.staticCtx)
    this.applyTransform(this.tempCtx)

    for (let i = startIdx; i < targetCursor; i++) {
      const cmd = this.history.getCommand(i)
      if (cmd?.type === 'addStroke') {
        this.renderer.replayStroke(this.staticCtx, cmd.stroke, {
          canvas: this.tempCanvas,
          ctx: this.tempCtx,
          pixelRatio: this.pixelRatio
        })
      }
    }
    this.applyTransform(this.staticCtx)
  }

  destroy (): void {
    this.cancelLiveVectorRaf()
    this.unwatchDevicePixelRatio()
    this.unsubBake()
    this.refState.image = null
    for (const c of [
      this.paperCanvas,
      this.refCanvas,
      this.underImageCanvas,
      this.guideCanvas,
      this.staticCanvas,
      this.activeCanvas,
      this.overImageCanvas,
      this.baseCanvas,
      this.tempCanvas
    ]) {
      this.releaseCanvas(c)
    }
    this.images = []
    this.imageBitmaps.clear()
    if (this.replayCacheCanvas) {
      this.releaseCanvas(this.replayCacheCanvas)
      this.replayCacheCanvas = null
      this.replayCacheCtx = null
    }
    this.wrapper.remove()
  }
}
