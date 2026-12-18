import { EXPORT_ASPECT } from './shared/constants'
import type { DrawingDocument } from './shared/types'
import { exportDocumentToSVG as rawExportDocumentToSVG } from './core/svg-export'
import type { WatermarkOptions } from './core/watermark'

export { EXPORT_ASPECT } from './shared/constants'
export type { WatermarkOptions } from './core/watermark'

export interface ExportSvgOptions {
  includeBackground?: boolean
  aspect?: EXPORT_ASPECT
  bitmapLookup?: (src: string) => HTMLImageElement | null
  /** Defaults to false (no watermark) for third-party usage. */
  watermark?: WatermarkOptions | false
}

export function exportDocumentToSVG (
  doc: DrawingDocument,
  options: ExportSvgOptions = {}
): string {
  return rawExportDocumentToSVG(
    doc,
    options.includeBackground ?? true,
    options.aspect ?? EXPORT_ASPECT.Original,
    options.bitmapLookup,
    options.watermark ?? false
  )
}
