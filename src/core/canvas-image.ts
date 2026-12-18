import type {
  BBox,
  CanvasImageBlendMode,
  CanvasImageItem,
  CanvasImagePlacement
} from '../shared/types'
import { clamp } from '../shared/utils'

const MAX_IMPORT_EDGE = 2400

export function createCanvasImageId (): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `img_${Date.now().toString(36)}_${rand}`
}

/**
 * Computes the axis-aligned bounding box [minX, minY, maxX, maxY] of a rotated CanvasImageItem.
 */
export function computeImageBBox (img: Pick<CanvasImageItem, 'x' | 'y' | 'width' | 'height' | 'rotation'>): BBox {
  const hw = Math.abs(img.width) / 2
  const hh = Math.abs(img.height) / 2
  const cos = Math.abs(Math.cos(img.rotation || 0))
  const sin = Math.abs(Math.sin(img.rotation || 0))
  const rx = hw * cos + hh * sin
  const ry = hw * sin + hh * cos
  return [img.x - rx, img.y - ry, img.x + rx, img.y + ry]
}

export function hitTestCanvasImage (
  img: Pick<CanvasImageItem, 'x' | 'y' | 'width' | 'height' | 'rotation'>,
  worldX: number,
  worldY: number
): boolean {
  const dx = worldX - img.x
  const dy = worldY - img.y
  const cos = Math.cos(-(img.rotation || 0))
  const sin = Math.sin(-(img.rotation || 0))
  const lx = dx * cos - dy * sin
  const ly = dx * sin + dy * cos
  return Math.abs(lx) <= img.width / 2 && Math.abs(ly) <= img.height / 2
}

/**
 * Samples a small downscaled copy of an image to check whether it contains transparent pixels
 * (used to smart-guess whether an imported PNG is a stamp/seal vs an opaque photo).
 */
function detectHasAlpha (img: HTMLImageElement): boolean {
  try {
    const sampleSize = 64
    const canvas = document.createElement('canvas')
    canvas.width = sampleSize
    canvas.height = sampleSize
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return false
    ctx.drawImage(img, 0, 0, sampleSize, sampleSize)
    const data = ctx.getImageData(0, 0, sampleSize, sampleSize).data
    let transparentCount = 0
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 245) {
        transparentCount += 1
        if (transparentCount > 24) {
          canvas.width = 0
          canvas.height = 0
          return true
        }
      }
    }
    canvas.width = 0
    canvas.height = 0
    return false
  } catch {
    return false
  }
}

export interface PreparedCanvasImage {
  src: string
  naturalWidth: number
  naturalHeight: number
  hasAlpha: boolean
  suggestedPlacement: CanvasImagePlacement
  suggestedBlendMode: CanvasImageBlendMode
}

/**
 * Loads a File/Blob image, downscales oversized photos to <= 2400px long edge while preserving
 * transparency (PNG/WebP), and suggests 'over' (stamp) vs 'under' (photo) placement.
 */
export function prepareCanvasImageFile (file: File | Blob): Promise<PreparedCanvasImage> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      try {
        const origW = Math.max(1, img.naturalWidth)
        const origH = Math.max(1, img.naturalHeight)
        const hasAlpha = detectHasAlpha(img)
        const scale = Math.min(1, MAX_IMPORT_EDGE / Math.max(origW, origH))
        const outW = Math.max(1, Math.round(origW * scale))
        const outH = Math.max(1, Math.round(origH * scale))

        const canvas = document.createElement('canvas')
        canvas.width = outW
        canvas.height = outH
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          URL.revokeObjectURL(url)
          reject(new Error('Failed to create image processing canvas'))
          return
        }
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, outW, outH)

        // Preserve lossless alpha for transparent PNG stamps; use high-quality WebP/JPEG for opaque photos
        let dataUrl = ''
        if (hasAlpha) {
          dataUrl = canvas.toDataURL('image/png')
        } else {
          dataUrl = canvas.toDataURL('image/webp', 0.9)
          if (!dataUrl.startsWith('data:image/webp')) {
            dataUrl = canvas.toDataURL('image/jpeg', 0.9)
          }
        }
        canvas.width = 0
        canvas.height = 0
        URL.revokeObjectURL(url)

        // Smart guess: transparent images or small square-ish images are usually stamps/seals -> 'over'
        const isSmallSquare = Math.max(origW, origH) <= 600 && Math.abs(origW - origH) / Math.max(origW, origH) < 0.35
        const suggestedPlacement: CanvasImagePlacement = hasAlpha || isSmallSquare ? 'over' : 'under'

        resolve({
          src: dataUrl,
          naturalWidth: outW,
          naturalHeight: outH,
          hasAlpha,
          suggestedPlacement,
          suggestedBlendMode: 'normal'
        })
      } catch (err) {
        URL.revokeObjectURL(url)
        reject(err)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Failed to decode image file'))
    }
    img.src = url
  })
}

