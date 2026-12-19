import { EXPORT_ASPECT } from '../shared/constants'
import { STROKE_POINT_STRIDE, type StrokeData } from '../shared/types'
import { BrushRenderer } from './brush-engine'
import { computeExportFraming } from './canvas-framing'
import { drawCanvasImageItem } from './canvas-image'
import { renderPaperTexture } from './paper-texture'
import { drawExportWatermark, ensureWatermarkReady } from './watermark'
import type { CanvasEngine } from './canvas-engine'

export class VideoExportCancelledError extends Error {
  constructor () {
    super('Video export cancelled')
    this.name = 'VideoExportCancelledError'
  }
}

export interface ReplayState {
  active: boolean
  playing: boolean
  progress: number // 0..1
  speed: number // 1, 2, 4, 8
  currentStroke: number
  totalStrokes: number
  exportingVideo: boolean
  exportProgress: number // 0..1
  exportStage: 'rendering' | 'finalizing' | ''
}

export type ReplayListener = (state: ReplayState) => void

export interface VideoMuxerAdapter {
  addVideoChunk (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void
  finalize (): Blob | ArrayBuffer | Uint8Array | Promise<Blob | ArrayBuffer | Uint8Array>
  mimeType?: string
}

export type VideoMuxerFactory = (config: {
  width: number
  height: number
  frameRate: number
}) => VideoMuxerAdapter | Promise<VideoMuxerAdapter>

/**
 * Point-by-point animated stroke replay & WebM timelapse video exporter.
 */
export class StrokeReplayController {
  private strokes: StrokeData[] = []
  private totalPoints = 0
  private currentPointGlobal = 0
  private currentStrokeIdx = 0
  private currentPointInStroke = 0
  private speed = 2
  private active = false
  private playing = false
  private exportingVideo = false
  private exportProgress = 0
  private exportStage: 'rendering' | 'finalizing' | '' = ''
  private exportCancelled = false
  private destroyed = false
  private rafId: number | null = null
  private lastFrameTs = 0
  private accumulatorMs = 0
  private readonly listeners = new Set<ReplayListener>()

  constructor (private readonly engine: CanvasEngine) {}

  subscribe (listener: ReplayListener): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => this.listeners.delete(listener)
  }

  getState (): ReplayState {
    return {
      active: this.active,
      playing: this.playing,
      progress: this.totalPoints > 0 ? this.currentPointGlobal / this.totalPoints : 0,
      speed: this.speed,
      currentStroke: this.strokes.length > 0 ? Math.min(this.strokes.length, this.currentStrokeIdx + 1) : 0,
      totalStrokes: this.strokes.length,
      exportingVideo: this.exportingVideo,
      exportProgress: this.exportProgress,
      exportStage: this.exportStage
    }
  }

  cancelVideoExport (): void {
    if (!this.exportingVideo) return
    this.exportCancelled = true
  }

  private emit (): void {
    const snapshot = this.getState()
    for (const l of this.listeners) l(snapshot)
  }

  private locateGlobalPoint (globalPt: number): { strokeIdx: number; pointInStroke: number } {
    let rem = Math.max(0, Math.min(this.totalPoints, Math.floor(globalPt)))
    for (let i = 0; i < this.strokes.length; i++) {
      const n = this.strokes[i].pointCount
      if (rem <= n) {
        return { strokeIdx: i, pointInStroke: rem }
      }
      rem -= n
    }
    const last = Math.max(0, this.strokes.length - 1)
    return { strokeIdx: last, pointInStroke: this.strokes[last]?.pointCount ?? 0 }
  }

  private syncCursorFromGlobal (): void {
    const loc = this.locateGlobalPoint(this.currentPointGlobal)
    this.currentStrokeIdx = loc.strokeIdx
    this.currentPointInStroke = loc.pointInStroke
  }

  private advanceOnePoint (): void {
    this.currentPointGlobal += 1
    this.currentPointInStroke += 1
    while (
      this.currentStrokeIdx < this.strokes.length - 1 &&
      this.currentPointInStroke > this.strokes[this.currentStrokeIdx].pointCount
    ) {
      this.currentPointInStroke -= this.strokes[this.currentStrokeIdx].pointCount
      this.currentStrokeIdx += 1
    }
  }

