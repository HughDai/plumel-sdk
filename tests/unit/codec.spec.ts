import { describe, expect, it } from 'vitest'
import { decodeFdraw, deserializeDocumentFromJSON, encodeFdraw, isFdrawBinary, serializeDocumentToJSON } from '../../src/core/codec'
import { StrokeBuilder } from '../../src/core/stroke'
import { ACTIVE_BRUSH_MODES, BRUSH_MODE, PEN_MODE, PRESSURE_CURVE } from '../../src/shared/constants'
import { STROKE_POINT_STRIDE, type DrawingDocument } from '../../src/shared/types'

describe('.fdraw binary codec', () => {
  it('round-trips strokes with subpixel coordinates, 8192 pressure, tilt, and timing', async () => {
    const builder = new StrokeBuilder({
      size: 14.5,
      color: 'rgba(200, 45, 90, 0.8)',
      opacity: 0.75,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.Calligraphy,
      hasSizePressure: true,
      hasOpacityPressure: true,
      pressureCurve: PRESSURE_CURVE.Soft
    })

    builder.push({ x: -120.25, y: 40.5, pressure: 0.125, tiltX: -20, tiltY: 15, timestamp: 1000 })
    builder.push({ x: 350.75, y: 210.125, pressure: 0.65, tiltX: -18, tiltY: 12, timestamp: 1008 })
    builder.push({ x: 2400.0, y: -50.5, pressure: 0.99, tiltX: 0, tiltY: 5, timestamp: 1020 })

    const doc: DrawingDocument = {
      metadata: {
        width: 1920,
        height: 1080,
        backgroundColor: 'rgba(0, 34, 23, 1)'
      },
      strokes: [builder.build()]
    }

    const encoded = await encodeFdraw(doc, { compress: true })
    expect(isFdrawBinary(encoded)).toBe(true)

    const decoded = await decodeFdraw(encoded)
    expect(decoded.metadata.width).toBe(1920)
    expect(decoded.metadata.height).toBe(1080)
    expect(decoded.metadata.backgroundColor).toBe('rgba(0, 34, 23, 1)')
    expect(decoded.strokes).toHaveLength(1)

    const s = decoded.strokes[0]
    expect(s.pointCount).toBe(3)
    expect(s.config.brushMode).toBe(BRUSH_MODE.Calligraphy)
    expect(s.config.penMode).toBe(PEN_MODE.Pen)
    expect(s.config.pressureCurve).toBe(PRESSURE_CURVE.Soft)
    expect(s.config.hasSizePressure).toBe(true)
    expect(s.config.hasOpacityPressure).toBe(true)
    expect(s.config.size).toBeCloseTo(14.5, 1)
    expect(s.config.opacity).toBeCloseTo(0.75, 2)

    expect(s.points[0]).toBeCloseTo(-120.25, 1)
    expect(s.points[1]).toBeCloseTo(40.5, 1)
    expect(s.points[2]).toBeCloseTo(0.125, 3)
    expect(s.points[3]).toBe(-20)
    expect(s.points[4]).toBe(15)
    expect(s.points[5]).toBe(0)

    const p2 = 2 * STROKE_POINT_STRIDE
    expect(s.points[p2]).toBeCloseTo(2400.0, 1)
    expect(s.points[p2 + 1]).toBeCloseTo(-50.5, 1)
    expect(s.points[p2 + 2]).toBeCloseTo(0.99, 3)
    expect(s.points[p2 + 5]).toBe(12)
  })

  it('round-trips documents via portable JSON serialization', () => {
    const builder = new StrokeBuilder({
      size: 8,
      color: 'rgba(255, 255, 255, 1)',
      opacity: 0.9,
      penMode: PEN_MODE.Pen,
      brushMode: BRUSH_MODE.FlexNib,
      hasSizePressure: true,
      hasOpacityPressure: false,
      pressureCurve: PRESSURE_CURVE.Linear
    })
    builder.push({ x: 12.5, y: 24.25, pressure: 0.4, tiltX: 5, tiltY: -3, timestamp: 100 })
    builder.push({ x: 112.5, y: 84.75, pressure: 0.85, tiltX: 7, tiltY: -1, timestamp: 120 })

    const doc: DrawingDocument = {
      metadata: { width: 1280, height: 720, backgroundColor: '#002217' },
      strokes: [builder.build()]
    }

    const json = serializeDocumentToJSON(doc)
    const restored = deserializeDocumentFromJSON(json)
    expect(restored.metadata).toEqual(doc.metadata)
    expect(restored.strokes).toHaveLength(1)
    expect(restored.strokes[0].pointCount).toBe(2)
    expect(restored.strokes[0].points[0]).toBeCloseTo(12.5, 4)
    expect(restored.strokes[0].points[STROKE_POINT_STRIDE + 2]).toBeCloseTo(0.85, 4)
  })

  it('round-trips all active and legacy brush modes cleanly in .fdraw binary', async () => {
    const allModes = Object.values(BRUSH_MODE)
    expect(ACTIVE_BRUSH_MODES).toHaveLength(6)
    expect(allModes).toHaveLength(11)

    const strokes = allModes.map((mode, idx) => {
      const b = new StrokeBuilder({
        size: 6 + idx,
        color: '#ffffff',
        opacity: 0.9,
        penMode: PEN_MODE.Pen,
        brushMode: mode,
        hasSizePressure: true,
        hasOpacityPressure: false,
        pressureCurve: PRESSURE_CURVE.Linear
      })
      b.push({ x: 10 * idx, y: 20, pressure: 0.3 })
      b.push({ x: 10 * idx + 30, y: 60, pressure: 0.8 })
      return b.build()
    })

    const encoded = await encodeFdraw({
      metadata: { width: 1280, height: 720, backgroundColor: '#002217' },
      strokes
    })
    const decoded = await decodeFdraw(encoded)
    expect(decoded.strokes.map(s => s.config.brushMode)).toEqual(allModes)
  })

  it('rejects non-.fdraw or corrupted binary files cleanly', async () => {
    const nonFdraw = new TextEncoder().encode('{"not": "fdraw"}')
    await expect(decodeFdraw(nonFdraw)).rejects.toThrow()

    const corruptedBin = new Uint8Array([0x46, 0x44, 0x52, 0x57, 1, 0, 0, 0])
    await expect(decodeFdraw(corruptedBin)).rejects.toThrow()
  })

  it('rejects forged headers with absurd strokeCount or pointCount before allocating memory', async () => {
    // 24-byte header with strokeCount = 0xffffffff (no gzip)
    const hugeStrokes = new Uint8Array(24)
    hugeStrokes.set([0x46, 0x44, 0x52, 0x57], 0)
    const view1 = new DataView(hugeStrokes.buffer)
    view1.setUint16(4, 1, true)
    view1.setUint16(6, 0, true)
    view1.setUint32(16, 0xffffffff, true)
    await expect(decodeFdraw(hugeStrokes)).rejects.toThrow(/safety limit/i)

    // 24-byte header + 16-byte stroke header claiming 50,000,000 points
    const hugePoints = new Uint8Array(40)
    hugePoints.set([0x46, 0x44, 0x52, 0x57], 0)
    const view2 = new DataView(hugePoints.buffer)
    view2.setUint16(4, 1, true)
    view2.setUint16(6, 0, true)
    view2.setUint32(16, 1, true) // 1 stroke
    view2.setUint32(24 + 10, 50_000_000, true) // pointCount
    await expect(decodeFdraw(hugePoints)).rejects.toThrow(/safety limit/i)

    // 24-byte header + 16-byte stroke header claiming 500 points with 0 remaining bytes
    const truncatedPts = new Uint8Array(40)
    truncatedPts.set([0x46, 0x44, 0x52, 0x57], 0)
    const view3 = new DataView(truncatedPts.buffer)
    view3.setUint16(4, 1, true)
    view3.setUint16(6, 0, true)
    view3.setUint32(16, 1, true)
    view3.setUint32(24 + 10, 500, true)
    await expect(decodeFdraw(truncatedPts)).rejects.toThrow(/Truncated/i)
  })
})
