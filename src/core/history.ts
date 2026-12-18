import { STROKE_POINT_STRIDE, type StrokeData } from '../shared/types'

export type HistoryCommand =
  | {
      type: 'addStroke'
      stroke: StrokeData
    }
  | {
      type: 'clear'
      clearedStrokes: StrokeData[]
    }
  | {
      type: 'changeBg'
      from: string
      to: string
    }
  | {
      type: 'recolor'
      fromColors: Record<string, string>
      toColor: string
    }

export type HistoryListener = () => void
export type BakeListener = (baked: HistoryCommand) => void

export const DEFAULT_MAX_HISTORY_STEPS = 60

/**
 * Bounded Command-pattern Undo/Redo history manager.
 * - Retains at most `maxSteps` (default 60) undoable commands.
 * - Commands older than `maxSteps` are baked into `baseStrokes` / `baseBgColor` so artwork is
 *   preserved while keeping memory, UI scrubber, and redraw cost tiny and predictable.
 * - Supports undoable ClearCanvas and ChangeBg commands alongside AddStroke.
 */
export class CommandHistory {
  readonly maxSteps: number
  private commands: HistoryCommand[] = []
  private cursor = 0
  private baseStrokes: StrokeData[] = []
  private baseBgColor: string
  private readonly listeners = new Set<HistoryListener>()
  private readonly bakeListeners = new Set<BakeListener>()

  constructor (initialBgColor = 'rgba(0, 34, 23, 1)', maxSteps = DEFAULT_MAX_HISTORY_STEPS) {
    this.baseBgColor = initialBgColor
    this.maxSteps = Math.max(1, maxSteps)
  }