  enter (): boolean {
    const activeStrokes = this.engine.history.getActiveStrokes()
    if (activeStrokes.length === 0) return false

    this.strokes = activeStrokes
    this.totalPoints = activeStrokes.reduce((acc, s) => acc + s.pointCount, 0)
    if (this.totalPoints === 0) return false

    this.active = true
    this.playing = true
    this.currentPointGlobal = 0
    this.currentStrokeIdx = 0
    this.currentPointInStroke = 0
    this.accumulatorMs = 0
    this.lastFrameTs = performance.now()
    this.renderCurrentProgress()
    this.emit()
    this.scheduleTick()
    return true
  }

  exit (): void {
    this.stopRaf()
    this.active = false
    this.playing = false
    this.strokes = []
    this.totalPoints = 0
    this.currentPointGlobal = 0
    this.currentStrokeIdx = 0
    this.currentPointInStroke = 0
    // Restore the live static canvas cleanly
    this.engine.restoreAfterReplay()
    this.emit()
  }

  togglePlay (): void {
    if (!this.active) return
    if (this.playing) {
      this.playing = false
      this.stopRaf()
    } else {
      if (this.currentPointGlobal >= this.totalPoints) {
        this.currentPointGlobal = 0
        this.currentStrokeIdx = 0
        this.currentPointInStroke = 0
      }
      this.playing = true
      this.lastFrameTs = performance.now()
      this.accumulatorMs = 0
      this.scheduleTick()
    }
    this.emit()
  }

  setSpeed (speed: number): void {
    this.speed = speed
    this.emit()
  }

  seek (progress01: number): void {
    if (!this.active) return
    this.currentPointGlobal = Math.round(Math.max(0, Math.min(1, progress01)) * this.totalPoints)
    this.syncCursorFromGlobal()
    this.renderCurrentProgress()
    this.emit()
  }

