import { BRUSH_MODE, CANVAS_ASPECT, EXPORT_ASPECT, PEN_MODE } from '../shared/constants'
import type { CanvasImageItem, DrawingDocument, StrokeData } from '../shared/types'
import { parseColorToRGBA, rgbaToCss } from './color'
import { getWhiteRemovedDataURL } from './canvas-image'
import { computeExportFraming, detectCanvasAspectFromSize } from './canvas-framing'
import { buildOutlineFromStroke, outlineToSvgElement } from './stroke-outline'
import { buildSvgWatermarkElement, type WatermarkOptions } from './watermark'

function fmt (n: number): string {
  return Number.isFinite(n) ? Number(n.toFixed(2)).toString() : '0'
}

function buildImageSvgElement (
  item: CanvasImageItem,
  bitmapLookup?: (src: string) => HTMLImageElement | null
): string {
  const href = item.blendMode === 'removeWhite' && bitmapLookup
    ? getWhiteRemovedDataURL(item.src, bitmapLookup(item.src))
    : item.src
  const deg = (item.rotation || 0) * (180 / Math.PI)
  const rotPart = Math.abs(deg) > 0.01 ? ` rotate(${fmt(deg)})` : ''
  const opacityAttr = item.opacity < 0.999 ? ` opacity="${fmt(item.opacity)}"` : ''
  return `<image href="${href}" x="${fmt(-item.width / 2)}" y="${fmt(-item.height / 2)}" width="${fmt(item.width)}" height="${fmt(item.height)}" transform="translate(${fmt(item.x)} ${fmt(item.y)})${rotPart}"${opacityAttr} preserveAspectRatio="none" />`
}

/**
 * Builds the smooth quadratic-Bezier SVG element (`<path>` or `<circle>`) for a stroke,
 * sharing the exact same Catmull-Rom + superellipse nib outline math as the Canvas renderer.
 * When `maskFill` is provided (for eraser strokes inside an SVG `<mask>`), renders solid black.
 */
function buildStrokeSvgGeometry (stroke: StrokeData, maskFill?: string): string {
  if (stroke.pointCount <= 0) return ''

  const cfg = stroke.config
  const isMask = maskFill !== undefined
  const rgba = parseColorToRGBA(cfg.color)
  const fill = isMask ? maskFill : rgbaToCss({ r: rgba.r, g: rgba.g, b: rgba.b, a: 1 })
  const baseOpacity = isMask
    ? 1
    : cfg.brushMode === BRUSH_MODE.Highlighter
      ? Math.min(cfg.opacity, 0.38)
      : cfg.brushMode === BRUSH_MODE.Watercolor
        ? Math.min(cfg.opacity, 0.52) * rgba.a
        : cfg.opacity * rgba.a
  const opacityAttr = baseOpacity < 0.999 ? ` fill-opacity="${fmt(baseOpacity)}"` : ''

  const outline = buildOutlineFromStroke(stroke, isMask)
  return outlineToSvgElement(outline, fill, opacityAttr)
}

/**
 * Exports a DrawingDocument as a standalone vector SVG string.
 * Supports interleaved eraser strokes via nested SVG `<mask>` definitions so erased ink
 * stays cleanly removed even on transparent backgrounds or when drawn over later.
 */
