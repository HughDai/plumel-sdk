import { describe, expect, it, vi } from 'vitest'
import { CommandHistory, DEFAULT_MAX_HISTORY_STEPS } from '../../src/core/history'
import { StrokeBuilder } from '../../src/core/stroke'
import { BRUSH_MODE, PEN_MODE } from '../../src/shared/constants'

function makeStroke (x: number, color = '#ff0000') {
  const b = new StrokeBuilder({
    size: 6,
    color,
    opacity: 1,
    penMode: PEN_MODE.Pen,
    brushMode: BRUSH_MODE.Circle,
    hasSizePressure: true,
    hasOpacityPressure: false
  })
  b.push({ x, y: 10, pressure: 0.5 })
  b.push({ x: x + 20, y: 30, pressure: 0.8 })
  return b.build()
}

describe('CommandHistory (Bounded 60-step Undo / Redo)', () => {
  it('caps undoable history to maxSteps (default 60) while baking older strokes into baseStrokes', () => {
    const history = new CommandHistory('#002217')
    const bakedEvents: string[] = []
    history.onBake((cmd) => bakedEvents.push(cmd.type))

    expect(history.maxSteps).toBe(DEFAULT_MAX_HISTORY_STEPS)
    expect(DEFAULT_MAX_HISTORY_STEPS).toBe(60)

    const totalPushes = DEFAULT_MAX_HISTORY_STEPS + 7
    for (let i = 0; i < totalPushes; i++) {
      history.push({ type: 'addStroke', stroke: makeStroke(i * 10) })
    }

    // Only 60 steps remain undoable; 7 oldest strokes are baked into baseStrokes
    expect(history.totalCommands).toBe(DEFAULT_MAX_HISTORY_STEPS)
    expect(history.index).toBe(DEFAULT_MAX_HISTORY_STEPS)
    expect(bakedEvents).toHaveLength(7)
    expect(history.getBaseStrokes()).toHaveLength(7)
    // All 67 strokes remain active on canvas
    expect(history.getActiveStrokes()).toHaveLength(totalPushes)

    // Undoing all 60 steps leaves the 7 baked base strokes intact
    for (let i = 0; i < DEFAULT_MAX_HISTORY_STEPS; i++) history.undo()
    expect(history.canUndo).toBe(false)
    expect(history.getActiveStrokes()).toHaveLength(7)
  })

  it('loads imported/sample strokes into baseStrokes so history starts clean and Clear is undoable', () => {
    const history = new CommandHistory('#002217')
    history.loadStrokes([makeStroke(10), makeStroke(50)], '#002217')

    expect(history.totalCommands).toBe(0)
    expect(history.canUndo).toBe(false)
    expect(history.hasVisibleStrokes).toBe(true)
    expect(history.getActiveStrokes()).toHaveLength(2)

    // Clear removes base strokes cleanly and IS undoable
    history.push({ type: 'clear', clearedStrokes: history.getActiveStrokes() })
    expect(history.getActiveStrokes()).toHaveLength(0)
    expect(history.hasVisibleStrokes).toBe(false)
    expect(history.canUndo).toBe(true)

    history.undo()
    expect(history.getActiveStrokes()).toHaveLength(2)
    expect(history.hasVisibleStrokes).toBe(true)

    history.redo()
    expect(history.getActiveStrokes()).toHaveLength(0)
  })

  it('never leaks undone strokes in getActiveStrokes()', () => {
    const history = new CommandHistory()
    history.push({ type: 'addStroke', stroke: makeStroke(1) })
    history.push({ type: 'addStroke', stroke: makeStroke(2) })
    history.push({ type: 'addStroke', stroke: makeStroke(3) })

    history.undo()
    expect(history.getActiveStrokes()).toHaveLength(2)
    expect(history.canRedo).toBe(true)

    history.push({ type: 'addStroke', stroke: makeStroke(4) })
    expect(history.canRedo).toBe(false)
    expect(history.getActiveStrokes()).toHaveLength(3)
    expect(history.totalCommands).toBe(3)
  })

  it('tracks background color changes and supports travel()', () => {
    const listener = vi.fn()
    const history = new CommandHistory('rgba(0, 34, 23, 1)')
    history.subscribe(listener)

    history.push({ type: 'addStroke', stroke: makeStroke(10) })
    history.push({ type: 'changeBg', from: 'rgba(0, 34, 23, 1)', to: '#ffffff' })
    history.push({ type: 'addStroke', stroke: makeStroke(20) })

    expect(history.getActiveBgColor()).toBe('#ffffff')

    history.travel(1)
    expect(history.getActiveBgColor()).toBe('rgba(0, 34, 23, 1)')
    expect(history.getActiveStrokes()).toHaveLength(1)

    history.travel(3)
    expect(history.getActiveBgColor()).toBe('#ffffff')
    expect(history.getActiveStrokes()).toHaveLength(2)
    expect(listener).toHaveBeenCalled()
  })

  it('supports undoable, redoable, and baked recolor commands without mutating originals', () => {
    const history = new CommandHistory('#002217', 3)
    const baseRed = makeStroke(10, '#ff0000')
    const baseGold = makeStroke(40, '#ffd140')
    history.loadStrokes([baseRed, baseGold], '#002217')

    const liveRed = makeStroke(70, '#ff0000')
    history.push({ type: 'addStroke', stroke: liveRed })

    // Recolor only red strokes (both base and live) to sumi black
    history.push({
      type: 'recolor',
      fromColors: { [baseRed.id]: '#ff0000', [liveRed.id]: '#ff0000' },
      toColor: '#16181c'
    })

    const afterRecolor = history.getActiveStrokes()
    expect(afterRecolor.map(s => s.config.color)).toEqual(['#16181c', '#ffd140', '#16181c'])
    // Originals remain untouched
    expect(baseRed.config.color).toBe('#ff0000')
    expect(liveRed.config.color).toBe('#ff0000')

    // Undo restores original colors
    history.undo()
    expect(history.getActiveStrokes().map(s => s.config.color)).toEqual(['#ff0000', '#ffd140', '#ff0000'])

    // Redo reapplies recolor
    history.redo()
    expect(history.getActiveStrokes().map(s => s.config.color)).toEqual(['#16181c', '#ffd140', '#16181c'])

    // Pushing 3 more commands overflows maxSteps=3 (2 + 3 = 5) and bakes both addStroke and recolor into baseStrokes
    history.push({ type: 'addStroke', stroke: makeStroke(100, '#ffffff') })
    history.push({ type: 'addStroke', stroke: makeStroke(130, '#ffffff') })
    history.push({ type: 'addStroke', stroke: makeStroke(160, '#ffffff') })
    expect(history.getBaseStrokes().map(s => s.config.color)).toEqual(['#16181c', '#ffd140', '#16181c'])
    expect(history.getActiveStrokes().map(s => s.config.color)).toEqual([
      '#16181c',
      '#ffd140',
      '#16181c',
      '#ffffff',
      '#ffffff',
      '#ffffff'
    ])
  })
})