  private stopRaf (): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
  }

  private scheduleTick (): void {
    this.stopRaf()
    this.rafId = window.requestAnimationFrame(this.onFrame)
  }

  private getCurrentPointDurationMs (): number {
    const stroke = this.strokes[this.currentStrokeIdx]
    if (!stroke || this.currentPointInStroke >= stroke.pointCount) return 10
    const dt = stroke.points[this.currentPointInStroke * STROKE_POINT_STRIDE + 5]
    // Use recorded dt clamped to [4ms, 32ms], or smooth 9ms fallback when dt is absent
    return dt > 0 ? Math.max(4, Math.min(32, dt)) : 9
  }

  private onFrame = (now: number): void => {
    this.rafId = null
    if (!this.active || !this.playing) return

    const elapsed = Math.min(64, Math.max(0, now - this.lastFrameTs))
    this.lastFrameTs = now
    this.accumulatorMs += elapsed * this.speed

    let advanced = false
    while (this.currentPointGlobal < this.totalPoints) {
      const needMs = this.getCurrentPointDurationMs()
      if (this.accumulatorMs < needMs) break
      this.accumulatorMs -= needMs
      this.advanceOnePoint()
      advanced = true
    }

    if (advanced) {
      this.renderCurrentProgress()
    }

    if (this.currentPointGlobal >= this.totalPoints) {
      this.playing = false
      this.emit()
      return
    }

    this.emit()
    this.scheduleTick()
  }

  private renderCurrentProgress (): void {
    this.engine.renderReplaySnapshot(this.strokes, this.currentStrokeIdx, this.currentPointInStroke)
  }

  /**
   * Exports a crisp 60fps timelapse video at the given speed multiplier (default 2x),
   * following the real recorded per-point timing (`dt`) just like live replay.
   * Uses native MediaRecorder by default (zero dependencies); pass an optional `createMuxer`
   * adapter to enable 1:1 HD hardware H.264 encoding via WebCodecs VideoEncoder.
   */
  async exportTimelapseVideo (
    speedMultiplier = 2,
    exportAspect: EXPORT_ASPECT = EXPORT_ASPECT.Original,
    includeCoverIntro = true,
    createMuxer?: VideoMuxerFactory
  ): Promise<Blob> {
    if (this.exportingVideo) {
      throw new Error('Video export is already in progress')
    }
    const strokes = this.engine.history.getActiveStrokes()
    if (strokes.length === 0) {
      throw new Error('Canvas is empty')
    }

    // Pause live replay during export so rAF loops don't compete
    if (this.playing) {
      this.playing = false
      this.stopRaf()
    }
    this.exportingVideo = true
    this.exportProgress = 0
    this.exportStage = 'rendering'
    this.exportCancelled = false
    this.emit()

    let lastProgressPct = -1
    const reportProgress = (ratio: number, stage: 'rendering' | 'finalizing' = 'rendering') => {
      const clamped = Math.max(0, Math.min(1, ratio))
      const pct = Math.round(clamped * 100)
      if (stage !== this.exportStage || pct !== lastProgressPct) {
        lastProgressPct = pct
        this.exportStage = stage
        this.exportProgress = clamped
        this.emit()
      }
    }

    let totalSimMs = 0
    for (const s of strokes) {
      const pts = s.points
      for (let i = 0; i < s.pointCount; i++) {
        const rawDt = pts[i * STROKE_POINT_STRIDE + 5]
        totalSimMs += rawDt > 0 ? Math.max(4, Math.min(32, rawDt)) : 9
      }
    }
    if (totalSimMs <= 0) totalSimMs = 1

    const tempCanvases: HTMLCanvasElement[] = []
    let stream: MediaStream | null = null

    try {
      await this.engine.ensureAllImageBitmaps()
      const allImages = this.engine.getImages()
      const underImages = allImages.filter(i => i.placement === 'under')
      const overImages = allImages.filter(i => i.placement === 'over')

      const framing = computeExportFraming(
        strokes,
        this.engine.getSize(),
        this.engine.getViewport(),
        this.engine.getPaperSize(),
        exportAspect,
        allImages
      )
      const width = framing.width
      const height = framing.height
      // Portrait mobile videos cap at 1920px long edge (1080x1920 / 1440x1920) for 100% iOS/WeChat/Douyin H.264 compatibility.
      // Landscape/square videos use 2x supersampling capped at 4K (3840px) so thin strokes stay crisp in YUV 4:2:0.
      const maxLongEdge = framing.isPortrait ? 1920 : 3840
      const baseDpr = framing.isPortrait ? 1 : 2
      const maxEdge = Math.max(width, height)
      const dpr = maxEdge * baseDpr > maxLongEdge ? maxLongEdge / maxEdge : baseDpr
      // H.264 (MP4) encoders require even pixel dimensions
      const pw = Math.max(2, Math.round(width * dpr) & ~1)
      const ph = Math.max(2, Math.round(height * dpr) & ~1)

      const recordCanvas = document.createElement('canvas')
      recordCanvas.width = pw
      recordCanvas.height = ph
      tempCanvases.push(recordCanvas)
      const ctx = recordCanvas.getContext('2d')
      if (!ctx) throw new Error('Unable to create recording canvas')

      const tempCanvas = document.createElement('canvas')
      tempCanvas.width = pw
      tempCanvas.height = ph
      tempCanvases.push(tempCanvas)
      const tempCtx = tempCanvas.getContext('2d') as CanvasRenderingContext2D

      const bgCanvas = document.createElement('canvas')
      bgCanvas.width = pw
      bgCanvas.height = ph
      tempCanvases.push(bgCanvas)
      const bgCtx = bgCanvas.getContext('2d') as CanvasRenderingContext2D
      const bgColor = this.engine.getBackgroundColor() || '#ffffff'
      const vp = framing.viewport
      // renderPaperTexture clears the canvas first, so paint the solid paper color behind it via destination-over
      renderPaperTexture(
        bgCtx,
        this.engine.getPaperTexture(),
        width,
        height,
        dpr,
        vp,
        bgColor
      )
      bgCtx.save()
      bgCtx.setTransform(1, 0, 0, 1, 0, 0)
      bgCtx.globalCompositeOperation = 'destination-over'
      bgCtx.fillStyle = bgColor
      bgCtx.fillRect(0, 0, pw, ph)
      bgCtx.restore()

      // Bake 'under' images (e.g. photos to sign on) directly onto the background canvas from Frame 1
      if (underImages.length > 0) {
        bgCtx.save()
        bgCtx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.offsetX, dpr * vp.offsetY)
        for (const imgItem of underImages) {
          const bmp = this.engine.getImageBitmap(imgItem.src)
          if (bmp) drawCanvasImageItem(bgCtx, imgItem, bmp)
        }
        bgCtx.restore()
      }

      const inkCanvas = document.createElement('canvas')
      inkCanvas.width = pw
      inkCanvas.height = ph
      tempCanvases.push(inkCanvas)
      const inkCtx = inkCanvas.getContext('2d') as CanvasRenderingContext2D

      const applyVp = (c: CanvasRenderingContext2D) => {
        c.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.offsetX, dpr * vp.offsetY)
      }
      applyVp(inkCtx)
      applyVp(tempCtx)

      const renderer = new BrushRenderer(strokes[0].config)
      renderer.setPaperSettings(this.engine.getPaperTexture(), this.engine.getPaperFriction())
      await ensureWatermarkReady()

      const paintComposite = (
        usesTemp: boolean,
        isVector = false,
        overAlpha = 0,
        overScale = 1
      ) => {
        ctx.drawImage(bgCanvas, 0, 0)
        ctx.drawImage(inkCanvas, 0, 0)
        if (isVector) {
          tempCtx.save()
          tempCtx.setTransform(1, 0, 0, 1, 0, 0)
          tempCtx.clearRect(0, 0, pw, ph)
          tempCtx.restore()
          applyVp(tempCtx)
          renderer.renderLiveVectorStroke(tempCtx)
          ctx.save()
          ctx.globalAlpha = usesTemp ? renderer.getLayerCompositeOpacity() : 1
          ctx.drawImage(tempCanvas, 0, 0)
          ctx.restore()
        } else if (usesTemp) {
          ctx.save()
          ctx.globalAlpha = renderer.getLayerCompositeOpacity()
          ctx.drawImage(tempCanvas, 0, 0)
          ctx.restore()
        }
        if (overAlpha > 0.002 && overImages.length > 0) {
          ctx.save()
          applyVp(ctx)
          for (const imgItem of overImages) {
            const bmp = this.engine.getImageBitmap(imgItem.src)
            if (bmp) drawCanvasImageItem(ctx, imgItem, bmp, overAlpha, overScale)
          }
          ctx.restore()
        }
        drawExportWatermark(ctx, width, height, bgColor, dpr, this.engine.getWatermark())
      }

      const speed = Math.max(0.25, speedMultiplier || 2)
      const fps = 60
      const frameSimMs = (1000 / fps) * speed

      // Pre-render the completed ink + over-images layer for the opening cover intro (if enabled)
      let paintCoverFrame: ((alpha: number) => void) | null = null
      if (includeCoverIntro) {
        const coverCanvas = document.createElement('canvas')
        coverCanvas.width = pw
        coverCanvas.height = ph
        tempCanvases.push(coverCanvas)
        const coverCtx = coverCanvas.getContext('2d') as CanvasRenderingContext2D
        applyVp(coverCtx)
        const coverRenderer = new BrushRenderer(strokes[0].config)
        coverRenderer.setPaperSettings(this.engine.getPaperTexture(), this.engine.getPaperFriction())
        for (const s of strokes) {
          coverRenderer.replayStroke(coverCtx, s, {
            canvas: tempCanvas,
            ctx: tempCtx,
            pixelRatio: dpr
          })
        }
        if (overImages.length > 0) {
          coverCtx.save()
          applyVp(coverCtx)
          for (const imgItem of overImages) {
            const bmp = this.engine.getImageBitmap(imgItem.src)
            if (bmp) drawCanvasImageItem(coverCtx, imgItem, bmp, 1, 1)
          }
          coverCtx.restore()
        }
        // Clear tempCanvas after pre-rendering so live replay starts pristine
        tempCtx.save()
        tempCtx.setTransform(1, 0, 0, 1, 0, 0)
        tempCtx.clearRect(0, 0, pw, ph)
        tempCtx.restore()
        applyVp(tempCtx)

        paintCoverFrame = (alpha: number) => {
          ctx.drawImage(bgCanvas, 0, 0)
          if (alpha > 0.002) {
            ctx.save()
            ctx.globalAlpha = alpha
            ctx.drawImage(coverCanvas, 0, 0)
            ctx.restore()
          }
          drawExportWatermark(ctx, width, height, bgColor, dpr, this.engine.getWatermark())
        }
      }

      // --- Path A: WebCodecs VideoEncoder + caller-provided muxer adapter (1:1 HD hardware MP4) ---
      if (createMuxer) {
        const encoderConfig = await this.pickWebCodecsConfig(pw, ph, fps)
        if (encoderConfig) {
          return await this.encodeWithWebCodecs({
            strokes,
            pw,
            ph,
            fps,
            frameSimMs,
            encoderConfig,
            createMuxer,
            recordCanvas,
            inkCtx,
            tempCtx,
            renderer,
            applyVp,
            paintComposite,
            paintCoverFrame,
            hasOverImages: overImages.length > 0,
            totalSimMs,
            reportProgress
          })
        }
      }

      // --- Path B: MediaRecorder fallback (with real dt timing) ---
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('Video export is not supported in this browser')
      }

      const pickMimeType = (): string => {
        const candidates = [
          'video/mp4;codecs=avc1.640033',
          'video/mp4;codecs=avc1.640028',
          'video/mp4;codecs=avc1.4D4028',
          'video/mp4;codecs=avc1',
          'video/mp4',
          'video/webm;codecs=vp9',
          'video/webm;codecs=vp8',
          'video/webm'
        ]
        for (const candidate of candidates) {
          if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(candidate)) {
            return candidate
          }
        }
        return ''
      }

      const mimeType = pickMimeType()
      const isMp4 = mimeType.toLowerCase().includes('mp4')
      stream = recordCanvas.captureStream(fps)
      const targetBps = isMp4
        ? Math.max(16_000_000, Math.min(28_000_000, Math.round(pw * ph * 6)))
        : Math.max(10_000_000, Math.min(20_000_000, Math.round(pw * ph * 4)))
      const recorderOpts: MediaRecorderOptions = { videoBitsPerSecond: targetBps }
      if (mimeType) recorderOpts.mimeType = mimeType
      const recorder = new MediaRecorder(stream, recorderOpts)
      const chunks: BlobPart[] = []
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data)
      }

      const stopped = new Promise<Blob>((resolve, reject) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || mimeType || 'video/mp4' }))
        recorder.onerror = () => reject(new Error('Video recording failed'))
      })

      if (paintCoverFrame) {
        paintCoverFrame(1)
      } else {
        paintComposite(false)
      }
      recorder.start()

      const waitFrameMs = 1000 / fps
      let nextFrameWall = performance.now() + waitFrameMs
      const yieldPacedFrame = async () => {
        const delay = nextFrameWall - performance.now()
        if (delay > 1) {
          await new Promise<void>(r => setTimeout(r, delay))
        } else {
          await new Promise<void>(r => setTimeout(r, 0))
        }
        nextFrameWall = Math.max(performance.now(), nextFrameWall) + waitFrameMs
      }

      if (paintCoverFrame) {
        const coverHoldFrames = Math.round(fps * 0.65)
        const coverFadeFrames = Math.round(fps * 0.25)
        for (let c = 0; c < coverHoldFrames; c++) {
          if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
          paintCoverFrame(1)
          await yieldPacedFrame()
        }
        for (let f = 0; f < coverFadeFrames; f++) {
          if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
          const t = (f + 1) / coverFadeFrames
          const ease = 1 - t * t * (3 - 2 * t)
          paintCoverFrame(ease)
          await yieldPacedFrame()
        }
      }

      let simAccMs = 0
      let elapsedSimMs = 0
      for (const stroke of strokes) {
        if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
        renderer.setConfig(stroke.config)
        const usesTemp = renderer.usesLayerOpacity()
        const isVector = renderer.usesVectorOutline()
        const drawCtx = usesTemp && !isVector ? tempCtx : inkCtx

        if (usesTemp && !isVector) {
          tempCtx.save()
          tempCtx.setTransform(1, 0, 0, 1, 0, 0)
          tempCtx.clearRect(0, 0, pw, ph)
          tempCtx.restore()
          applyVp(tempCtx)
        }

        const pts = stroke.points
        for (let i = 0; i < stroke.pointCount; i++) {
          if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
          const base = i * STROKE_POINT_STRIDE
          const pt = {
            x: pts[base],
            y: pts[base + 1],
            pressure: pts[base + 2],
            tiltX: pts[base + 3],
            tiltY: pts[base + 4]
          }
          if (i === 0) renderer.startLine(drawCtx, pt)
          else renderer.goLine(drawCtx, pt)

          const rawDt = pts[base + 5]
          const dtMs = rawDt > 0 ? Math.max(4, Math.min(32, rawDt)) : 9
          simAccMs += dtMs
          elapsedSimMs += dtMs

          while (simAccMs >= frameSimMs) {
            simAccMs -= frameSimMs
            paintComposite(usesTemp, isVector)
            reportProgress((elapsedSimMs / totalSimMs) * 0.94, 'rendering')
            await yieldPacedFrame()
          }
        }
        if (isVector && usesTemp) {
          tempCtx.save()
          tempCtx.setTransform(1, 0, 0, 1, 0, 0)
          tempCtx.clearRect(0, 0, pw, ph)
          tempCtx.restore()
          applyVp(tempCtx)
          renderer.endLine(tempCtx)
          inkCtx.save()
          inkCtx.setTransform(1, 0, 0, 1, 0, 0)
          inkCtx.globalAlpha = renderer.getLayerCompositeOpacity()
          inkCtx.drawImage(tempCanvas, 0, 0)
          inkCtx.restore()
          applyVp(inkCtx)
        } else {
          renderer.endLine(drawCtx)
          if (usesTemp) {
            inkCtx.save()
            inkCtx.setTransform(1, 0, 0, 1, 0, 0)
            inkCtx.globalAlpha = renderer.getLayerCompositeOpacity()
            inkCtx.drawImage(tempCanvas, 0, 0)
            inkCtx.restore()
            applyVp(inkCtx)
          }
        }
      }

      if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
      reportProgress(0.97, 'finalizing')
      // Hold final frame for 0.8s (with over-ink stamps visible)
      paintComposite(false, false, overImages.length > 0 ? 1 : 0, 1)
      await new Promise(r => setTimeout(r, 800))
      if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
      if (recorder.state !== 'inactive') {
        recorder.stop()
      }
      return await stopped
    } finally {
      stream?.getTracks().forEach(t => t.stop())
      for (const c of tempCanvases) {
        c.width = 0
        c.height = 0
      }
      this.exportingVideo = false
      this.exportProgress = 0
      this.exportStage = ''
      this.exportCancelled = false
      if (!this.destroyed) {
        this.emit()
      }
    }
  }

  private async pickWebCodecsConfig (
    width: number,
    height: number,
    fps: number
  ): Promise<VideoEncoderConfig | null> {
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
      return null
    }
    const bitrate = Math.max(20_000_000, Math.min(40_000_000, Math.round(width * height * 7)))
    const codecs = [
      'avc1.640034', // H.264 High Profile Level 5.2 (up to 4K60)
      'avc1.640033', // H.264 High Profile Level 5.1 (up to 4K30 / 2.5K60)
      'avc1.64002a', // H.264 High Profile Level 4.2 (1080p60)
      'avc1.4d0033', // H.264 Main Profile Level 5.1
      'avc1.420033'  // H.264 Baseline Profile Level 5.1
    ]
    const accelModes: HardwareAcceleration[] = ['prefer-hardware', 'no-preference']

    for (const hardwareAcceleration of accelModes) {
      for (const codec of codecs) {
        const config: VideoEncoderConfig = {
          codec,
          width,
          height,
          bitrate,
          framerate: fps,
          bitrateMode: 'variable',
          // Disable B-frames so timestamps are strictly monotonic for MP4 muxers
          latencyMode: 'realtime',
          hardwareAcceleration,
          avc: { format: 'avc' }
        }
        try {
          const support = await VideoEncoder.isConfigSupported(config)
          if (support.supported && support.config) {
            return support.config
          }
        } catch {
          // Try next codec candidate
        }
      }
    }
    return null
  }

  private async encodeWithWebCodecs (params: {
    strokes: StrokeData[]
    pw: number
    ph: number
    fps: number
    frameSimMs: number
    encoderConfig: VideoEncoderConfig
    createMuxer: VideoMuxerFactory
    recordCanvas: HTMLCanvasElement
    inkCtx: CanvasRenderingContext2D
    tempCtx: CanvasRenderingContext2D
    renderer: BrushRenderer
    applyVp: (c: CanvasRenderingContext2D) => void
    paintComposite: (usesTemp: boolean, isVector?: boolean, overAlpha?: number, overScale?: number) => void
    paintCoverFrame: ((alpha: number) => void) | null
    hasOverImages: boolean
    totalSimMs: number
    reportProgress: (ratio: number, stage?: 'rendering' | 'finalizing') => void
  }): Promise<Blob> {
    const {
      strokes,
      pw,
      ph,
      fps,
      frameSimMs,
      encoderConfig,
      createMuxer,
      recordCanvas,
      inkCtx,
      tempCtx,
      renderer,
      applyVp,
      paintComposite,
      paintCoverFrame,
      hasOverImages,
      totalSimMs,
      reportProgress
    } = params

    const muxer = await createMuxer({
      width: pw,
      height: ph,
      frameRate: fps
    })

    let encoderError: Error | null = null
    const encoder = new VideoEncoder({
      output: (chunk, meta) => {
        const patchedMeta: EncodedVideoChunkMetadata | undefined = meta?.decoderConfig
          ? {
              ...meta,
              decoderConfig: {
                ...meta.decoderConfig,
                colorSpace: meta.decoderConfig.colorSpace ?? {
                  primaries: 'bt709',
                  transfer: 'iec61966-2-1',
                  matrix: 'bt709',
                  fullRange: false
                }
              }
            }
          : meta
        muxer.addVideoChunk(chunk, patchedMeta)
      },
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err))
      }
    })
    encoder.configure(encoderConfig)

    const frameDurationUs = Math.round(1_000_000 / fps)
    let frameIndex = 0

    const pushFrame = async (durationMultiplier = 1): Promise<void> => {
      if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
      if (encoderError) throw encoderError
      while (encoder.encodeQueueSize > 8) {
        await new Promise<void>(r => setTimeout(r, 4))
        if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
        if (encoderError) throw encoderError
      }
      const timestamp = frameIndex * frameDurationUs
      const duration = frameDurationUs * durationMultiplier
      const frame = new VideoFrame(recordCanvas, { timestamp, duration })
      try {
        encoder.encode(frame, { keyFrame: frameIndex % (fps * 2) === 0 })
      } finally {
        frame.close()
      }
      frameIndex += durationMultiplier
      if (frameIndex % 15 === 0) {
        await new Promise<void>(r => setTimeout(r, 0))
      }
    }

    try {
      if (paintCoverFrame) {
        // Opening finished-artwork cover (0.65s hold + 0.25s smooth fade-out into blank paper)
        const coverHoldFrames = Math.round(fps * 0.65)
        const coverFadeFrames = Math.round(fps * 0.25)
        paintCoverFrame(1)
        for (let c = 0; c < coverHoldFrames; c++) {
          await pushFrame()
        }
        for (let f = 0; f < coverFadeFrames; f++) {
          const t = (f + 1) / coverFadeFrames
          const ease = 1 - t * t * (3 - 2 * t)
          paintCoverFrame(ease)
          await pushFrame()
        }
      } else {
        // Initial blank paper frame
        paintComposite(false)
        await pushFrame()
      }

      let simAccMs = 0
      let elapsedSimMs = 0
      for (const stroke of strokes) {
        if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
        renderer.setConfig(stroke.config)
        const usesTemp = renderer.usesLayerOpacity()
        const isVector = renderer.usesVectorOutline()
        const drawCtx = usesTemp && !isVector ? tempCtx : inkCtx

        if (usesTemp && !isVector) {
          tempCtx.save()
          tempCtx.setTransform(1, 0, 0, 1, 0, 0)
          tempCtx.clearRect(0, 0, pw, ph)
          tempCtx.restore()
          applyVp(tempCtx)
        }

        const pts = stroke.points
        for (let i = 0; i < stroke.pointCount; i++) {
          if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
          const base = i * STROKE_POINT_STRIDE
          const pt = {
            x: pts[base],
            y: pts[base + 1],
            pressure: pts[base + 2],
            tiltX: pts[base + 3],
            tiltY: pts[base + 4]
          }
          if (i === 0) renderer.startLine(drawCtx, pt)
          else renderer.goLine(drawCtx, pt)

          const rawDt = pts[base + 5]
          const dtMs = rawDt > 0 ? Math.max(4, Math.min(32, rawDt)) : 9
          simAccMs += dtMs
          elapsedSimMs += dtMs

          while (simAccMs >= frameSimMs) {
            simAccMs -= frameSimMs
            paintComposite(usesTemp, isVector)
            reportProgress((elapsedSimMs / totalSimMs) * 0.92, 'rendering')
            await pushFrame()
          }
        }
        if (isVector && usesTemp) {
          tempCtx.save()
          tempCtx.setTransform(1, 0, 0, 1, 0, 0)
          tempCtx.clearRect(0, 0, pw, ph)
          tempCtx.restore()
          applyVp(tempCtx)
          renderer.endLine(tempCtx)
          inkCtx.save()
          inkCtx.setTransform(1, 0, 0, 1, 0, 0)
          inkCtx.globalAlpha = renderer.getLayerCompositeOpacity()
          inkCtx.drawImage(tempCtx.canvas, 0, 0)
          inkCtx.restore()
          applyVp(inkCtx)
        } else {
          renderer.endLine(drawCtx)
          if (usesTemp) {
            inkCtx.save()
            inkCtx.setTransform(1, 0, 0, 1, 0, 0)
            inkCtx.globalAlpha = renderer.getLayerCompositeOpacity()
            inkCtx.drawImage(tempCtx.canvas, 0, 0)
            inkCtx.restore()
            applyVp(inkCtx)
          }
        }
      }

      // If the artwork has over-ink stamps/seals, press them in smoothly right after the final stroke!
      if (hasOverImages) {
        const stampFrames = Math.max(12, Math.round(fps * 0.42))
        for (let s = 0; s < stampFrames; s++) {
          const t = (s + 1) / stampFrames
          const ease = 1 - Math.pow(1 - t, 3)
          paintComposite(false, false, ease, 1.08 - 0.08 * ease)
          reportProgress(0.92 + (s / stampFrames) * 0.03, 'rendering')
          await pushFrame()
        }
      }

      // Hold the completed artwork cleanly for 0.8s (48 frames at 60fps)
      paintComposite(false, false, hasOverImages ? 1 : 0, 1)
      const holdFrames = Math.round(fps * 0.8)
      for (let h = 0; h < holdFrames; h++) {
        reportProgress(0.95 + (h / holdFrames) * 0.02, 'rendering')
        await pushFrame()
      }

      reportProgress(0.98, 'finalizing')
      await encoder.flush()
      if (this.destroyed || this.exportCancelled) throw new VideoExportCancelledError()
      if (encoderError) throw encoderError
      const output = await muxer.finalize()
      reportProgress(1, 'finalizing')
      if (output instanceof Blob) return output
      const bytes = output instanceof Uint8Array ? new Uint8Array(output) : output
      return new Blob([bytes], { type: muxer.mimeType ?? 'video/mp4' })
    } finally {
      if (encoder.state !== 'closed') {
        encoder.close()
      }
    }
  }

  destroy (): void {
    this.destroyed = true
    this.stopRaf()
    this.listeners.clear()
  }
}
