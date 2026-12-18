export class EnumUtils {
  static getEnumValues<T extends Record<string, string>> (enumObj: T): T[keyof T][] {
    return Object.values(enumObj) as T[keyof T][]
  }
}

export type CancelableFn<T extends (...args: any[]) => void> = ((...args: Parameters<T>) => void) & {
  cancel: () => void
}

export function debounce<T extends (...args: any[]) => void> (fn: T, delay: number): CancelableFn<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const debounced = function (this: unknown, ...args: Parameters<T>) {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      fn.apply(this, args)
    }, delay)
  } as CancelableFn<T>
  debounced.cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  return debounced
}

export function throttle<T extends (...args: any[]) => void> (fn: T, threshold = 250): CancelableFn<T> {
  let last = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const throttled = function (this: unknown, ...args: Parameters<T>) {
    const now = Date.now()
    const remaining = last + threshold - now

    if (last && remaining > 0) {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        last = Date.now()
        timer = undefined
        fn.apply(this, args)
      }, remaining)
    } else {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      last = now
      fn.apply(this, args)
    }
  } as CancelableFn<T>

  throttled.cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  return throttled
}

export function toFixed (n: number, digits: number): number {
  return Number(n.toFixed(digits))
}

export function clamp (val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

export function createCanvasElement (): HTMLCanvasElement {
  return document.createElement('canvas')
}

export function download (src: Blob | string, filename: string): void {
  const isBlob = src instanceof Blob
  const link = document.createElement('a')
  const href = isBlob ? window.URL.createObjectURL(src) : src

  link.href = href
  link.download = filename
  link.style.display = 'none'
  document.body.appendChild(link)

  link.dispatchEvent(new MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    view: window
  }))

  setTimeout(() => {
    if (isBlob) window.URL.revokeObjectURL(href)
    link.remove()
  }, 150)
}

export function readFileAsArrayBuffer (file: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'))
    reader.readAsArrayBuffer(file)
  })
}
