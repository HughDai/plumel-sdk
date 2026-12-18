export enum SIZE {
  Large = 'large',
  Medium = 'medium',
  Small = 'small'
}

export enum PEN_BUTTON {
  /** 鼠标移动且无按钮被按压 */
  None = 0x0,
  /** 鼠标左键、触摸接触、压感笔接触（无额外按钮被按压） */
  Tip = 0x1,
  /** 鼠标右键 / 笔杆第一侧键 */
  Barrel = 0x2,
  /** 鼠标中键 / 笔杆第二侧键 */
  Middle = 0x4,
  /** 鼠标X1 (back) */
  Back = 0x8,
  /** 鼠标X2 (forward) */
  Forward = 0x10,
  /** 压感笔接触且笔尾橡皮擦端被按压 */
  Eraser = 0x20
}

export enum POINTER_TYPE {
  Touch = 'touch',
  Mouse = 'mouse',
  Pen = 'pen'
}

export enum PEN_MODE {
  Pen = 'pen',
  Eraser = 'eraser'
}

export enum BRUSH_MODE {
  Circle = 'circle',
  FlexNib = 'flexNib',
  Calligraphy = 'calligraphy',
  ChineseBrush = 'chineseBrush',
  Pencil = 'pencil',
  Chalk = 'chalk',
  Square = 'square',
  Highlighter = 'highlighter',
  BrushPen = 'brushPen',
  Crayon = 'crayon',
  Watercolor = 'watercolor'
}

/** The curated brushes shown in the active toolbar (legacy/hidden modes remain decodable for old .fdraw files) */
export const ACTIVE_BRUSH_MODES: readonly BRUSH_MODE[] = [
  BRUSH_MODE.FlexNib,
  BRUSH_MODE.Circle,
  BRUSH_MODE.Calligraphy,
  BRUSH_MODE.BrushPen,
  BRUSH_MODE.Square,
  BRUSH_MODE.Crayon,
  BRUSH_MODE.Watercolor
] as const

export enum GUIDELINE_MODE {
  None = 'none',
  Copperplate = 'copperplate',
  Tian = 'tian',
  Mi = 'mi',
  Lined = 'lined',
  Vertical = 'vertical'
}

export enum PAPER_TEXTURE {
  Smooth = 'smooth',
  Notebook = 'notebook',
  Xuan = 'xuan',
  Rough = 'rough'
}

export enum PRESSURE_CURVE {
  Soft = 'soft',
  Linear = 'linear',
  Hard = 'hard'
}

export enum CANVAS_ASPECT {
  Free = 'free',
  Portrait9x16 = '9:16',
  Portrait3x4 = '3:4',
  Square1x1 = '1:1',
  Landscape16x9 = '16:9'
}

export enum EXPORT_ASPECT {
  Original = 'original',
  Portrait9x16 = '9:16',
  Portrait3x4 = '3:4',
  Square1x1 = '1:1',
  Landscape16x9 = '16:9'
}

export enum BRUSH_ACTION {
  startLine = 's',
  goLine = 'g',
  endLine = 'e'
}

export const MAX_BRUSH_SIZE = 32

export const BRUSH_DEFAULT_SIZES: Record<BRUSH_MODE, number> = {
  [BRUSH_MODE.Circle]: 2,
  [BRUSH_MODE.FlexNib]: 4,
  [BRUSH_MODE.Calligraphy]: 10,
  [BRUSH_MODE.ChineseBrush]: 14,
  [BRUSH_MODE.Pencil]: 4,
  [BRUSH_MODE.Chalk]: 12,
  [BRUSH_MODE.Square]: 10,
  [BRUSH_MODE.Highlighter]: 16,
  [BRUSH_MODE.BrushPen]: 5,
  [BRUSH_MODE.Crayon]: 14,
  [BRUSH_MODE.Watercolor]: 20
}

export const DEFAULT_STAGE_CONFIG = {
  size: BRUSH_DEFAULT_SIZES[BRUSH_MODE.FlexNib],
  opacity: 100,
  penMode: PEN_MODE.Pen,
  brushMode: BRUSH_MODE.FlexNib,
  guidelineMode: GUIDELINE_MODE.None,
  paperTexture: PAPER_TEXTURE.Smooth,
  paperFriction: 0,
  soundEnabled: false,
  soundVolume: 40,
  colors: {
    brush: 'rgba(255, 0, 0, 1)',
    layer: 'rgba(0, 34, 23, 1)'
  },
  hasSizePressure: true,
  hasOpacityPressure: false,
  pressureCurve: PRESSURE_CURVE.Linear,
  pressureThreshold: 2,
  penOnly: false,
  simulateMousePressure: true,
  stabilizer: 25
}

export const STAGE_CONFIG = DEFAULT_STAGE_CONFIG
