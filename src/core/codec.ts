import { BRUSH_MODE, PEN_MODE, PRESSURE_CURVE } from '../shared/constants'
import {
  STROKE_POINT_STRIDE,
  type CanvasImageItem,
  type DrawingDocument,
  type StrokeConfig,
  type StrokeData
} from '../shared/types'
import { clamp } from '../shared/utils'
import { parseColorToRGBA, rgbaToCss } from './color'
import { computeStrokeBBox, createStrokeId } from './stroke'

/**
 * Custom compact binary format ".fdraw" (v1)
 *
 * File Header (24 bytes, little-endian):
 *   [0..3]   Magic: "FDRW" (0x46 0x44 0x52 0x57)
 *   [4..5]   Version: uint16 (1)
 *   [6..7]   Flags: uint16 (bit0: gzip, bit1: hasTilt, bit2: hasTime)
 *   [8..9]   CanvasWidth: uint16
 *   [10..11] CanvasHeight: uint16
 *   [12..15] BgColor: uint8[4] (R, G, B, A)
 *   [16..19] StrokeCount: uint32
 *   [20..23] Reserved: uint32
 *
 * Payload (optionally gzipped):
 *   For each stroke:
 *     Header (16 bytes):
 *       brushMode (u8), penMode (u8), opacity (u8: 0..255), strokeFlags (u8: bit0=sizeP, bit1=opacityP, bit2..3=curve),
 *       sizeQ (u16: size * 16), colorRGBA (4 * u8), pointCount (u32), reserved (u16)
 *     Point Columns (SoA + first-order Delta + ZigZag LEB128 Varint):
 *       dx[] (coord * 16), dy[] (coord * 16), dp[] (pressure * 8192)
 *       if hasTilt: dTiltX[], dTiltY[] (rounded int)
 *       if hasTime: dt[] (unsigned LEB128 ms)
 */

export const FDRAW_MAGIC = [0x46, 0x44, 0x52, 0x57] as const // "FDRW"
export const FDRAW_VERSION = 1
const HEADER_SIZE = 24
const STROKE_HEADER_SIZE = 16

export const MAX_FDRAW_INPUT_BYTES = 16 * 1024 * 1024 // 16 MB
export const MAX_FDRAW_PAYLOAD_BYTES = 32 * 1024 * 1024 // 32 MB
export const MAX_FDRAW_STROKES = 100_000
export const MAX_FDRAW_POINTS_PER_STROKE = 1_000_000
export const MAX_FDRAW_TOTAL_POINTS = 5_000_000

const FLAG_GZIP = 1 << 0
const FLAG_HAS_TILT = 1 << 1
const FLAG_HAS_TIME = 1 << 2
const FLAG_HAS_IMAGES = 1 << 3

const COORD_SCALE = 16
const PRESSURE_SCALE = 8192

// Preserve indices 0..7 for full backward compatibility with earlier .fdraw files
const BRUSH_MODE_LIST: BRUSH_MODE[] = [
  BRUSH_MODE.Circle,
  BRUSH_MODE.Chalk,
  BRUSH_MODE.Calligraphy,
  BRUSH_MODE.Square,
  BRUSH_MODE.FlexNib,
  BRUSH_MODE.ChineseBrush,
  BRUSH_MODE.Pencil,
  BRUSH_MODE.Highlighter,
  BRUSH_MODE.BrushPen,
  BRUSH_MODE.Crayon,
  BRUSH_MODE.Watercolor
]

const PEN_MODE_LIST: PEN_MODE[] = [
  PEN_MODE.Pen,
  PEN_MODE.Eraser
]

const PRESSURE_CURVE_LIST: PRESSURE_CURVE[] = [
  PRESSURE_CURVE.Linear,
  PRESSURE_CURVE.Soft,
  PRESSURE_CURVE.Hard
]

class ByteWriter {
  private buf: Uint8Array
  private pos = 0

  constructor (initialSize = 4096) {
    this.buf = new Uint8Array(initialSize)
  }

  private ensure (extra: number): void {
    if (this.pos + extra <= this.buf.length) return
    let nextLen = this.buf.length * 2
    while (nextLen < this.pos + extra) nextLen *= 2
    const next = new Uint8Array(nextLen)
    next.set(this.buf)
    this.buf = next
  }

