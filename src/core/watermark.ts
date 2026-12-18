import { parseColorToRGBA } from './color'

export const WATERMARK_TEXT = 'https://plumel.hughdai.com'
export const WATERMARK_BRAND = 'Plumel'

export interface WatermarkOptions {
  /** Subtle top line (e.g. URL). Set to empty string to omit. */
  url?: string
  /** Brand wordmark on the bottom line. Set to empty string to omit. */
  brand?: string
  /** Whether to draw the Plumel quill emblem next to the brand wordmark (default true when brand is 'Plumel'). */
  showEmblem?: boolean
}

const URL_FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
const BRAND_FONT_FAMILY =
  "'Iowan Old Style', 'Palatino Linotype', 'Georgia', serif"

/** Ultra-subtle watermark opacities: unobtrusive at a glance, legible on close inspection. */
export const WATERMARK_OPACITY = 0.055
export const WATERMARK_URL_OPACITY = 0.05
export const WATERMARK_BRAND_OPACITY = 0.065

// Monochrome quill emblem paths (24x24 viewBox, matching top-left Header brand mark)
const QUILL_PATH_UPPER =
  'M20.2 3.2C16.8 3.4 13.5 4.8 11.1 7.2L12.7 8.3L9.9 8.3C8.3 9.8 7.0 11.6 6.2 13.6L8.3 14.3L5.6 15.1C5.0 16.7 4.8 18.3 5.1 19.6L6.8 18.0C9.8 14.0 14.3 9.1 20.2 3.2Z'
const QUILL_PATH_LOWER =
  'M20.2 3.2C14.3 9.1 9.8 14.0 6.8 18.0L6.2 19.8C8.4 19.7 10.6 18.9 12.5 17.5L11.7 15.5L13.9 16.4C15.8 14.8 17.3 12.7 18.4 10.3L16.9 9.2L19.0 8.7C19.8 6.9 20.2 5.0 20.2 3.2Z'
const QUILL_PATH_SHAFT =
  'M18.4 5.0C13.2 10.1 8.6 15.1 5.1 19.6L2.6 22.2L6.3 19.9C9.6 15.9 13.7 10.8 18.4 5.0Z'

let cachedQuillPaths: { upper: Path2D; lower: Path2D; shaft: Path2D } | null = null

function getQuillPaths (): { upper: Path2D; lower: Path2D; shaft: Path2D } | null {
  if (typeof Path2D === 'undefined') return null
  if (!cachedQuillPaths) {
    cachedQuillPaths = {
      upper: new Path2D(QUILL_PATH_UPPER),
      lower: new Path2D(QUILL_PATH_LOWER),
      shaft: new Path2D(QUILL_PATH_SHAFT)
    }
  }
  return cachedQuillPaths
}

export function ensureWatermarkReady (): Promise<void> {
  return Promise.resolve()
}

