import { BRUSH_MODE, EXPORT_ASPECT, PAPER_TEXTURE, PEN_MODE, PRESSURE_CURVE } from './shared/constants'
import type { DrawingDocument } from './shared/types'
import { CanvasEngine } from './core/canvas-engine'
import { decodeFdraw, deserializeDocumentFromJSON } from './core/codec'
import {
  StrokeReplayController,
  type ReplayListener,
  type ReplayState,
  type VideoMuxerAdapter,
  type VideoMuxerFactory
} from './core/replay-engine'
import type { WatermarkOptions } from './core/watermark'

export type { ReplayListener, ReplayState, VideoMuxerAdapter, VideoMuxerFactory } from './core/replay-engine'
export { VideoExportCancelledError } from './core/replay-engine'

export interface PlumelPlayerOptions {
  speed?: number
  autoFit?: boolean
  paperTexture?: PAPER_TEXTURE
  watermark?: WatermarkOptions | false
}

export interface PlumelPlayer {
  loadDocument(doc: DrawingDocument): Promise<void>
  loadFdraw(bytes: ArrayBuffer | Uint8Array): Promise<void>
  loadJSON(json: string): Promise<void>
  play(): boolean
  pause(): void
  togglePlay(): void
  setSpeed(speed: number): void
  seek(progress: number): void
  exportVideo(options?: {
    speed?: number
    aspect?: EXPORT_ASPECT
    includeCover?: boolean
    createMuxer?: VideoMuxerFactory
  }): Promise<Blob>
  cancelVideoExport(): void
  subscribe(listener: ReplayListener): () => void
  destroy(): void
}

/**
 * Creates a read-only stroke replay player for showcasing .fdraw / JSON artworks.
 */
export function createPlayer (container: HTMLElement, options: PlumelPlayerOptions = {}): PlumelPlayer {
  const initW = container.clientWidth || 800
  const initH = container.clientHeight || 500
  const engine = new CanvasEngine(
    container,
    {
      size: 6,
      color: '#ffffff',
      opacity: 1,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.FlexNib,
      hasSizePressure: true,
      hasOpacityPressure: false,
      pressureCurve: PRESSURE_CURVE.Linear
    },
    '#002217',
    initW,
    initH
  )
  engine.setPaperSettings(options.paperTexture ?? PAPER_TEXTURE.Notebook, 0)
  engine.setWatermark(options.watermark ?? false)

  const controller = new StrokeReplayController(engine)
  if (options.speed !== undefined) {
    controller.setSpeed(options.speed)
  }

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth
      const h = container.clientHeight
      if (w > 0 && h > 0) engine.resize(w, h)
    })
    resizeObserver.observe(container)
  }

  const autoFit = options.autoFit ?? true

  return {
    async loadDocument (doc: DrawingDocument): Promise<void> {
      controller.exit()
      await engine.loadDocument(doc, autoFit)
    },

    async loadFdraw (bytes: ArrayBuffer | Uint8Array): Promise<void> {
      const doc = await decodeFdraw(bytes)
      controller.exit()
      await engine.loadDocument(doc, autoFit)
    },

    async loadJSON (json: string): Promise<void> {
      const doc = deserializeDocumentFromJSON(json)
      controller.exit()
      await engine.loadDocument(doc, autoFit)
    },

    play (): boolean {
      const state = controller.getState()
      if (!state.active) {
        return controller.enter()
      }
      if (!state.playing) {
        controller.togglePlay()
      }
      return true
    },

    pause (): void {
      if (controller.getState().playing) {
        controller.togglePlay()
      }
    },

    togglePlay (): void {
      if (!controller.getState().active) {
        controller.enter()
      } else {
        controller.togglePlay()
      }
    },

    setSpeed (speed: number): void {
      controller.setSpeed(speed)
    },

    seek (progress: number): void {
      if (!controller.getState().active) {
        controller.enter()
      }
      controller.seek(progress)
    },

    exportVideo (opts): Promise<Blob> {
      return controller.exportTimelapseVideo(
        opts?.speed ?? controller.getState().speed,
        opts?.aspect ?? EXPORT_ASPECT.Original,
        opts?.includeCover ?? false,
        opts?.createMuxer
      )
    },

    cancelVideoExport (): void {
      controller.cancelVideoExport()
    },

    subscribe (listener: ReplayListener): () => void {
      return controller.subscribe(listener)
    },

    destroy (): void {
      resizeObserver?.disconnect()
      resizeObserver = null
      controller.destroy()
      engine.destroy()
    }
  }
}