  writeU8 (v: number): void {
    this.ensure(1)
    this.buf[this.pos++] = v & 0xff
  }

  writeU16 (v: number): void {
    this.ensure(2)
    this.buf[this.pos++] = v & 0xff
    this.buf[this.pos++] = (v >>> 8) & 0xff
  }

  writeU32 (v: number): void {
    this.ensure(4)
    this.buf[this.pos++] = v & 0xff
    this.buf[this.pos++] = (v >>> 8) & 0xff
    this.buf[this.pos++] = (v >>> 16) & 0xff
    this.buf[this.pos++] = (v >>> 24) & 0xff
  }

  writeVarUint (v: number): void {
    let val = v >>> 0
    this.ensure(5)
    while (val >= 0x80) {
      this.buf[this.pos++] = (val & 0x7f) | 0x80
      val >>>= 7
    }
    this.buf[this.pos++] = val
  }

  writeVarSint (v: number): void {
    const i32 = v | 0
    const zigzag = ((i32 << 1) ^ (i32 >> 31)) >>> 0
    this.writeVarUint(zigzag)
  }

  writeBytes (bytes: Uint8Array): void {
    this.ensure(bytes.length)
    this.buf.set(bytes, this.pos)
    this.pos += bytes.length
  }

  toUint8Array (): Uint8Array {
    return this.buf.slice(0, this.pos)
  }
}

class ByteReader {
  private pos = 0

  constructor (private readonly buf: Uint8Array) {}

  get remaining (): number {
    return this.buf.length - this.pos
  }

  private check (need: number): void {
    if (this.pos + need > this.buf.length) {
      throw new Error('Unexpected end of .fdraw binary data')
    }
  }

  readU8 (): number {
    this.check(1)
    return this.buf[this.pos++]
  }

  readU16 (): number {
    this.check(2)
    const v = this.buf[this.pos] | (this.buf[this.pos + 1] << 8)
    this.pos += 2
    return v >>> 0
  }

  readU32 (): number {
    this.check(4)
    const v =
      this.buf[this.pos] |
      (this.buf[this.pos + 1] << 8) |
      (this.buf[this.pos + 2] << 16) |
      (this.buf[this.pos + 3] << 24)
    this.pos += 4
    return v >>> 0
  }

  readVarUint (): number {
    let result = 0
    let shift = 0
    while (true) {
      this.check(1)
      const byte = this.buf[this.pos++]
      result |= (byte & 0x7f) << shift
      if ((byte & 0x80) === 0) break
      shift += 7
      if (shift > 35) throw new Error('Malformed varint in .fdraw data')
    }
    return result >>> 0
  }

  readVarSint (): number {
    const zigzag = this.readVarUint()
    return (zigzag >>> 1) ^ -(zigzag & 1)
  }

  readBytes (len: number): Uint8Array {
    this.check(len)
    const slice = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return slice
  }
}

