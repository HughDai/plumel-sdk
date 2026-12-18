import { CANVAS_ASPECT, EXPORT_ASPECT, PEN_MODE } from '../shared/constants'
import type { BBox, CanvasImageItem, StrokeData } from '../shared/types'
import { computeImageBBox } from './canvas-image'
import { mergeBBoxes } from './stroke'
import { clamp } from '../shared/utils'

export interface PaperSize {
  width: number
  height: number
}

export interface FramingViewport {
  scale: number
  offsetX: number
  offsetY: number
}

export interface ExportFramingResult {
  width: number
  height: number
  viewport: FramingViewport
  isPortrait: boolean
}

/**
 * Logical 1x CSS-pixel paper dimensions for natural pen-tablet writing feel
 * (matching Fullscreen's 1x brush-size calibration and avoiding sub-pixel hairline faintness).
 */
export const CANVAS_ASPECT_SIZES: Record<Exclude<CANVAS_ASPECT, CANVAS_ASPECT.Free>, PaperSize> = {
  [CANVAS_ASPECT.Portrait9x16]: { width: 450, height: 800 },
  [CANVAS_ASPECT.Portrait3x4]: { width: 540, height: 720 },
  [CANVAS_ASPECT.Square1x1]: { width: 640, height: 640 },
  [CANVAS_ASPECT.Landscape16x9]: { width: 960, height: 540 }
}

/**
 * Physical HD export resolutions (lossless vector re-render targets for PNG / SVG / MP4).
 */
export const EXPORT_ASPECT_SIZES: Record<Exclude<EXPORT_ASPECT, EXPORT_ASPECT.Original>, PaperSize> = {
  [EXPORT_ASPECT.Portrait9x16]: { width: 1080, height: 1920 },
  [EXPORT_ASPECT.Portrait3x4]: { width: 1080, height: 1440 },
  [EXPORT_ASPECT.Square1x1]: { width: 1280, height: 1280 },
  [EXPORT_ASPECT.Landscape16x9]: { width: 1920, height: 1080 }
}

/** Legacy 2x preset dimensions recognized when opening older .fdraw files */
const LEGACY_PRESET_SIZES: Record<Exclude<CANVAS_ASPECT, CANVAS_ASPECT.Free>, PaperSize> = {
  [CANVAS_ASPECT.Portrait9x16]: { width: 1080, height: 1920 },
  [CANVAS_ASPECT.Portrait3x4]: { width: 1080, height: 1440 },
  [CANVAS_ASPECT.Square1x1]: { width: 1200, height: 1200 },
  [CANVAS_ASPECT.Landscape16x9]: { width: 1920, height: 1080 }
}

export function getCanvasPresetSize (aspect: CANVAS_ASPECT): PaperSize | null {
  if (aspect === CANVAS_ASPECT.Free) return null
  return { ...CANVAS_ASPECT_SIZES[aspect] }
}

export function detectCanvasAspectFromSize (width: number, height: number): CANVAS_ASPECT {
  const w = Math.round(width)
  const h = Math.round(height)
  for (const [aspect, size] of Object.entries(CANVAS_ASPECT_SIZES) as [Exclude<CANVAS_ASPECT, CANVAS_ASPECT.Free>, PaperSize][]) {
    if (size.width === w && size.height === h) {
      return aspect
    }
  }
  for (const [aspect, size] of Object.entries(LEGACY_PRESET_SIZES) as [Exclude<CANVAS_ASPECT, CANVAS_ASPECT.Free>, PaperSize][]) {
    if (size.width === w && size.height === h) {
      return aspect
    }
  }
  return CANVAS_ASPECT.Free
}

/**
 * Computes the viewport transform to display a fixed paper sheet inside the browser stage.
 * - 'contain': fits the entire sheet comfortably within Header/Dock safe margins (capped at 1:1 CSS scale).
 * - 'width': zooms the sheet to a comfortable writing width (ideal for Wacom tablets on portrait sheets).
 */
