export {
  decodeFdraw,
  deserializeDocumentFromJSON,
  encodeFdraw,
  FDRAW_MAGIC,
  FDRAW_VERSION,
  isFdrawBinary,
  MAX_FDRAW_INPUT_BYTES,
  MAX_FDRAW_PAYLOAD_BYTES,
  MAX_FDRAW_POINTS_PER_STROKE,
  MAX_FDRAW_STROKES,
  MAX_FDRAW_TOTAL_POINTS,
  serializeDocumentToJSON
} from './core/codec'
export type {
  BBox,
  CanvasImageItem,
  DrawingDocument,
  PressurePoint,
  StrokeConfig,
  StrokeData
} from './shared/types'
