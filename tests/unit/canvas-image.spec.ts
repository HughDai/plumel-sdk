import { describe, expect, it } from 'vitest'
import { BRUSH_MODE, EXPORT_ASPECT, PEN_MODE } from '../../src/shared/constants'
import { STROKE_POINT_STRIDE, type CanvasImageItem, type DrawingDocument, type StrokeData } from '../../src/shared/types'
import { computeImageBBox, hitTestCanvasImage } from '../../src/core/canvas-image'
import { computeExportFraming } from '../../src/core/canvas-framing'
import { decodeFdraw, encodeFdraw } from '../../src/core/codec'
import { exportDocumentToSVG } from '../../src/core/svg-export'

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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

function makeImage (overrides: Partial<CanvasImageItem> = {}): CanvasImageItem {
  return {
    id: 'img_test_1',
    src: SAMPLE_PNG_DATA_URL,
    name: 'seal',
    naturalWidth: 200,
    naturalHeight: 200,
    x: 400,
    y: 300,
    width: 120,
    height: 80,
    rotation: 0,
    opacity: 0.9,
    placement: 'over',
    blendMode: 'removeWhite',
    ...overrides
  }
}

describe('canvas-image', () => {
  it('computes rotated bounding box and hit-tests rotated images accurately', () => {
    const img = makeImage({ x: 100, y: 100, width: 100, height: 40, rotation: Math.PI / 2 })
    const bbox = computeImageBBox(img)
    // Rotated 90deg: width becomes 40, height becomes 100
    expect(bbox[0]).toBeCloseTo(80, 3)
    expect(bbox[1]).toBeCloseTo(50, 3)
    expect(bbox[2]).toBeCloseTo(120, 3)
    expect(bbox[3]).toBeCloseTo(150, 3)

    expect(hitTestCanvasImage(img, 100, 145)).toBe(true)
    expect(hitTestCanvasImage(img, 145, 100)).toBe(false)
  })

  it('round-trips embedded images through .fdraw binary codec without affecting stroke-only files', async () => {
    const photo = makeImage({ id: 'img_photo', name: 'sunset', placement: 'under', blendMode: 'normal', opacity: 1 })
    const seal = makeImage({ id: 'img_seal', name: 'red-seal', placement: 'over', blendMode: 'removeWhite', rotation: 0.15 })
    const doc: DrawingDocument = {
      metadata: { width: 450, height: 800, backgroundColor: 'rgba(0, 34, 23, 1)' },
      strokes: [makeStroke('s1', 100, 200, 300, 500)],
      images: [photo, seal]
    }

    const bytes = await encodeFdraw(doc, { compress: true })
    const decoded = await decodeFdraw(bytes)

    expect(decoded.strokes).toHaveLength(1)
    expect(decoded.images).toHaveLength(2)
    expect(decoded.images![0]).toMatchObject({
      id: 'img_photo',
      placement: 'under',
      blendMode: 'normal',
      src: SAMPLE_PNG_DATA_URL
    })
    expect(decoded.images![1]).toMatchObject({
      id: 'img_seal',
      placement: 'over',
      blendMode: 'removeWhite',
      rotation: 0.15
    })

    // Stroke-only document should omit images field cleanly
    const plainBytes = await encodeFdraw({ metadata: doc.metadata, strokes: doc.strokes }, { compress: false })
    const plainDecoded = await decodeFdraw(plainBytes)
    expect(plainDecoded.images).toBeUndefined()
  })

  it('includes image bounding boxes when smart-framing into 9:16 portrait export', () => {
    const img = makeImage({ x: 600, y: 400, width: 400, height: 300, placement: 'under' })
    const res = computeExportFraming(
      [],
      { width: 1200, height: 800 },
      { scale: 1, offsetX: 0, offsetY: 0 },
      null,
      EXPORT_ASPECT.Portrait9x16,
      [img]
    )
    expect(res.width).toBe(1080)
    expect(res.height).toBe(1920)
    const mappedCx = img.x * res.viewport.scale + res.viewport.offsetX
    const mappedCy = img.y * res.viewport.scale + res.viewport.offsetY
    expect(mappedCx).toBeCloseTo(540, 1)
    expect(mappedCy).toBeCloseTo(960, 1)
  })

  it('places under-ink images before strokes and over-ink stamps after strokes in SVG export', () => {
    const underImg = makeImage({ id: 'u1', placement: 'under', src: 'data:image/png;base64,UNDER' })
    const overImg = makeImage({ id: 'o1', placement: 'over', src: 'data:image/png;base64,OVER' })
    const doc: DrawingDocument = {
      metadata: { width: 800, height: 600, backgroundColor: '#ffffff' },
      strokes: [makeStroke('s1', 100, 100, 300, 200)],
      images: [underImg, overImg]
    }
    const svg = exportDocumentToSVG(doc, true, EXPORT_ASPECT.Original)
    const underIdx = svg.indexOf('data:image/png;base64,UNDER')
    const strokeIdx = svg.indexOf('<path ')
    const overIdx = svg.indexOf('data:image/png;base64,OVER')
    expect(underIdx).toBeGreaterThan(-1)
    expect(strokeIdx).toBeGreaterThan(underIdx)
    expect(overIdx).toBeGreaterThan(strokeIdx)
  })
})