export function computePaperFitViewport (
  paperW: number,
  paperH: number,
  viewW: number,
  viewH: number,
  mode: 'contain' | 'width' = 'contain'
): FramingViewport {
  const pw = Math.max(1, paperW)
  const ph = Math.max(1, paperH)
  const vw = Math.max(1, viewW)
  const vh = Math.max(1, viewH)

  const padTop = 78
  const padBottom = 112
  const padX = vw < 720 ? 18 : 42

  const availW = Math.max(120, vw - padX * 2)
  const availH = Math.max(120, vh - padTop - padBottom)

  if (mode === 'width') {
    const targetDisplayW = Math.min(availW, Math.max(availW * 0.64, Math.min(pw * 1.6, 820)))
    const scale = clamp(targetDisplayW / pw, 0.5, 2.5)
    const scaledW = pw * scale
    const scaledH = ph * scale
    const offsetX = (vw - scaledW) / 2
    const offsetY = scaledH <= availH ? padTop + (availH - scaledH) / 2 : padTop + 10
    return { scale, offsetX, offsetY }
  }

  const scale = clamp(Math.min(availW / pw, availH / ph, 1), 0.15, 1)
  const scaledW = pw * scale
  const scaledH = ph * scale
  return {
    scale,
    offsetX: (vw - scaledW) / 2,
    offsetY: padTop + (availH - scaledH) / 2
  }
}

/**
 * Computes target dimensions and world-to-export viewport transform for PNG / SVG / MP4 exports.
 * - When `targetAspect === Original`:
 *   - Fixed paper exports at its full physical HD resolution (lossless vector scale from 1x logical paper).
 *   - Free fullscreen canvas exports the current viewport canvas.
 * - When `targetAspect !== Original`:
 *   - Tightly frames all visible ink strokes centered inside the chosen aspect ratio with editorial padding.
 */
export function computeExportFraming (
  strokes: readonly StrokeData[],
  sourceSize: PaperSize,
  sourceViewport: FramingViewport,
  paperRect: PaperSize | null,
  targetAspect: EXPORT_ASPECT,
  images: readonly CanvasImageItem[] = []
): ExportFramingResult {
  if (targetAspect === EXPORT_ASPECT.Original) {
    if (paperRect) {
      const detected = detectCanvasAspectFromSize(paperRect.width, paperRect.height)
      if (detected !== CANVAS_ASPECT.Free) {
        const exportTarget = EXPORT_ASPECT_SIZES[detected as unknown as Exclude<EXPORT_ASPECT, EXPORT_ASPECT.Original>]
        const scale = exportTarget.width / Math.max(1, paperRect.width)
        return {
          width: exportTarget.width,
          height: exportTarget.height,
          viewport: { scale, offsetX: 0, offsetY: 0 },
          isPortrait: exportTarget.height > exportTarget.width
        }
      }
      return {
        width: paperRect.width,
        height: paperRect.height,
        viewport: { scale: 1, offsetX: 0, offsetY: 0 },
        isPortrait: paperRect.height > paperRect.width
      }
    }
    return {
      width: Math.max(1, Math.round(sourceSize.width)),
      height: Math.max(1, Math.round(sourceSize.height)),
      viewport: { ...sourceViewport },
      isPortrait: sourceSize.height > sourceSize.width
    }
  }

  const target = EXPORT_ASPECT_SIZES[targetAspect]
  const inkStrokes = strokes.filter(s => s.config.penMode === PEN_MODE.Pen && s.pointCount > 0)
  const active = inkStrokes.length > 0 ? inkStrokes : strokes.filter(s => s.pointCount > 0)
  const allBBoxes: BBox[] = [
    ...active.map(s => s.bbox),
    ...images.map(img => computeImageBBox(img))
  ]
  const merged = mergeBBoxes(allBBoxes)

  if (!merged) {
    const srcW = paperRect ? paperRect.width : Math.max(1, sourceSize.width)
    const srcH = paperRect ? paperRect.height : Math.max(1, sourceSize.height)
    const scale = Math.min(target.width / srcW, target.height / srcH)
    return {
      width: target.width,
      height: target.height,
      viewport: {
        scale,
        offsetX: (target.width - srcW * scale) / 2,
        offsetY: (target.height - srcH * scale) / 2
      },
      isPortrait: target.height > target.width
    }
  }

  const contentW = Math.max(24, merged[2] - merged[0])
  const contentH = Math.max(24, merged[3] - merged[1])
  const padX = target.width * 0.1
  const padY = target.height * 0.11
  const availW = Math.max(100, target.width - padX * 2)
  const availH = Math.max(100, target.height - padY * 2)

  // Cap upscale so a single small signature doesn't blow up unnaturally huge
  const scale = clamp(Math.min(availW / contentW, availH / contentH, 2.2), 0.15, 4)
  const cx = (merged[0] + merged[2]) / 2
  const cy = (merged[1] + merged[3]) / 2

  return {
    width: target.width,
    height: target.height,
    viewport: {
      scale,
      offsetX: target.width / 2 - cx * scale,
      offsetY: target.height / 2 - cy * scale
    },
    isPortrait: target.height > target.width
  }
}
