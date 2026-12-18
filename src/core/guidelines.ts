import { GUIDELINE_MODE } from '../shared/constants'
import { parseColorToRGBA } from './color'
import type { ViewportTransform } from './canvas-engine'

/**
 * Renders crisp, viewport-aware calligraphy & handwriting guidelines onto a dedicated
 * non-exported background canvas layer (auto-adapts line contrast to dark/light backgrounds).
 */
export function renderGuidelines (
  ctx: CanvasRenderingContext2D,
  mode: GUIDELINE_MODE,
  width: number,
  height: number,
  pixelRatio: number,
  viewport: ViewportTransform,
  bgColor: string
): void {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, Math.round(width * pixelRatio), Math.round(height * pixelRatio))

  if (mode === GUIDELINE_MODE.None) {
    ctx.restore()
    return
  }

  // Pick subtle high-contrast guide colors based on background luminance
  const bg = parseColorToRGBA(bgColor)
  const luminance = bg.a < 0.2 ? 1 : (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255
  const isDark = luminance < 0.5
  const primaryColor = isDark ? 'rgba(255, 255, 255, 0.30)' : 'rgba(40, 80, 130, 0.28)'
  const secondaryColor = isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(40, 80, 130, 0.15)'
  const accentColor = isDark ? 'rgba(120, 230, 185, 0.42)' : 'rgba(215, 70, 70, 0.38)'

  // Apply world transform so guidelines pan & zoom cleanly with handwriting!
  const s = viewport.scale
  ctx.setTransform(pixelRatio * s, 0, 0, pixelRatio * s, pixelRatio * viewport.offsetX, pixelRatio * viewport.offsetY)

  const worldLeft = -viewport.offsetX / s
  const worldTop = -viewport.offsetY / s
  const worldRight = (width - viewport.offsetX) / s
  const worldBottom = (height - viewport.offsetY) / s
  const lw = 1 / s

  if (mode === GUIDELINE_MODE.Copperplate) {
    // Classic 55° Copperplate / Spencerian guide sheet:
    // Row ratio: ascender (24) + x-height (28) + descender (24) + gap (24) = 100px
    const rowHeight = 100
    const asc = 24
    const xh = 28
    const desc = 24
    const firstRow = Math.floor(worldTop / rowHeight) * rowHeight

    ctx.lineWidth = lw

    for (let y = firstRow; y <= worldBottom + rowHeight; y += rowHeight) {
      const yAsc = y
      const yWaist = y + asc
      const yBase = y + asc + xh
      const yDesc = y + asc + xh + desc

      // Ascender & Descender (subtle dashed)
      ctx.strokeStyle = secondaryColor
      ctx.setLineDash([4 / s, 4 / s])
      ctx.beginPath()
      ctx.moveTo(worldLeft, yAsc)
      ctx.lineTo(worldRight, yAsc)
      ctx.moveTo(worldLeft, yDesc)
      ctx.lineTo(worldRight, yDesc)
      ctx.stroke()

      // Waist line (x-height top)
      ctx.setLineDash([])
      ctx.strokeStyle = primaryColor
      ctx.beginPath()
      ctx.moveTo(worldLeft, yWaist)
      ctx.lineTo(worldRight, yWaist)
      ctx.stroke()

      // Baseline (accentuated)
      ctx.strokeStyle = accentColor
      ctx.beginPath()
      ctx.moveTo(worldLeft, yBase)
      ctx.lineTo(worldRight, yBase)
      ctx.stroke()
    }

    // 55° Slant lines (angle from horizontal = 55°, so dx = -dy / tan(55°))
    const tan55 = Math.tan((55 * Math.PI) / 180)
    const slantStep = 36
    const totalH = worldBottom - worldTop
    const slantSpanX = totalH / tan55
    const startX = Math.floor((worldLeft - slantSpanX) / slantStep) * slantStep
    const endX = worldRight + slantSpanX

    ctx.strokeStyle = secondaryColor
    ctx.setLineDash([])
    ctx.beginPath()
    for (let x = startX; x <= endX; x += slantStep) {
      ctx.moveTo(x + slantSpanX, worldTop)
      ctx.lineTo(x, worldBottom)
    }
    ctx.stroke()
  } else if (mode === GUIDELINE_MODE.Tian || mode === GUIDELINE_MODE.Mi) {
    // Chinese calligraphy grid (田字格 / 米字格): 96px cells with 12px margin between boxes
    const cell = 96
    const gap = 12
    const stride = cell + gap
    const startX = Math.floor(worldLeft / stride) * stride
    const startY = Math.floor(worldTop / stride) * stride

    ctx.lineWidth = lw

    // Outer solid borders
    ctx.strokeStyle = primaryColor
    ctx.setLineDash([])
    ctx.beginPath()
    for (let y = startY; y <= worldBottom + stride; y += stride) {
      for (let x = startX; x <= worldRight + stride; x += stride) {
        ctx.rect(x, y, cell, cell)
      }
    }
    ctx.stroke()

    // Inner dashed cross (+) and optional diagonals (× for 米字格)
    ctx.strokeStyle = secondaryColor
    ctx.setLineDash([4 / s, 4 / s])
    ctx.beginPath()
    for (let y = startY; y <= worldBottom + stride; y += stride) {
      for (let x = startX; x <= worldRight + stride; x += stride) {
        const cx = x + cell / 2
        const cy = y + cell / 2
        ctx.moveTo(cx, y)
        ctx.lineTo(cx, y + cell)
        ctx.moveTo(x, cy)
        ctx.lineTo(x + cell, cy)
        if (mode === GUIDELINE_MODE.Mi) {
          ctx.moveTo(x, y)
          ctx.lineTo(x + cell, y + cell)
          ctx.moveTo(x + cell, y)
          ctx.lineTo(x, y + cell)
        }
      }
    }
    ctx.stroke()
  } else if (mode === GUIDELINE_MODE.Lined) {
    const lineGap = 40
    const startY = Math.floor(worldTop / lineGap) * lineGap
    ctx.lineWidth = lw
    ctx.strokeStyle = primaryColor
    ctx.setLineDash([])
    ctx.beginPath()
    for (let y = startY; y <= worldBottom + lineGap; y += lineGap) {
      ctx.moveTo(worldLeft, y)
      ctx.lineTo(worldRight, y)
    }
    ctx.stroke()
  } else if (mode === GUIDELINE_MODE.Vertical) {
    // Traditional Chinese vertical column guide (乌丝栏):
    // 96px column width matching Tian/Mi character scale, plus subtle dashed center axis
    const colWidth = 96
    const startX = Math.floor(worldLeft / colWidth) * colWidth
    ctx.lineWidth = lw

    // Solid vertical column boundaries
    ctx.strokeStyle = primaryColor
    ctx.setLineDash([])
    ctx.beginPath()
    for (let x = startX; x <= worldRight + colWidth; x += colWidth) {
      ctx.moveTo(x, worldTop)
      ctx.lineTo(x, worldBottom)
    }
    ctx.stroke()

    // Subtle dashed vertical center-axis down each column to align character重心
    ctx.strokeStyle = secondaryColor
    ctx.setLineDash([4 / s, 5 / s])
    ctx.beginPath()
    for (let x = startX + colWidth / 2; x <= worldRight + colWidth; x += colWidth) {
      ctx.moveTo(x, worldTop)
      ctx.lineTo(x, worldBottom)
    }
    ctx.stroke()
  }

  ctx.restore()
}
