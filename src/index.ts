import {
  BRUSH_DEFAULT_SIZES,
  BRUSH_MODE,
  CANVAS_ASPECT,
  EXPORT_ASPECT,
  GUIDELINE_MODE,
  PAPER_TEXTURE,
  PEN_MODE,
  PRESSURE_CURVE
} from './shared/constants'
import type {
  DrawingDocument,
  StrokeConfig,
  StrokeData
} from './shared/types'
import { CanvasEngine, type ViewportTransform } from './core/canvas-engine'
import {
  decodeFdraw,
  deserializeDocumentFromJSON,
  encodeFdraw,
  serializeDocumentToJSON
} from './core/codec'
import { InputController } from './core/input-controller'
import { WritingSoundEngine } from './core/sound-engine'
import { exportDocumentToSVG } from './core/svg-export'
import type { WatermarkOptions } from './core/watermark'

export {
  ACTIVE_BRUSH_MODES,
  BRUSH_DEFAULT_SIZES,
  BRUSH_MODE,
  CANVAS_ASPECT,
  EXPORT_ASPECT,
  GUIDELINE_MODE,
  PAPER_TEXTURE,
  PEN_MODE,
  PRESSURE_CURVE
} from './shared/constants'
export type {
  BBox,
  CanvasImageItem,
  DrawingDocument,
  PressurePoint,
  StrokeConfig,
  StrokeData,
  Vector2d
} from './shared/types'
export type { ViewportTransform } from './core/canvas-engine'
export type { WatermarkOptions } from './core/watermark'

export interface PlumelBoardOptions {
  brush?: BRUSH_MODE
  size?: number
  color?: string
  opacity?: number
  backgroundColor?: string
  paperTexture?: PAPER_TEXTURE
  paperFriction?: number
  guidelineMode?: GUIDELINE_MODE
  stabilizer?: number
  pressureDeadzone?: number
  pressureCurve?: PRESSURE_CURVE
  hasSizePressure?: boolean
  hasOpacityPressure?: boolean
  simulateMousePressure?: boolean
  aspect?: CANVAS_ASPECT
  enableZoomPan?: boolean
  enableTouchGestures?: boolean
  enableTailEraser?: boolean
  enableCursorOverlay?: boolean
  /** Export watermark config. Defaults to false (disabled) for third-party embeds. */
  watermark?: WatermarkOptions | false
  /** Procedural writing sound. Defaults to false. */
  sound?: boolean | { volume?: number }
}

export interface HistoryChangeEvent {
  canUndo: boolean
  canRedo: boolean
  index: number
  total: number
  strokeCount: number
}

export interface ViewportChangeEvent extends ViewportTransform {
  isDefault: boolean
}

export interface BoardEventMap {
  strokeStart: void
  strokeEnd: StrokeData | null
  historyChange: HistoryChangeEvent
  viewportChange: ViewportChangeEvent
  pointerTypeChange: 'pen' | 'mouse' | 'touch'
}

type EventHandler<T> = (payload: T) => void

export interface PlumelBoard {
  setBrush(mode: BRUSH_MODE, applyDefaultSize?: boolean): void
  setPenMode(mode: PEN_MODE): void
  setBrushOptions(patch: Partial<Pick<PlumelBoardOptions, 'size' | 'color' | 'opacity' | 'stabilizer' | 'pressureDeadzone' | 'pressureCurve' | 'hasSizePressure' | 'hasOpacityPressure' | 'simulateMousePressure'>>): void
  setBackgroundColor(color: string, recordHistory?: boolean): void
  setPaperTexture(texture: PAPER_TEXTURE, friction?: number): void
  setGuideline(mode: GUIDELINE_MODE): void
  setAspect(aspect: CANVAS_ASPECT, fitMode?: 'contain' | 'width'): void
  setWatermark(watermark: WatermarkOptions | false): void

  undo(): boolean
  redo(): boolean
  clear(): void
  resetViewport(): void
  fitToContent(): void
  resize(): void

  getDocument(): DrawingDocument
  loadDocument(doc: DrawingDocument, options?: { autoFit?: boolean }): Promise<void>
  exportJSON(): string
  loadJSON(json: string, options?: { autoFit?: boolean }): Promise<void>
  exportFdraw(): Promise<Uint8Array>
  loadFdraw(bytes: ArrayBuffer | Uint8Array, options?: { autoFit?: boolean }): Promise<void>

  exportPNG(options?: { includeBackground?: boolean; includePaper?: boolean; aspect?: EXPORT_ASPECT }): Promise<Blob>
  exportSVG(options?: { includeBackground?: boolean; aspect?: EXPORT_ASPECT }): string