  subscribe (listener: HistoryListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onBake (listener: BakeListener): () => void {
    this.bakeListeners.add(listener)
    return () => this.bakeListeners.delete(listener)
  }

  private emit (): void {
    for (const listener of this.listeners) {
      listener()
    }
  }

  private emitBake (cmd: HistoryCommand): void {
    for (const listener of this.bakeListeners) {
      listener(cmd)
    }
  }

  get index (): number {
    return this.cursor
  }

  get totalCommands (): number {
    return this.commands.length
  }

  get canUndo (): boolean {
    return this.cursor > 0
  }

  get canRedo (): boolean {
    return this.cursor < this.commands.length
  }

  get hasVisibleStrokes (): boolean {
    return this.getActiveStrokes().length > 0
  }

  getBaseStrokes (): readonly StrokeData[] {
    return this.baseStrokes
  }

  getBaseBgColor (): string {
    return this.baseBgColor
  }

  push (command: HistoryCommand): void {
    if (this.cursor < this.commands.length) {
      this.commands.splice(this.cursor)
    }
    this.commands.push(command)
    this.cursor += 1

    // Enforce bounded undo history by baking overflow commands into base state
    while (this.commands.length > this.maxSteps) {
      const oldest = this.commands.shift()!
      this.cursor = Math.max(0, this.cursor - 1)
      this.applyCommandToBase(oldest)
      this.emitBake(oldest)
    }

    this.emit()
  }

  private applyCommandToBase (cmd: HistoryCommand): void {
    if (cmd.type === 'addStroke') {
      this.baseStrokes.push(cmd.stroke)
    } else if (cmd.type === 'clear') {
      this.baseStrokes = []
    } else if (cmd.type === 'changeBg') {
      this.baseBgColor = cmd.to
    } else if (cmd.type === 'recolor') {
      this.baseStrokes = this.baseStrokes.map((stroke) =>
        Object.prototype.hasOwnProperty.call(cmd.fromColors, stroke.id)
          ? {
              ...stroke,
              config: {
                ...stroke.config,
                color: cmd.toColor
              }
            }
          : stroke
      )
    }
  }

  undo (): HistoryCommand | null {
    if (!this.canUndo) return null
    this.cursor -= 1
    const cmd = this.commands[this.cursor]
    this.emit()
    return cmd
  }

  redo (): HistoryCommand | null {
    if (!this.canRedo) return null
    const cmd = this.commands[this.cursor]
    this.cursor += 1
    this.emit()
    return cmd
  }

  travel (targetCursor: number): number {
    const clamped = Math.max(0, Math.min(this.commands.length, Math.round(targetCursor)))
    if (clamped === this.cursor) return this.cursor
    this.cursor = clamped
    this.emit()
    return this.cursor
  }

  /**
   * Loads an imported or sample document as the clean base state.
   * Keeps the undo history clean (0 / 0) while allowing Clear (which is undoable) and new edits.
   */
  loadStrokes (strokes: StrokeData[], bgColor?: string): void {
    this.baseStrokes = [...strokes]
    if (bgColor !== undefined) {
      this.baseBgColor = bgColor
    }
    this.commands = []
    this.cursor = 0
    this.emit()
  }

  reset (bgColor?: string): void {
    this.baseStrokes = []
    if (bgColor !== undefined) this.baseBgColor = bgColor
    this.commands = []
    this.cursor = 0
    this.emit()
  }

  getCommand (idx: number): HistoryCommand | undefined {
    return this.commands[idx]
  }

  /**
   * Computes the exact list of strokes visible at `upToCursor` (defaults to current cursor).
   */
  getActiveStrokes (upToCursor = this.cursor): StrokeData[] {
    const limit = Math.max(0, Math.min(this.commands.length, upToCursor))
    let startIdx = 0
    let hasClear = false
    for (let i = limit - 1; i >= 0; i--) {
      if (this.commands[i].type === 'clear') {
        startIdx = i + 1
        hasClear = true
        break
      }
    }

    const result: StrokeData[] = hasClear ? [] : [...this.baseStrokes]
    const colorOverrides = new Map<string, string>()

    for (let i = startIdx; i < limit; i++) {
      const cmd = this.commands[i]
      if (cmd.type === 'addStroke') {
        result.push(cmd.stroke)
      } else if (cmd.type === 'recolor') {
        for (const id of Object.keys(cmd.fromColors)) {
          colorOverrides.set(id, cmd.toColor)
        }
      }
    }

    if (colorOverrides.size === 0) {
      return result
    }

    return result.map((stroke) => {
      const nextColor = colorOverrides.get(stroke.id)
      if (!nextColor) return stroke
      return {
        ...stroke,
        config: {
          ...stroke.config,
          color: nextColor
        }
      }
    })
  }

  getActiveBgColor (upToCursor = this.cursor): string {
    const limit = Math.max(0, Math.min(this.commands.length, upToCursor))
    for (let i = limit - 1; i >= 0; i--) {
      const cmd = this.commands[i]
      if (cmd.type === 'changeBg') {
        return cmd.to
      }
    }
    return this.baseBgColor
  }

  /**
   * Transforms all stored strokes (base + undo/redo stack) by uniform `scale` and `(dx, dy)` in world coordinates.
   * Used when switching canvas aspect ratios so existing artwork stays centered and never gets clipped off-paper.
   */
  transformAllStrokes (scale: number, dx: number, dy: number): void {
    const safeScale = Math.max(0.05, scale)
    if (Math.abs(safeScale - 1) < 0.0005 && Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return
    const visited = new Set<StrokeData>()
    const apply = (s: StrokeData) => {
      if (visited.has(s)) return
      visited.add(s)
      const pts = s.points
      for (let i = 0; i < s.pointCount; i++) {
        const base = i * STROKE_POINT_STRIDE
        pts[base] = pts[base] * safeScale + dx
        pts[base + 1] = pts[base + 1] * safeScale + dy
      }
      if (Math.abs(safeScale - 1) >= 0.0005) {
        s.config.size = Math.max(0.5, s.config.size * safeScale)
      }
      s.bbox = [
        s.bbox[0] * safeScale + dx,
        s.bbox[1] * safeScale + dy,
        s.bbox[2] * safeScale + dx,
        s.bbox[3] * safeScale + dy
      ]
    }
    for (const s of this.baseStrokes) apply(s)
    for (const cmd of this.commands) {
      if (cmd.type === 'addStroke') apply(cmd.stroke)
      else if (cmd.type === 'clear') {
        for (const s of cmd.clearedStrokes) apply(s)
      }
    }
  }

  /**
   * Shifts all stored strokes (base + undo/redo stack) by (dx, dy) in world coordinates.
   */
  translateAllStrokes (dx: number, dy: number): void {
    this.transformAllStrokes(1, dx, dy)
  }
}