export function exportDocumentToSVG (
  doc: DrawingDocument,
  includeBackground = true,
  exportAspect: EXPORT_ASPECT = EXPORT_ASPECT.Original,
  bitmapLookup?: (src: string) => HTMLImageElement | null,
  watermark?: WatermarkOptions | false
): string {
  const srcW = Math.max(1, Math.round(doc.metadata.width || 1280))
  const srcH = Math.max(1, Math.round(doc.metadata.height || 720))
  const detectedAspect = detectCanvasAspectFromSize(srcW, srcH)
  const paperRect = detectedAspect !== CANVAS_ASPECT.Free ? { width: srcW, height: srcH } : null
  const allImages = doc.images ?? []
  const underImages = allImages.filter(i => i.placement === 'under')
  const overImages = allImages.filter(i => i.placement === 'over')

  const framing = computeExportFraming(
    doc.strokes,
    { width: srcW, height: srcH },
    { scale: 1, offsetX: 0, offsetY: 0 },
    paperRect,
    exportAspect,
    allImages
  )
  const w = Math.max(1, Math.round(framing.width))
  const h = Math.max(1, Math.round(framing.height))
  const vp = framing.viewport
  const hasTransform =
    Math.abs(vp.scale - 1) > 0.0005 ||
    Math.abs(vp.offsetX) > 0.01 ||
    Math.abs(vp.offsetY) > 0.01
  const transformAttr = hasTransform
    ? ` transform="translate(${fmt(vp.offsetX)} ${fmt(vp.offsetY)}) scale(${fmt(vp.scale)})"`
    : ''

  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
  ]

  if (includeBackground && doc.metadata.backgroundColor) {
    const safeBg = rgbaToCss(parseColorToRGBA(doc.metadata.backgroundColor))
    parts.push(`  <rect width="${w}" height="${h}" fill="${safeBg}" />`)
  }

  const pushImages = (list: CanvasImageItem[]) => {
    if (list.length === 0) return
    if (hasTransform) parts.push(`  <g${transformAttr}>`)
    const indent = hasTransform ? '    ' : '  '
    for (const img of list) {
      parts.push(`${indent}${buildImageSvgElement(img, bitmapLookup)}`)
    }
    if (hasTransform) parts.push('  </g>')
  }

  pushImages(underImages)

  const hasErasers = doc.strokes.some(s => s.config.penMode === PEN_MODE.Eraser && s.pointCount > 0)

  const watermarkEl = buildSvgWatermarkElement(
    w,
    h,
    includeBackground ? doc.metadata.backgroundColor : undefined,
    watermark
  )

  if (!hasErasers) {
    if (hasTransform) parts.push(`  <g${transformAttr}>`)
    const indent = hasTransform ? '    ' : '  '
    for (const stroke of doc.strokes) {
      const el = buildStrokeSvgGeometry(stroke)
      if (el) parts.push(`${indent}${el}`)
    }
    if (hasTransform) parts.push('  </g>')
    pushImages(overImages)
    parts.push(`  ${watermarkEl}`)
    parts.push('</svg>')
    return parts.join('\n')
  }

  // Group interleaved pen & eraser strokes so each eraser group masks all preceding ink
  const maskDefs: string[] = []
  let contentNodes: string[] = []
  let eraserBatch: string[] = []
  let maskSeq = 0

  const flushEraserBatch = () => {
    if (eraserBatch.length === 0) return
    if (contentNodes.length > 0) {
      maskSeq += 1
      const maskId = `erase-mask-${maskSeq}`
      maskDefs.push(
        `    <mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="${w}" height="${h}">`,
        `      <rect width="${w}" height="${h}" fill="#ffffff" />`,
        ...(hasTransform
          ? [`      <g${transformAttr}>`, ...eraserBatch.map(el => `        ${el}`), '      </g>']
          : eraserBatch.map(el => `      ${el}`)),
        '    </mask>'
      )
      contentNodes = [
        `<g mask="url(#${maskId})">`,
        ...contentNodes.map(line => `  ${line}`),
        '</g>'
      ]
    }
    eraserBatch = []
  }

  for (const stroke of doc.strokes) {
    if (stroke.pointCount <= 0) continue
    if (stroke.config.penMode === PEN_MODE.Eraser) {
      const maskEl = buildStrokeSvgGeometry(stroke, '#000000')
      if (maskEl) eraserBatch.push(maskEl)
    } else {
      flushEraserBatch()
      const el = buildStrokeSvgGeometry(stroke)
      if (el) {
        contentNodes.push(hasTransform ? `<g${transformAttr}>${el}</g>` : el)
      }
    }
  }
  flushEraserBatch()

  if (maskDefs.length > 0) {
    parts.push('  <defs>', ...maskDefs, '  </defs>')
  }
  for (const line of contentNodes) {
    parts.push(`  ${line}`)
  }
  pushImages(overImages)
  if (watermarkEl) parts.push(`  ${watermarkEl}`)

  parts.push('</svg>')
  return parts.join('\n')
}
