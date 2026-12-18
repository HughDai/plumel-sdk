import { describe, expect, it } from 'vitest'
import { BRUSH_MODE, CANVAS_ASPECT, EXPORT_ASPECT, PEN_MODE } from '../../src/shared/constants'
import { STROKE_POINT_STRIDE, type StrokeData } from '../../src/shared/types'
import {
  computeExportFraming,
  computePaperFitViewport,
  detectCanvasAspectFromSize,
  getCanvasPresetSize
} from '../../src/core/canvas-framing'
import { exportDocumentToSVG } from '../../src/core/svg-export'
import { CommandHistory } from '../../src/core/history'

function makeStroke (id: string, x0: number, y0: number, x1: number, y1: number): StrokeData {
  const points = new Float32Array(2 * STROKE_POINT_STRIDE)
  points[0] = x0
  points[1] = y0
  points[2] = 0.6
  points[STROKE_POINT_STRIDE] = x1
  points[STROKE_POINT_STRIDE + 1] = y1
  points[STROKE_POINT_STRIDE + 2] = 0.6
  return {
    id,
    config: {
      size: 6,
      color: 'rgba(255, 0, 0, 1)',
      opacity: 1,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.FlexNib,
      hasSizePressure: true,
      hasOpacityPressure: false
    },
    points,
    pointCount: 2,
    bbox: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
  }
}

describe('canvas-framing', () => {
  it('round-trips fixed canvas presets and detects Free otherwise', () => {
    for (const aspect of [
      CANVAS_ASPECT.Portrait9x16,
      CANVAS_ASPECT.Portrait3x4,
      CANVAS_ASPECT.Square1x1,
      CANVAS_ASPECT.Landscape16x9
    ]) {
      const size = getCanvasPresetSize(aspect)
      expect(size).not.toBeNull()
      expect(detectCanvasAspectFromSize(size!.width, size!.height)).toBe(aspect)
    }
    expect(getCanvasPresetSize(CANVAS_ASPECT.Free)).toBeNull()
    expect(detectCanvasAspectFromSize(1440, 900)).toBe(CANVAS_ASPECT.Free)
  })

  it('fits a 9:16 logical portrait paper (450x800) near 1:1 on a 1440x900 screen with safe margins', () => {
    const contain = computePaperFitViewport(450, 800, 1440, 900, 'contain')
    expect(contain.scale).toBeGreaterThan(0.85)
    expect(contain.scale).toBeLessThanOrEqual(1)
    expect(contain.offsetY).toBeGreaterThanOrEqual(78)
    expect(contain.offsetY + 800 * contain.scale).toBeLessThanOrEqual(900 - 110)

    const fitW = computePaperFitViewport(450, 800, 1440, 900, 'width')
    expect(fitW.scale).toBeGreaterThan(contain.scale)
  })

  it('exports 1x logical 9:16 paper (450x800) at full 1080x1920 HD via lossless 2.4x vector scale', () => {
    const strokes = [makeStroke('s1', 80, 160, 360, 620)]
    const res = computeExportFraming(
      strokes,
      { width: 1440, height: 900 },
      { scale: 1.8, offsetX: -120, offsetY: -300 },
      { width: 450, height: 800 },
      EXPORT_ASPECT.Original
    )
    expect(res.width).toBe(1080)
    expect(res.height).toBe(1920)
    expect(res.isPortrait).toBe(true)
    expect(res.viewport.scale).toBeCloseTo(2.4, 3)
    expect(res.viewport.offsetX).toBe(0)
    expect(res.viewport.offsetY).toBe(0)
  })

  it('smart-frames wide landscape strokes centered inside a 9:16 mobile portrait frame', () => {
    const strokes = [makeStroke('s1', 100, 300, 1300, 500)]
    const res = computeExportFraming(
      strokes,
      { width: 1440, height: 900 },
      { scale: 1, offsetX: 0, offsetY: 0 },
      null,
      EXPORT_ASPECT.Portrait9x16
    )
    expect(res.width).toBe(1080)
    expect(res.height).toBe(1920)
    expect(res.isPortrait).toBe(true)

    // Mapped stroke center (700, 400) should land exactly at (540, 960)
    const mappedCx = 700 * res.viewport.scale + res.viewport.offsetX
    const mappedCy = 400 * res.viewport.scale + res.viewport.offsetY
    expect(mappedCx).toBeCloseTo(540, 1)
    expect(mappedCy).toBeCloseTo(960, 1)

    // Left and right edges stay within 10% horizontal padding
    const mappedLeft = 100 * res.viewport.scale + res.viewport.offsetX
    const mappedRight = 1300 * res.viewport.scale + res.viewport.offsetX
    expect(mappedLeft).toBeGreaterThanOrEqual(108 - 0.5)
    expect(mappedRight).toBeLessThanOrEqual(1080 - 108 + 0.5)
  })

  it('exports framed 9:16 SVG with target dimensions and transform group', () => {
    const doc = {
      metadata: { width: 1440, height: 900, backgroundColor: '#002217' },
      strokes: [makeStroke('s1', 200, 300, 1200, 500)]
    }
    const svg = exportDocumentToSVG(doc, true, EXPORT_ASPECT.Portrait9x16)
    expect(svg).toContain('width="1080" height="1920" viewBox="0 0 1080 1920"')
    expect(svg).toContain('<g transform="translate(')
  })

  it('translates all strokes cleanly and losslessly across aspect ratio round-trips', () => {
    const history = new CommandHistory('#002217', 10)
    const s = makeStroke('s1', 100, 200, 900, 400)
    history.push({ type: 'addStroke', stroke: s })

    // Simulate Free (1440x900) -> 9:16 (450x800) -> Free (1440x900) center-aligned translation
    const dx1 = 450 / 2 - 1440 / 2
    const dy1 = 800 / 2 - 900 / 2
    history.translateAllStrokes(dx1, dy1)
    const mid = history.getActiveStrokes()[0]
    expect(mid.config.size).toBe(6)
    expect(mid.bbox[2] - mid.bbox[0]).toBe(800)

    history.translateAllStrokes(-dx1, -dy1)
    const restored = history.getActiveStrokes()[0]
    expect(restored.points[0]).toBe(100)
    expect(restored.points[1]).toBe(200)
    expect(restored.bbox).toEqual([100, 200, 900, 400])
    expect(restored.config.size).toBe(6)
  })
})