export function isDarkBackground (bgColor?: string): boolean {
  if (!bgColor) return false
  const bg = parseColorToRGBA(bgColor)
  if (bg.a < 0.2) return false
  const luminance = (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255
  return luminance < 0.5
}

export interface WatermarkLayout {
  rightX: number
  urlY: number
  brandY: number
  urlSize: number
  brandSize: number
  iconSize: number
  iconGap: number
  color: string
}

export function computeWatermarkLayout (
  canvasWidth: number,
  canvasHeight: number,
  bgColor?: string
): WatermarkLayout {
  const shortSide = Math.min(canvasWidth, canvasHeight)
  const rawUrlSize = Math.max(9.5, Math.min(12, shortSide * 0.0145))
  const maxByWidth = Math.max(8, (canvasWidth * 0.45) / 15)
  const urlSize = Number(Math.min(rawUrlSize, maxByWidth).toFixed(2))
  const brandSize = Number((urlSize * 1.32).toFixed(2))
  const iconSize = Number((brandSize * 1.06).toFixed(2))
  const iconGap = Number((brandSize * 0.34).toFixed(2))
  const lineGap = Math.max(4, Math.round(urlSize * 0.42))

  const padX = Math.max(14, Math.round(canvasWidth * 0.016))
  const padY = Math.max(12, Math.round(canvasHeight * 0.016))
  const rightX = Math.max(8, canvasWidth - padX)
  const brandY = Math.max(brandSize + urlSize + lineGap + 6, canvasHeight - padY)
  const urlY = Number((brandY - brandSize - lineGap).toFixed(2))

  return {
    rightX,
    urlY,
    brandY,
    urlSize,
    brandSize,
    iconSize,
    iconGap,
    color: isDarkBackground(bgColor) ? '#ffffff' : '#181a1e'
  }
}

/**
 * Draws the subtle two-line URL + Plumel logo watermark in the bottom-right corner of an export Canvas.
 * `logicalWidth` / `logicalHeight` are CSS-pixel dimensions; `dpr` scales to backing-store pixels.
 */
export function drawExportWatermark (
  ctx: CanvasRenderingContext2D,
  logicalWidth: number,
  logicalHeight: number,
  bgColor?: string,
  dpr = 1,
  options?: WatermarkOptions | false
): void {
  if (options === false) return
  const urlText = options?.url !== undefined ? options.url : WATERMARK_TEXT
  const brandText = options?.brand !== undefined ? options.brand : WATERMARK_BRAND
  const showEmblem = options?.showEmblem !== undefined ? options.showEmblem : brandText === WATERMARK_BRAND
  if (!urlText && !brandText && !showEmblem) return

  const layout = computeWatermarkLayout(logicalWidth, logicalHeight, bgColor)
  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.globalCompositeOperation = 'source-over'
  ctx.fillStyle = layout.color
  ctx.textAlign = 'right'
  ctx.textBaseline = 'bottom'

  // Line 1: URL
  if (urlText) {
    ctx.globalAlpha = WATERMARK_URL_OPACITY
    ctx.font = `400 ${layout.urlSize}px ${URL_FONT_FAMILY}`
    ctx.fillText(urlText, layout.rightX, brandText ? layout.urlY : layout.brandY)
  }

  // Line 2: Quill Emblem + Brand Wordmark
  let brandWidth = 0
  if (brandText) {
    ctx.globalAlpha = WATERMARK_BRAND_OPACITY
    ctx.font = `600 ${layout.brandSize}px ${BRAND_FONT_FAMILY}`
    brandWidth = ctx.measureText(brandText).width
    ctx.fillText(brandText, layout.rightX, layout.brandY)
  }

  const paths = showEmblem ? getQuillPaths() : null
  if (paths) {
    const iconX = layout.rightX - brandWidth - (brandText ? layout.iconGap : 0) - layout.iconSize
    const iconY = layout.brandY - layout.iconSize + layout.brandSize * 0.04
    const scale = layout.iconSize / 24

    ctx.save()
    ctx.translate(iconX, iconY)
    ctx.scale(scale, scale)

    ctx.globalAlpha = WATERMARK_BRAND_OPACITY * 0.92
    ctx.fill(paths.upper)

    ctx.globalAlpha = WATERMARK_BRAND_OPACITY * 0.58
    ctx.fill(paths.lower)

    ctx.globalAlpha = WATERMARK_BRAND_OPACITY
    ctx.fill(paths.shaft)

    ctx.restore()
  }

  ctx.restore()
}

function escapeXml (str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Returns a standalone vector SVG `<g>` watermark element for SVG exports.
 */
export function buildSvgWatermarkElement (
  width: number,
  height: number,
  bgColor?: string,
  options?: WatermarkOptions | false
): string {
  if (options === false) return ''
  const urlText = options?.url !== undefined ? options.url : WATERMARK_TEXT
  const brandText = options?.brand !== undefined ? options.brand : WATERMARK_BRAND
  const showEmblem = options?.showEmblem !== undefined ? options.showEmblem : brandText === WATERMARK_BRAND
  if (!urlText && !brandText && !showEmblem) return ''

  const layout = computeWatermarkLayout(width, height, bgColor)
  const fmt = (n: number) => Number(n.toFixed(2)).toString()

  const approxBrandWidth = brandText ? layout.brandSize * Math.max(1.2, brandText.length * 0.53) : 0
  const iconX = layout.rightX - approxBrandWidth - (brandText ? layout.iconGap : 0) - layout.iconSize
  const iconY = layout.brandY - layout.iconSize + layout.brandSize * 0.04
  const iconScale = layout.iconSize / 24
  const urlBaselineY = (brandText ? layout.urlY : layout.brandY) - layout.urlSize * 0.15
  const brandBaselineY = layout.brandY - layout.brandSize * 0.14

  const lines: string[] = ['<g class="plumel-watermark">']
  if (urlText) {
    lines.push(
      `  <text x="${fmt(layout.rightX)}" y="${fmt(urlBaselineY)}" fill="${layout.color}" fill-opacity="${WATERMARK_URL_OPACITY}" font-family="${URL_FONT_FAMILY}" font-size="${fmt(layout.urlSize)}" font-weight="400" text-anchor="end" letter-spacing="0.02em">${escapeXml(urlText)}</text>`
    )
  }
  if (showEmblem) {
    lines.push(
      `  <g transform="translate(${fmt(iconX)} ${fmt(iconY)}) scale(${fmt(iconScale)})" fill="${layout.color}" fill-opacity="${WATERMARK_BRAND_OPACITY}">`,
      `    <path d="${QUILL_PATH_UPPER}" opacity="0.92" />`,
      `    <path d="${QUILL_PATH_LOWER}" opacity="0.58" />`,
      `    <path d="${QUILL_PATH_SHAFT}" />`,
      '  </g>'
    )
  }
  if (brandText) {
    lines.push(
      `  <text x="${fmt(layout.rightX)}" y="${fmt(brandBaselineY)}" fill="${layout.color}" fill-opacity="${WATERMARK_BRAND_OPACITY}" font-family="${BRAND_FONT_FAMILY}" font-size="${fmt(layout.brandSize)}" font-weight="600" text-anchor="end" letter-spacing="-0.01em">${escapeXml(brandText)}</text>`
    )
  }
  lines.push('</g>')
  return lines.join('\n  ')
}
