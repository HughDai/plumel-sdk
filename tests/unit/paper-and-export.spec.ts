import { describe, expect, it } from 'vitest'
import { getPaperHeightMap, samplePaperHeight } from '../../src/core/paper-texture'
import { PaperFrictionFilter } from '../../src/core/paper-friction'
import { exportDocumentToSVG } from '../../src/core/svg-export'
import { StrokeBuilder } from '../../src/core/stroke'
import {
  computeChineseBrushMetrics,
  computeChineseTailTaper,
  stepBrushPressure
} from '../../src/core/brush-engine'
import {
  buildOutlineFromSamples,
  isVectorOutlineBrush,
  outlineToSvgElement
} from '../../src/core/stroke-outline'
import { BRUSH_MODE, PAPER_TEXTURE, PEN_MODE } from '../../src/shared/constants'

describe('Paper texture, friction dynamics, and SVG export', () => {
  it('generates deterministic seamless paper height maps in [0, 1]', () => {
    for (const mode of Object.values(PAPER_TEXTURE)) {
      const map = getPaperHeightMap(mode)
      expect(map.length).toBe(256 * 256)
      const h1 = samplePaperHeight(mode, 12.4, 88.9)
      const h2 = samplePaperHeight(mode, 12.4 + 256, 88.9 - 256)
      expect(h1).toBe(h2)
      expect(h1).toBeGreaterThanOrEqual(0)
      expect(h1).toBeLessThanOrEqual(1)
    }
  })

  it('PaperFrictionFilter applies stronger drag under heavier pressure and rougher paper', () => {
    const lightFilter = new PaperFrictionFilter()
    lightFilter.apply(0, 0, 0.2, PAPER_TEXTURE.Smooth, 60)
    const pLight = lightFilter.apply(100, 0, 0.2, PAPER_TEXTURE.Smooth, 60)

    const heavyFilter = new PaperFrictionFilter()
    heavyFilter.apply(0, 0, 0.9, PAPER_TEXTURE.Rough, 60)
    const pHeavy = heavyFilter.apply(100, 0, 0.9, PAPER_TEXTURE.Rough, 60)

    // Heavier pressure on rough paper resists motion more (travels shorter initial step)
    expect(pHeavy.x).toBeLessThan(pLight.x)
    expect(pHeavy.x).toBeGreaterThan(0)
  })

  it('exportDocumentToSVG produces valid SVG markup with background and paths', () => {
    const b = new StrokeBuilder({
      size: 6,
      color: 'rgba(255, 0, 0, 1)',
      opacity: 1,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.FlexNib,
      hasSizePressure: true,
      hasOpacityPressure: false
    })
    b.push({ x: 10, y: 10, pressure: 0.2 })
    b.push({ x: 50, y: 80, pressure: 0.8 })
    b.push({ x: 90, y: 20, pressure: 0.3 })

    const svg = exportDocumentToSVG({
      metadata: { width: 800, height: 600, backgroundColor: 'rgba(0, 34, 23, 1)' },
      strokes: [b.build()]
    })

    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"')
    expect(svg).toContain('<rect width="800" height="600" fill="rgba(0, 34, 23, 1)" />')
    expect(svg).toContain('<path d="M ')
    expect(svg).toContain('https://plumel.hughdai.com')
    expect(svg).toContain('Plumel')
    expect(svg).toContain('fill-opacity="0.05"')
    expect(svg).toContain('fill-opacity="0.065"')
    expect(svg).toContain('</svg>')
  })

  it('exportDocumentToSVG sanitizes backgroundColor and renders eraser strokes as SVG masks', () => {
    const pen1 = new StrokeBuilder({
      size: 6,
      color: '#ff0000',
      opacity: 1,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.Circle,
      hasSizePressure: false,
      hasOpacityPressure: false
    })
    pen1.push({ x: 10, y: 10, pressure: 1 })
    pen1.push({ x: 100, y: 10, pressure: 1 })

    const eraser = new StrokeBuilder({
      size: 12,
      color: '#ffffff',
      opacity: 1,
      penMode: PEN_MODE.Eraser,
      brushMode: BRUSH_MODE.Circle,
      hasSizePressure: false,
      hasOpacityPressure: false
    })
    eraser.push({ x: 50, y: 0, pressure: 1 })
    eraser.push({ x: 50, y: 30, pressure: 1 })

    const pen2 = new StrokeBuilder({
      size: 4,
      color: '#00ff00',
      opacity: 1,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.Circle,
      hasSizePressure: false,
      hasOpacityPressure: false
    })
    pen2.push({ x: 20, y: 40, pressure: 1 })
    pen2.push({ x: 80, y: 40, pressure: 1 })

    const svg = exportDocumentToSVG({
      metadata: {
        width: 400,
        height: 300,
        backgroundColor: '" onload="alert(1)'
      },
      strokes: [pen1.build(), eraser.build(), pen2.build()]
    })

    // Background color injection neutralized into safe rgba fallback
    expect(svg).not.toContain('onload=')
    expect(svg).toContain('<rect width="400" height="300" fill="rgba(0, 0, 0, 1)" />')
    // Interleaved eraser uses <mask> with userSpaceOnUse wrapping pen1 while pen2 appears outside the mask
    expect(svg).toContain('<mask id="erase-mask-1" maskUnits="userSpaceOnUse" x="0" y="0" width="400" height="300">')
    expect(svg).toContain('mask="url(#erase-mask-1)"')
    expect(svg).toContain('fill="#000000"')
    expect(svg).toContain('fill="rgba(0, 255, 0, 1)"')
  })

  it('ChineseBrush physics: asymmetric pressure inertia responds faster on press than lift', () => {
    const attack = stepBrushPressure(0.2, 0.8) // delta +0.6
    const release = stepBrushPressure(0.8, 0.2) // delta -0.6
    const attackDelta = attack - 0.2
    const releaseDelta = 0.8 - release
    expect(attackDelta).toBeGreaterThan(releaseDelta)
    expect(attack).toBeGreaterThan(0.5)
    expect(release).toBeGreaterThan(0.55)
  })

  it('ChineseBrush physics: velocity thinning swells slow pauses and thins fast sweeps with smooth dryness', () => {
    const slowWet = computeChineseBrushMetrics(7, 0.65, 2, 1.0, true, 0.3)
    const fastSweep = computeChineseBrushMetrics(7, 0.65, 28, 1.0, true, 0.3)
    const depletedInk = computeChineseBrushMetrics(7, 0.45, 10, 0.25, true, 0.3)

    expect(slowWet.radius).toBeGreaterThan(fastSweep.radius * 1.4)
    expect(slowWet.dryness).toBe(0)
    expect(fastSweep.dryness).toBeGreaterThan(0.3)
    expect(fastSweep.dryness).toBeLessThanOrEqual(1)
    expect(depletedInk.dryness).toBeGreaterThan(0.25)
  })

  it('ChineseBrush physics: smart tail taper sharpens fast flicks but keeps slow stops rounded', () => {
    const deliberateStop = computeChineseTailTaper(3.0, 8, 7)
    const fastFlick = computeChineseTailTaper(22.0, 6, 7)

    expect(deliberateStop.length).toBe(0)
    expect(deliberateStop.steps).toBe(0)
    expect(fastFlick.length).toBeGreaterThan(10)
    expect(fastFlick.steps).toBeGreaterThanOrEqual(16)
    expect(fastFlick.minRadius).toBeLessThanOrEqual(0.22)
  })

  it('Vector stroke outline builds finite, smooth Bezier contours for all 6 vector brushes including BrushPen', () => {
    const vectorModes = [
      BRUSH_MODE.Circle,
      BRUSH_MODE.FlexNib,
      BRUSH_MODE.Calligraphy,
      BRUSH_MODE.BrushPen,
      BRUSH_MODE.Square,
      BRUSH_MODE.Highlighter
    ]
    const samples = [
      { x: 10, y: 20, pressure: 0.2, tiltX: 0, tiltY: 0 },
      { x: 50, y: 80, pressure: 0.9, tiltX: 10, tiltY: -10 },
      { x: 90, y: 20, pressure: 0.3, tiltX: 0, tiltY: 0 },
      { x: 55, y: 85, pressure: 0.85, tiltX: 5, tiltY: 5 }
    ]

    for (const brushMode of vectorModes) {
      const cfg = {
        size: 10,
        color: '#ff2222',
        opacity: 1,
        penMode: PEN_MODE.Pen,
        brushMode,
        hasSizePressure: true,
        hasOpacityPressure: false
      }
      expect(isVectorOutlineBrush(cfg)).toBe(true)

      const outline = buildOutlineFromSamples(samples, cfg, false)
      expect(outline.kind).toBe('polygon')
      if (outline.kind === 'polygon') {
        expect(outline.points.length).toBeGreaterThan(20)
        for (const p of outline.points) {
          expect(Number.isFinite(p.x)).toBe(true)
          expect(Number.isFinite(p.y)).toBe(true)
        }
      }

      const svgEl = outlineToSvgElement(outline, 'rgba(255, 34, 34, 1)', '')
      expect(svgEl).toContain('<path d="M ')
      expect(svgEl).toContain(' Q ')
      expect(svgEl).toContain(' Z"')
    }

    // Texture brushes & opacity-pressure strokes stay on stamp path
    for (const stampMode of [BRUSH_MODE.ChineseBrush, BRUSH_MODE.Crayon, BRUSH_MODE.Watercolor]) {
      expect(isVectorOutlineBrush({
        size: 10,
        color: '#000',
        opacity: 1,
        penMode: PEN_MODE.Pen,
        brushMode: stampMode,
        hasSizePressure: true,
        hasOpacityPressure: false
      })).toBe(false)
    }
    expect(isVectorOutlineBrush({
      size: 10,
      color: '#000',
      opacity: 1,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.FlexNib,
      hasSizePressure: true,
      hasOpacityPressure: true
    })).toBe(false)

    // Single-point Circle tap produces a crisp circle outline
    const dot = buildOutlineFromSamples(
      [{ x: 42, y: 24, pressure: 0.8, tiltX: 0, tiltY: 0 }],
      {
        size: 10,
        color: '#000',
        opacity: 1,
        penMode: PEN_MODE.Pen,
        brushMode: BRUSH_MODE.Circle,
        hasSizePressure: true,
        hasOpacityPressure: false
      }
    )
    expect(dot.kind).toBe('circle')
  })
})