/**
 * Computes initial logical size & center position for a newly imported image on the canvas/paper.
 * - 'over' (stamp): sized neatly (~18% of paper short edge, clamped 72..220px) so it feels like a seal.
 * - 'under' (photo): sized generously (~72% of paper bounds) ready to sign or annotate on top of.
 */
export function buildInitialCanvasImageItem (
  prepared: PreparedCanvasImage,
  name: string,
  targetBounds: { width: number; height: number }
): CanvasImageItem {
  const bw = Math.max(100, targetBounds.width)
  const bh = Math.max(100, targetBounds.height)
  const aspect = prepared.naturalWidth / Math.max(1, prepared.naturalHeight)

  let width: number
  let height: number
  if (prepared.suggestedPlacement === 'over') {
    const shortEdge = Math.min(bw, bh)
    const targetLong = clamp(shortEdge * 0.22, 84, 220)
    if (aspect >= 1) {
      width = targetLong
      height = targetLong / aspect
    } else {
      height = targetLong
      width = targetLong * aspect
    }
  } else {
    const maxW = bw * 0.78
    const maxH = bh * 0.78
    const fitScale = Math.min(maxW / prepared.naturalWidth, maxH / prepared.naturalHeight, 1.5)
    width = prepared.naturalWidth * fitScale
    height = prepared.naturalHeight * fitScale
  }

  return {
    id: createCanvasImageId(),
    src: prepared.src,
    name: name || 'image',
    naturalWidth: prepared.naturalWidth,
    naturalHeight: prepared.naturalHeight,
    x: bw / 2,
    y: bh / 2,
    width: Math.max(24, width),
    height: Math.max(24, height),
    rotation: 0,
    opacity: 1,
    placement: prepared.suggestedPlacement,
    blendMode: prepared.suggestedBlendMode
  }
}

const whiteKeyedCache = new Map<string, HTMLCanvasElement>()

/**
 * Converts bright, low-saturation white background pixels to smooth transparency
 * while preserving vivid colored ink/seal pixels (works cleanly on both dark & light paper!).
 */
export function getWhiteRemovedCanvas (src: string, bitmap: HTMLImageElement): HTMLCanvasElement {
  const cached = whiteKeyedCache.get(src)
  if (cached && cached.width > 0 && cached.height > 0) return cached

  const w = Math.max(1, bitmap.naturalWidth)
  const h = Math.max(1, bitmap.naturalHeight)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return canvas

  ctx.drawImage(bitmap, 0, 0, w, h)
  try {
    const imgData = ctx.getImageData(0, 0, w, h)
    const d = imgData.data
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3]
      if (a === 0) continue
      const r = d[i]
      const g = d[i + 1]
      const b = d[i + 2]
      const maxC = Math.max(r, g, b)
      const minC = Math.min(r, g, b)
      const chroma = maxC - minC
      const lum = 0.299 * r + 0.587 * g + 0.114 * b

      // Near-white, low-chroma background pixels fade smoothly to transparent
      if (lum > 205 && chroma < 46) {
        const lumT = clamp((lum - 205) / 42, 0, 1)
        const chromaT = clamp(1 - chroma / 46, 0, 1)
        const removeFactor = lumT * chromaT
        d[i + 3] = Math.round(a * (1 - removeFactor))
      }
    }
    ctx.putImageData(imgData, 0, 0)
  } catch {
    // Ignore tainted canvas errors
  }

  // Bound cache size
  if (whiteKeyedCache.size > 24) {
    const firstKey = whiteKeyedCache.keys().next().value
    if (firstKey) {
      const old = whiteKeyedCache.get(firstKey)
      if (old) {
        old.width = 0
        old.height = 0
      }
      whiteKeyedCache.delete(firstKey)
    }
  }
  whiteKeyedCache.set(src, canvas)
  return canvas
}

/**
 * Returns a PNG data URL with white background removed (for SVG export).
 */
export function getWhiteRemovedDataURL (src: string, bitmap: HTMLImageElement | null): string {
  if (!bitmap) return src
  try {
    return getWhiteRemovedCanvas(src, bitmap).toDataURL('image/png')
  } catch {
    return src
  }
}

/**
 * Draws a single CanvasImageItem onto a 2D context whose current transform is already in world coordinates.
 */
export function drawCanvasImageItem (
  ctx: CanvasRenderingContext2D,
  item: CanvasImageItem,
  bitmap: HTMLImageElement,
  alphaMultiplier = 1,
  scaleMultiplier = 1
): void {
  const alpha = clamp(item.opacity * alphaMultiplier, 0, 1)
  if (alpha <= 0.002) return
  const source: CanvasImageSource =
    item.blendMode === 'removeWhite' ? getWhiteRemovedCanvas(item.src, bitmap) : bitmap

  ctx.save()
  ctx.globalAlpha = alpha
  ctx.globalCompositeOperation = 'source-over'
  ctx.translate(item.x, item.y)
  if (item.rotation) {
    ctx.rotate(item.rotation)
  }
  if (scaleMultiplier !== 1) {
    ctx.scale(scaleMultiplier, scaleMultiplier)
  }
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, -item.width / 2, -item.height / 2, item.width, item.height)
  ctx.restore()
}