async function gzipCompress (data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function gzipDecompress (
  data: Uint8Array,
  maxBytes = MAX_FDRAW_PAYLOAD_BYTES
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Current environment does not support DecompressionStream("gzip")')
  }
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('gzip'))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel('Decompressed payload exceeds safety limit')
        throw new Error(`Decompressed .fdraw payload exceeds ${maxBytes} bytes limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface EncodeOptions {
  compress?: boolean
}

export async function encodeFdraw (doc: DrawingDocument, options: EncodeOptions = {}): Promise<Uint8Array> {
  const wantCompress = options.compress !== false

  // Detect optional tilt & time channels across strokes
  let hasTilt = false
  let hasTime = false
  for (const stroke of doc.strokes) {
    const pts = stroke.points
    for (let i = 0; i < stroke.pointCount; i++) {
      const base = i * STROKE_POINT_STRIDE
      if (!hasTilt && (pts[base + 3] !== 0 || pts[base + 4] !== 0)) hasTilt = true
      if (!hasTime && pts[base + 5] !== 0) hasTime = true
      if (hasTilt && hasTime) break
    }
    if (hasTilt && hasTime) break
  }

  const payloadWriter = new ByteWriter(Math.max(1024, doc.strokes.length * 128))

  for (const stroke of doc.strokes) {
    const cfg = stroke.config
    const brushIdx = Math.max(0, BRUSH_MODE_LIST.indexOf(cfg.brushMode))
    const penIdx = Math.max(0, PEN_MODE_LIST.indexOf(cfg.penMode))
    const curveIdx = Math.max(0, PRESSURE_CURVE_LIST.indexOf(cfg.pressureCurve ?? PRESSURE_CURVE.Linear))
    const opacityByte = clamp(Math.round(cfg.opacity * 255), 0, 255)
    const strokeFlags =
      (cfg.hasSizePressure ? 1 : 0) |
      (cfg.hasOpacityPressure ? 2 : 0) |
      ((curveIdx & 0x03) << 2)
    const sizeQ = clamp(Math.round(cfg.size * COORD_SCALE), 1, 65535)
    const rgba = parseColorToRGBA(cfg.color)

    // 16-byte stroke header
    payloadWriter.writeU8(brushIdx)
    payloadWriter.writeU8(penIdx)
    payloadWriter.writeU8(opacityByte)
    payloadWriter.writeU8(strokeFlags)
    payloadWriter.writeU16(sizeQ)
    payloadWriter.writeU8(rgba.r)
    payloadWriter.writeU8(rgba.g)
    payloadWriter.writeU8(rgba.b)
    payloadWriter.writeU8(clamp(Math.round(rgba.a * 255), 0, 255))
    payloadWriter.writeU32(stroke.pointCount)
    payloadWriter.writeU16(0)

    const pts = stroke.points
    const n = stroke.pointCount

    // SoA column 1: x (delta + zigzag varint)
    let prevX = 0
    for (let i = 0; i < n; i++) {
      const qx = Math.round(pts[i * STROKE_POINT_STRIDE] * COORD_SCALE)
      payloadWriter.writeVarSint(qx - prevX)
      prevX = qx
    }

    // SoA column 2: y
    let prevY = 0
    for (let i = 0; i < n; i++) {
      const qy = Math.round(pts[i * STROKE_POINT_STRIDE + 1] * COORD_SCALE)
      payloadWriter.writeVarSint(qy - prevY)
      prevY = qy
    }

    // SoA column 3: pressure
    let prevP = 0
    for (let i = 0; i < n; i++) {
      const qp = Math.round(clamp(pts[i * STROKE_POINT_STRIDE + 2], 0, 1) * PRESSURE_SCALE)
      payloadWriter.writeVarSint(qp - prevP)
      prevP = qp
    }

    // Optional tilt columns
    if (hasTilt) {
      let prevTx = 0
      for (let i = 0; i < n; i++) {
        const qtx = Math.round(pts[i * STROKE_POINT_STRIDE + 3])
        payloadWriter.writeVarSint(qtx - prevTx)
        prevTx = qtx
      }
      let prevTy = 0
      for (let i = 0; i < n; i++) {
        const qty = Math.round(pts[i * STROKE_POINT_STRIDE + 4])
        payloadWriter.writeVarSint(qty - prevTy)
        prevTy = qty
      }
    }

    // Optional dt column (ms)
    if (hasTime) {
      for (let i = 0; i < n; i++) {
        const dt = Math.max(0, Math.round(pts[i * STROKE_POINT_STRIDE + 5]))
        payloadWriter.writeVarUint(dt)
      }
    }
  }

  const images = doc.images && doc.images.length > 0 ? doc.images : null
  const hasImages = Boolean(images && images.length > 0)
  if (hasImages && images) {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(images))
    payloadWriter.writeU32(jsonBytes.length)
    payloadWriter.writeBytes(jsonBytes)
  }

  const rawPayload = payloadWriter.toUint8Array()
  let finalPayload = rawPayload
  let isCompressed = false

  if (wantCompress && rawPayload.length > 0) {
    const compressed = await gzipCompress(rawPayload)
    if (compressed && compressed.length < rawPayload.length) {
      finalPayload = compressed
      isCompressed = true
    }
  }

  let flags = 0
  if (isCompressed) flags |= FLAG_GZIP
  if (hasTilt) flags |= FLAG_HAS_TILT
  if (hasTime) flags |= FLAG_HAS_TIME
  if (hasImages) flags |= FLAG_HAS_IMAGES

  const output = new Uint8Array(HEADER_SIZE + finalPayload.length)
  const headerView = new DataView(output.buffer, 0, HEADER_SIZE)
  const bg = parseColorToRGBA(doc.metadata.backgroundColor)

  output[0] = FDRAW_MAGIC[0]
  output[1] = FDRAW_MAGIC[1]
  output[2] = FDRAW_MAGIC[2]
  output[3] = FDRAW_MAGIC[3]
  headerView.setUint16(4, FDRAW_VERSION, true)
  headerView.setUint16(6, flags, true)
  headerView.setUint16(8, clamp(Math.round(doc.metadata.width), 0, 65535), true)
  headerView.setUint16(10, clamp(Math.round(doc.metadata.height), 0, 65535), true)
  output[12] = bg.r
  output[13] = bg.g
  output[14] = bg.b
  output[15] = clamp(Math.round(bg.a * 255), 0, 255)
  headerView.setUint32(16, doc.strokes.length, true)
  headerView.setUint32(20, 0, true)

  output.set(finalPayload, HEADER_SIZE)
  return output
}

export function isFdrawBinary (data: Uint8Array): boolean {
  return (
    data.length >= HEADER_SIZE &&
    data[0] === FDRAW_MAGIC[0] &&
    data[1] === FDRAW_MAGIC[1] &&
    data[2] === FDRAW_MAGIC[2] &&
    data[3] === FDRAW_MAGIC[3]
  )
}

export async function decodeFdraw (input: ArrayBuffer | Uint8Array): Promise<DrawingDocument> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength > MAX_FDRAW_INPUT_BYTES) {
    throw new Error(`.fdraw file exceeds maximum allowed size (${MAX_FDRAW_INPUT_BYTES} bytes)`)
  }
  if (!isFdrawBinary(bytes)) {
    throw new Error('Invalid .fdraw file header')
  }

  const headerView = new DataView(bytes.buffer, bytes.byteOffset, HEADER_SIZE)
  const version = headerView.getUint16(4, true)
  if (version !== FDRAW_VERSION) {
    throw new Error(`Unsupported .fdraw version: ${version}`)
  }

  const flags = headerView.getUint16(6, true)
  const width = headerView.getUint16(8, true)
  const height = headerView.getUint16(10, true)
  const bgColor = rgbaToCss({
    r: bytes[12],
    g: bytes[13],
    b: bytes[14],
    a: bytes[15] / 255
  })
  const strokeCount = headerView.getUint32(16, true)
  if (strokeCount > MAX_FDRAW_STROKES) {
    throw new Error(`Stroke count (${strokeCount}) exceeds safety limit (${MAX_FDRAW_STROKES})`)
  }

  const hasGzip = (flags & FLAG_GZIP) !== 0
  const hasTilt = (flags & FLAG_HAS_TILT) !== 0
  const hasTime = (flags & FLAG_HAS_TIME) !== 0

  const rawSlice = bytes.subarray(HEADER_SIZE)
  const payload = hasGzip ? await gzipDecompress(rawSlice, MAX_FDRAW_PAYLOAD_BYTES) : rawSlice
  if (payload.byteLength > MAX_FDRAW_PAYLOAD_BYTES) {
    throw new Error(`Uncompressed .fdraw payload exceeds safety limit (${MAX_FDRAW_PAYLOAD_BYTES} bytes)`)
  }

  // Each stroke requires at least STROKE_HEADER_SIZE bytes
  if (strokeCount * STROKE_HEADER_SIZE > payload.byteLength) {
    throw new Error('Truncated .fdraw payload: declared stroke count exceeds data length')
  }

  const minBytesPerPoint = 3 + (hasTilt ? 2 : 0) + (hasTime ? 1 : 0)
  const reader = new ByteReader(payload)
  const strokes: StrokeData[] = []
  let totalPoints = 0

  for (let s = 0; s < strokeCount; s++) {
    const brushIdx = reader.readU8()
    const penIdx = reader.readU8()
    const opacityByte = reader.readU8()
    const strokeFlags = reader.readU8()
    const sizeQ = reader.readU16()
    const r = reader.readU8()
    const g = reader.readU8()
    const b = reader.readU8()
    const a = reader.readU8()
    const pointCount = reader.readU32()
    reader.readU16() // reserved

    if (pointCount > MAX_FDRAW_POINTS_PER_STROKE) {
      throw new Error(`Stroke point count (${pointCount}) exceeds safety limit (${MAX_FDRAW_POINTS_PER_STROKE})`)
    }
    totalPoints += pointCount
    if (totalPoints > MAX_FDRAW_TOTAL_POINTS) {
      throw new Error(`Total point count exceeds safety limit (${MAX_FDRAW_TOTAL_POINTS})`)
    }
    if (pointCount * minBytesPerPoint > reader.remaining) {
      throw new Error('Truncated .fdraw payload: declared point count exceeds remaining bytes')
    }

    const config: StrokeConfig = {
      brushMode: BRUSH_MODE_LIST[brushIdx] ?? BRUSH_MODE.Circle,
      penMode: PEN_MODE_LIST[penIdx] ?? PEN_MODE.Pen,
      opacity: opacityByte / 255,
      hasSizePressure: (strokeFlags & 1) !== 0,
      hasOpacityPressure: (strokeFlags & 2) !== 0,
      pressureCurve: PRESSURE_CURVE_LIST[(strokeFlags >>> 2) & 0x03] ?? PRESSURE_CURVE.Linear,
      size: sizeQ / COORD_SCALE,
      color: rgbaToCss({ r, g, b, a: a / 255 })
    }

    const points = new Float32Array(pointCount * STROKE_POINT_STRIDE)

    let accX = 0
    for (let i = 0; i < pointCount; i++) {
      accX += reader.readVarSint()
      points[i * STROKE_POINT_STRIDE] = accX / COORD_SCALE
    }

    let accY = 0
    for (let i = 0; i < pointCount; i++) {
      accY += reader.readVarSint()
      points[i * STROKE_POINT_STRIDE + 1] = accY / COORD_SCALE
    }

    let accP = 0
    for (let i = 0; i < pointCount; i++) {
      accP += reader.readVarSint()
      points[i * STROKE_POINT_STRIDE + 2] = clamp(accP / PRESSURE_SCALE, 0, 1)
    }

    if (hasTilt) {
      let accTx = 0
      for (let i = 0; i < pointCount; i++) {
        accTx += reader.readVarSint()
        points[i * STROKE_POINT_STRIDE + 3] = accTx
      }
      let accTy = 0
      for (let i = 0; i < pointCount; i++) {
        accTy += reader.readVarSint()
        points[i * STROKE_POINT_STRIDE + 4] = accTy
      }
    }

    if (hasTime) {
      for (let i = 0; i < pointCount; i++) {
        points[i * STROKE_POINT_STRIDE + 5] = reader.readVarUint()
      }
    }

    strokes.push({
      id: createStrokeId(),
      config,
      points,
      pointCount,
      bbox: computeStrokeBBox(points, pointCount, config.size)
    })
  }

  let images: CanvasImageItem[] | undefined
  if ((flags & FLAG_HAS_IMAGES) !== 0) {
    const jsonLen = reader.readU32()
    const rawJson = reader.readBytes(jsonLen)
    const parsed = JSON.parse(new TextDecoder().decode(rawJson))
    if (Array.isArray(parsed)) {
      images = parsed
        .filter((item): item is CanvasImageItem =>
          Boolean(
            item &&
            typeof item === 'object' &&
            typeof item.src === 'string' &&
            item.src.startsWith('data:image/')
          )
        )
        .map((item) => ({
          id: typeof item.id === 'string' && item.id ? item.id : `img_${Math.random().toString(36).slice(2, 8)}`,
          src: item.src,
          name: typeof item.name === 'string' ? item.name : 'image',
          naturalWidth: Math.max(1, Number(item.naturalWidth) || 1),
          naturalHeight: Math.max(1, Number(item.naturalHeight) || 1),
          x: Number.isFinite(item.x) ? item.x : width / 2,
          y: Number.isFinite(item.y) ? item.y : height / 2,
          width: Math.max(8, Number(item.width) || 120),
          height: Math.max(8, Number(item.height) || 120),
          rotation: Number.isFinite(item.rotation) ? item.rotation : 0,
          opacity: clamp(Number.isFinite(item.opacity) ? item.opacity : 1, 0.05, 1),
          placement: item.placement === 'over' ? 'over' : 'under',
          blendMode: item.blendMode === 'removeWhite' ? 'removeWhite' : 'normal'
        }))
    }
  }

  return {
    metadata: {
      width,
      height,
      backgroundColor: bgColor
    },
    strokes,
    ...(images && images.length > 0 ? { images } : {})
  }
}

/**
 * Serializes a DrawingDocument into a readable, portable JSON string.
 */
export function serializeDocumentToJSON (doc: DrawingDocument): string {
  const payload = {
    version: FDRAW_VERSION,
    metadata: { ...doc.metadata },
    strokes: doc.strokes.map((s) => ({
      id: s.id,
      config: { ...s.config },
      pointCount: s.pointCount,
      points: Array.from(s.points.subarray(0, s.pointCount * STROKE_POINT_STRIDE))
    })),
    ...(doc.images && doc.images.length > 0 ? { images: doc.images.map(img => ({ ...img })) } : {})
  }
  return JSON.stringify(payload)
}

/**
 * Deserializes a JSON string (created by serializeDocumentToJSON) back into a DrawingDocument.
 */
export function deserializeDocumentFromJSON (json: string): DrawingDocument {
  const parsed = JSON.parse(json) as {
    metadata?: { width?: number; height?: number; backgroundColor?: string }
    strokes?: Array<{
      id?: string
      config?: Partial<StrokeConfig>
      pointCount?: number
      points?: number[]
    }>
    images?: CanvasImageItem[]
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.metadata) {
    throw new Error('Invalid Plumel JSON document: missing metadata')
  }
  const width = Math.max(1, Math.round(Number(parsed.metadata.width) || 1280))
  const height = Math.max(1, Math.round(Number(parsed.metadata.height) || 720))
  const backgroundColor = typeof parsed.metadata.backgroundColor === 'string'
    ? parsed.metadata.backgroundColor
    : '#002217'

  const strokes: StrokeData[] = []
  if (Array.isArray(parsed.strokes)) {
    if (parsed.strokes.length > MAX_FDRAW_STROKES) {
      throw new Error(`Invalid Plumel JSON document: stroke count exceeds limit (${MAX_FDRAW_STROKES})`)
    }
    for (const raw of parsed.strokes) {
      if (!raw || !Array.isArray(raw.points)) continue
      const pointCount = Math.min(
        Math.floor(raw.points.length / STROKE_POINT_STRIDE),
        Number.isFinite(raw.pointCount) ? Math.max(0, Math.floor(raw.pointCount!)) : Infinity
      )
      if (pointCount <= 0) continue
      const points = new Float32Array(pointCount * STROKE_POINT_STRIDE)
      for (let i = 0; i < points.length; i++) {
        const v = Number(raw.points[i])
        points[i] = Number.isFinite(v) ? v : 0
      }
      const cfg = raw.config ?? {}
      const config: StrokeConfig = {
        size: Math.max(0.5, Number(cfg.size) || 4),
        color: typeof cfg.color === 'string' ? cfg.color : '#ffffff',
        opacity: clamp(Number.isFinite(cfg.opacity) ? Number(cfg.opacity) : 1, 0, 1),
        penMode: cfg.penMode === PEN_MODE.Eraser ? PEN_MODE.Eraser : PEN_MODE.Pen,
        brushMode: (Object.values(BRUSH_MODE) as string[]).includes(String(cfg.brushMode))
          ? (cfg.brushMode as BRUSH_MODE)
          : BRUSH_MODE.FlexNib,
        hasSizePressure: cfg.hasSizePressure !== false,
        hasOpacityPressure: Boolean(cfg.hasOpacityPressure),
        pressureCurve: (Object.values(PRESSURE_CURVE) as string[]).includes(String(cfg.pressureCurve))
          ? (cfg.pressureCurve as PRESSURE_CURVE)
          : PRESSURE_CURVE.Linear
      }
      strokes.push({
        id: typeof raw.id === 'string' && raw.id ? raw.id : createStrokeId(),
        config,
        points,
        pointCount,
        bbox: computeStrokeBBox(points, pointCount, config.size)
      })
    }
  }

  const images = Array.isArray(parsed.images) && parsed.images.length > 0
    ? parsed.images.map(img => ({ ...img }))
    : undefined

  return {
    metadata: { width, height, backgroundColor },
    strokes,
    ...(images ? { images } : {})
  }
}
