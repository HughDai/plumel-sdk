import {
  BRUSH_MODE,
  GUIDELINE_MODE,
  PAPER_TEXTURE,
  PEN_MODE,
  PRESSURE_CURVE
} from './constants'

export interface Vector2d {
  x: number
  y: number
}

export interface Segment extends Vector2d {
  length: number
}

export interface Point extends Vector2d {
  spacing: number
  dir?: Vector2d
}

export interface PressurePoint extends Vector2d {
  pressure: number
  tiltX?: number
  tiltY?: number
  twist?: number
  timestamp?: number
}

export interface RGBA {
  r: number
  g: number
  b: number
  a: number // 0..1
}

/** [minX, minY, maxX, maxY] */
export type BBox = [number, number, number, number]

export interface StrokeConfig {
  size: number // diameter in logical px
  color: string
  opacity: number // 0..1
  penMode: PEN_MODE
  brushMode: BRUSH_MODE
  hasSizePressure: boolean
  hasOpacityPressure: boolean
  pressureCurve?: PRESSURE_CURVE
}

/**
 * Compact TypedArray-backed stroke representation.
 * Each point occupies STROKE_POINT_STRIDE (6) float32 slots:
 * [x, y, pressure, tiltX, tiltY, dt]
 */
export const STROKE_POINT_STRIDE = 6

export interface StrokeData {
  id: string
  config: StrokeConfig
  points: Float32Array
  pointCount: number
  bbox: BBox
}

export type CanvasImagePlacement = 'under' | 'over'
export type CanvasImageBlendMode = 'normal' | 'removeWhite'

export interface CanvasImageItem {
  id: string
  src: string // data URL (image/webp or image/png)
  name: string
  naturalWidth: number
  naturalHeight: number
  /** Center position in world coordinates */
  x: number
  y: number
  /** Logical dimensions in world coordinates */
  width: number
  height: number
  /** Rotation in radians */
  rotation: number
  /** 0.05..1 */
  opacity: number
  /** 'under' = below ink (photo), 'over' = above ink (stamp/seal) */
  placement: CanvasImagePlacement
  /** 'multiply' turns white backgrounds transparent on light paper */
  blendMode: CanvasImageBlendMode
}

export interface DocumentMetadata {
  width: number
  height: number
  backgroundColor: string
}

export interface DrawingDocument {
  metadata: DocumentMetadata
  strokes: StrokeData[]
  images?: CanvasImageItem[]
}

export interface StageConfig {
  size: number
  opacity: number
  penMode: PEN_MODE
  brushMode: BRUSH_MODE
  guidelineMode: GUIDELINE_MODE
  paperTexture: PAPER_TEXTURE
  paperFriction: number
  soundEnabled: boolean
  soundVolume: number
  colors: {
    brush: string
    layer: string
  }
  hasSizePressure: boolean
  hasOpacityPressure: boolean
  pressureCurve: PRESSURE_CURVE
  pressureThreshold: number
  penOnly: boolean
  simulateMousePressure: boolean
  stabilizer: number
}

export type Nullable<T> = T | null
