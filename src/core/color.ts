import type { RGBA } from '../shared/types'
import { clamp } from '../shared/utils'

function hslToRgb (h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360
  s = clamp(s, 0, 1)
  l = clamp(l, 0, 1)
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) [r, g, b] = [c, x, 0]
  else if (h < 120) [r, g, b] = [x, c, 0]
  else if (h < 180) [r, g, b] = [0, c, x]
  else if (h < 240) [r, g, b] = [0, x, c]
  else if (h < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255)
  ]
}

function hsvToRgb (h: number, s: number, v: number): [number, number, number] {
  h = ((h % 360) + 360) % 360
  s = clamp(s, 0, 1)
  v = clamp(v, 0, 1)
  const c = v * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = v - c
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) [r, g, b] = [c, x, 0]
  else if (h < 120) [r, g, b] = [x, c, 0]
  else if (h < 180) [r, g, b] = [0, c, x]
  else if (h < 240) [r, g, b] = [0, x, c]
  else if (h < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255)
  ]
}

/**
 * Parses hex (#RGB, #RGBA, #RRGGBB, #RRGGBBAA), rgb/rgba, hsl/hsla, hsv/hsva strings into RGBA.
 */
export function parseColorToRGBA (color: string, fallback: RGBA = { r: 0, g: 0, b: 0, a: 1 }): RGBA {
  if (!color || typeof color !== 'string') return { ...fallback }
  const str = color.trim().toLowerCase()

  if (str === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 }
  }

  // Hex
  if (str.startsWith('#')) {
    const hex = str.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b) && !Number.isNaN(a)) {
        return { r, g, b, a }
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b) && !Number.isNaN(a)) {
        return { r, g, b, a }
      }
    }
    return { ...fallback }
  }

  // rgb() / rgba()
  const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/)
  if (rgbMatch) {
    return {
      r: clamp(Math.round(Number(rgbMatch[1])), 0, 255),
      g: clamp(Math.round(Number(rgbMatch[2])), 0, 255),
      b: clamp(Math.round(Number(rgbMatch[3])), 0, 255),
      a: rgbMatch[4] !== undefined ? clamp(Number(rgbMatch[4]), 0, 1) : 1
    }
  }

  // hsl() / hsla()
  const hslMatch = str.match(/^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%?\s*,\s*([\d.]+)%?(?:\s*,\s*([\d.]+))?\s*\)$/)
  if (hslMatch) {
    const [r, g, b] = hslToRgb(Number(hslMatch[1]), Number(hslMatch[2]) / 100, Number(hslMatch[3]) / 100)
    return {
      r,
      g,
      b,
      a: hslMatch[4] !== undefined ? clamp(Number(hslMatch[4]), 0, 1) : 1
    }
  }

  // hsv() / hsva()
  const hsvMatch = str.match(/^hsva?\(\s*([\d.]+)\s*,\s*([\d.]+)%?\s*,\s*([\d.]+)%?(?:\s*,\s*([\d.]+))?\s*\)$/)
  if (hsvMatch) {
    const [r, g, b] = hsvToRgb(Number(hsvMatch[1]), Number(hsvMatch[2]) / 100, Number(hsvMatch[3]) / 100)
    return {
      r,
      g,
      b,
      a: hsvMatch[4] !== undefined ? clamp(Number(hsvMatch[4]), 0, 1) : 1
    }
  }

  return { ...fallback }
}

export function rgbaToCss (rgba: RGBA, overrideAlpha?: number): string {
  const a = overrideAlpha !== undefined ? clamp(overrideAlpha, 0, 1) : clamp(rgba.a, 0, 1)
  const alphaStr = Number(a.toFixed(4))
  return `rgba(${Math.round(rgba.r)}, ${Math.round(rgba.g)}, ${Math.round(rgba.b)}, ${alphaStr})`
}

export function colorWithAlpha (color: string, alpha: number): string {
  const rgba = parseColorToRGBA(color)
  return rgbaToCss(rgba, rgba.a * clamp(alpha, 0, 1))
}