  on<K extends keyof BoardEventMap>(event: K, handler: EventHandler<BoardEventMap[K]>): () => void
  destroy(): void
}

/**
 * Creates a ready-to-use interactive Plumel handwriting & calligraphy board inside `container`.
 */
export function createBoard (container: HTMLElement, options: PlumelBoardOptions = {}): PlumelBoard {
  const brushMode = options.brush ?? BRUSH_MODE.FlexNib
  const strokeConfig: StrokeConfig = {
    brushMode,
    penMode: PEN_MODE.Pen,
    size: options.size ?? BRUSH_DEFAULT_SIZES[brushMode] ?? 6,
    color: options.color ?? '#ffffff',
    opacity: options.opacity ?? 1,
    hasSizePressure: options.hasSizePressure ?? true,
    hasOpacityPressure: options.hasOpacityPressure ?? false,
    pressureCurve: options.pressureCurve ?? PRESSURE_CURVE.Linear
  }

  let stabilizer = options.stabilizer ?? 25
  let pressureDeadzone = options.pressureDeadzone ?? 0
  let simulateMousePressure = options.simulateMousePressure ?? true
  let paperTexture = options.paperTexture ?? PAPER_TEXTURE.Notebook
  let paperFriction = options.paperFriction ?? 35
  let watermark: WatermarkOptions | false = options.watermark ?? false

  const bgColor = options.backgroundColor ?? '#002217'
  const initW = container.clientWidth || 800
  const initH = container.clientHeight || 500

  const engine = new CanvasEngine(container, strokeConfig, bgColor, initW, initH)
  engine.setPaperSettings(paperTexture, paperFriction)
  engine.setGuidelineMode(options.guidelineMode ?? GUIDELINE_MODE.None)
  engine.setWatermark(watermark)
  if (options.aspect && options.aspect !== CANVAS_ASPECT.Free) {
    engine.setCanvasAspect(options.aspect, 'contain')
  }

  let soundEngine: WritingSoundEngine | null = null
  if (options.sound) {
    soundEngine = new WritingSoundEngine()
    soundEngine.setEnabled(true, false)
    if (typeof options.sound === 'object' && options.sound.volume !== undefined) {
      soundEngine.setVolume(options.sound.volume)
    }
  }

  const listeners = new Map<keyof BoardEventMap, Set<EventHandler<any>>>()
  const emit = <K extends keyof BoardEventMap>(event: K, payload: BoardEventMap[K]) => {
    const set = listeners.get(event)
    if (!set) return
    for (const fn of set) fn(payload)
  }

  const emitViewport = () => {
    const vp = engine.getViewport()
    emit('viewportChange', { ...vp, isDefault: engine.isDefaultViewport() })
  }

  const unsubHistory = engine.history.subscribe(() => {
    emit('historyChange', {
      canUndo: engine.history.canUndo,
      canRedo: engine.history.canRedo,
      index: engine.history.index,
      total: engine.history.totalCommands,
      strokeCount: engine.history.getActiveStrokes().length
    })
  })

  const input = new InputController(container, engine, {
    getStrokeConfig: () => ({ ...strokeConfig }),
    getStabilizer: () => stabilizer,
    getPressureDeadzone: () => pressureDeadzone,
    getSimulateMousePressure: () => simulateMousePressure,
    getPaperTexture: () => paperTexture,
    getPaperFriction: () => paperFriction,
    enableZoomPan: options.enableZoomPan,
    enableTouchGestures: options.enableTouchGestures,
    enableTailEraser: options.enableTailEraser,
    enableCursorOverlay: options.enableCursorOverlay,
    soundEngine,
    onStrokeStart: () => emit('strokeStart', undefined),
    onStrokeEnd: (stroke) => emit('strokeEnd', stroke),
    onViewportChange: emitViewport,
    onPointerTypeChange: (type) => emit('pointerTypeChange', type)
  })

  const syncConfig = () => {
    engine.setBrushConfig(strokeConfig)
    input.syncCursorAppearance()
  }

  return {
    setBrush (mode: BRUSH_MODE, applyDefaultSize = true): void {
      strokeConfig.brushMode = mode
      strokeConfig.penMode = PEN_MODE.Pen
      if (applyDefaultSize && BRUSH_DEFAULT_SIZES[mode] !== undefined) {
        strokeConfig.size = BRUSH_DEFAULT_SIZES[mode]
      }
      syncConfig()
    },

    setPenMode (mode: PEN_MODE): void {
      strokeConfig.penMode = mode
      syncConfig()
    },

    setBrushOptions (patch): void {
      if (patch.size !== undefined) strokeConfig.size = patch.size
      if (patch.color !== undefined) strokeConfig.color = patch.color
      if (patch.opacity !== undefined) strokeConfig.opacity = patch.opacity
      if (patch.pressureCurve !== undefined) strokeConfig.pressureCurve = patch.pressureCurve
      if (patch.hasSizePressure !== undefined) strokeConfig.hasSizePressure = patch.hasSizePressure
      if (patch.hasOpacityPressure !== undefined) strokeConfig.hasOpacityPressure = patch.hasOpacityPressure
      if (patch.stabilizer !== undefined) stabilizer = patch.stabilizer
      if (patch.pressureDeadzone !== undefined) pressureDeadzone = patch.pressureDeadzone
      if (patch.simulateMousePressure !== undefined) simulateMousePressure = patch.simulateMousePressure
      syncConfig()
    },

    setBackgroundColor (color: string, recordHistory = true): void {
      engine.setBackgroundColor(color, recordHistory)
    },

    setPaperTexture (texture: PAPER_TEXTURE, friction?: number): void {
      paperTexture = texture
      if (friction !== undefined) paperFriction = friction
      engine.setPaperSettings(paperTexture, paperFriction)
    },

    setGuideline (mode: GUIDELINE_MODE): void {
      engine.setGuidelineMode(mode)
    },

    setAspect (aspect: CANVAS_ASPECT, fitMode: 'contain' | 'width' = 'contain'): void {
      input.endCurrentStroke(true)
      engine.setCanvasAspect(aspect, fitMode)
      input.syncCursorAppearance()
      emitViewport()
    },

    setWatermark (next: WatermarkOptions | false): void {
      watermark = next
      engine.setWatermark(next)
    },

    undo (): boolean {
      input.endCurrentStroke(false)
      return engine.undo() !== null
    },

    redo (): boolean {
      input.endCurrentStroke(false)
      return engine.redo() !== null
    },

    clear (): void {
      input.endCurrentStroke(false)
      engine.clear()
    },

    resetViewport (): void {
      engine.resetViewport()
      input.syncCursorAppearance()
      emitViewport()
    },

    fitToContent (): void {
      engine.fitToContent()
      input.syncCursorAppearance()
      emitViewport()
    },

    resize (): void {
      const w = container.clientWidth || window.innerWidth
      const h = container.clientHeight || window.innerHeight
      engine.resize(w, h)
      input.syncCursorAppearance()
      emitViewport()
    },

    getDocument (): DrawingDocument {
      return engine.getDocument()
    },

    async loadDocument (doc: DrawingDocument, opts?: { autoFit?: boolean }): Promise<void> {
      await engine.loadDocument(doc, opts?.autoFit ?? true)
      input.syncCursorAppearance()
      emitViewport()
    },

    exportJSON (): string {
      return serializeDocumentToJSON(engine.getDocument())
    },

    async loadJSON (json: string, opts?: { autoFit?: boolean }): Promise<void> {
      const doc = deserializeDocumentFromJSON(json)
      await engine.loadDocument(doc, opts?.autoFit ?? true)
      input.syncCursorAppearance()
      emitViewport()
    },

    async exportFdraw (): Promise<Uint8Array> {
      return encodeFdraw(engine.getDocument(), { compress: true })
    },

    async loadFdraw (bytes: ArrayBuffer | Uint8Array, opts?: { autoFit?: boolean }): Promise<void> {
      const doc = await decodeFdraw(bytes)
      await engine.loadDocument(doc, opts?.autoFit ?? true)
      input.syncCursorAppearance()
      emitViewport()
    },

    async exportPNG (opts): Promise<Blob> {
      const blob = await engine.exportPNGBlob(
        opts?.includeBackground ?? true,
        opts?.includePaper ?? true,
        opts?.aspect ?? EXPORT_ASPECT.Original
      )
      if (!blob) throw new Error('Failed to export PNG')
      return blob
    },

    exportSVG (opts): string {
      return exportDocumentToSVG(
        engine.getDocument(),
        opts?.includeBackground ?? true,
        opts?.aspect ?? EXPORT_ASPECT.Original,
        (src) => engine.getImageBitmap(src),
        watermark
      )
    },

    on<K extends keyof BoardEventMap> (event: K, handler: EventHandler<BoardEventMap[K]>): () => void {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(handler)
      return () => set!.delete(handler)
    },

    destroy (): void {
      unsubHistory()
      input.destroy()
      soundEngine?.destroy()
      engine.destroy()
      listeners.clear()
    }
  }
}
