# plumel

**English** | [简体中文](./README.zh-CN.md)

A JavaScript/TypeScript SDK for adding realistic handwriting and calligraphy canvases to web applications.

Plumel makes it easy to build natural pen-on-paper writing experiences in the browser—such as handwritten notes, calligraphy practice, electronic signatures, and stroke-by-stroke replay. It supports pen-tablet pressure and tilt (with velocity-based pressure simulation for mice), ships with 6 built-in brushes and paper textures, and lets you save/load stroke data or export HD PNGs, lossless SVGs, and timelapse videos.

---

## Table of Contents

- [Features](#features)
- [Installation](#installation)
- [Subpath Exports](#subpath-exports)
- [Quick Start](#quick-start)
- [API Reference](#api-reference)
  - [`createBoard` (`plumel`)](#createboard-plumel)
  - [Enums & Constants](#enums--constants)
  - [`createPlayer` (`plumel/player`)](#createplayer-plumelplayer)
  - [Codec (`plumel/codec`)](#codec-plumelcodec)
  - [SVG Exporter (`plumel/svg`)](#svg-exporter-plumelsvg)
  - [Low-Level Engine (`plumel/engine`)](#low-level-engine-plumelengine)
- [Development](#development)
- [Showcase](#showcase)
- [License](#license)

---

## Features

- **Natural Pen & Stylus Input** — Captures 8192-level pressure, tilt angle, and tail-eraser flipping from pen tablets and styluses (Wacom, Apple Pencil, etc.), with palm rejection, stroke stabilization, custom pressure curves, and paper friction. Mouse drawing also simulates natural line weight from stroke velocity.
- **6 Built-in Brushes & Paper Styles** — Includes Flex Fountain Pen (`flexNib`), Gel Pen (`circle`), Calligraphy (`calligraphy`), Brush Pen (`brushPen`), Marker (`square`), and Highlighter (`highlighter`), along with procedural paper textures and practice grids.
- **Crisp Rendering & Multi-Format Export** — Smooth vector stroke outlines and supersampled canvas rendering with no jagged edges. Export HD PNGs, lossless vector SVGs (preserving eraser masks), or 60fps timelapse videos.
- **Stroke Storage & Replay** — Includes a built-in player to replay the entire writing process at any speed. Save and reload stroke data as standard JSON or as a compact compressed binary format (`.fdraw`, typically 5–40 KB per artwork) for fast storage and transfer.
- **Easy to Integrate Anywhere** — Zero runtime dependencies; works directly with Vanilla JS, React, Vue, Svelte, or any frontend stack. The codec and SVG export modules have no DOM dependencies and run in Node.js, Deno, Bun, or Cloudflare Workers.

---

## Installation

```bash
npm install plumel
```

`plumel` has **zero runtime dependencies**.

---

## Subpath Exports

`plumel` is split into 5 tree-shakeable entry points so you only bundle what your app needs:

| Entry Point | Purpose | Environment | External Deps |
| --- | --- | --- | --- |
| `plumel` | Interactive handwriting board (`createBoard`) + enums & types | Browser | None |
| `plumel/player` | Read-only animated stroke replay player (`createPlayer`) | Browser | None |
| `plumel/codec` | Binary (`.fdraw`) & JSON stroke serialization (`encodeFdraw`, `decodeFdraw`, `serializeDocumentToJSON`, `deserializeDocumentFromJSON`) | Browser / Node / Worker | None |
| `plumel/svg` | Lossless vector SVG export (`exportDocumentToSVG`) | Browser / Node / Worker | None |
| `plumel/engine` | Full low-level primitives (`CanvasEngine`, `InputController`, `StrokeReplayController`, `BrushRenderer`, `CommandHistory`, `WritingSoundEngine`) | Browser | None |

---

## Quick Start

### 1. Interactive Handwriting Board

```ts
import { createBoard, BRUSH_MODE, PAPER_TEXTURE } from 'plumel'

const container = document.getElementById('stage')!

const board = createBoard(container, {
  brush: BRUSH_MODE.FlexNib,
  color: '#ffffff',
  backgroundColor: '#002217',
  size: 6,
  stabilizer: 25,
  paperTexture: PAPER_TEXTURE.Notebook
})

// Subscribe to history changes to sync your toolbar buttons
const offHistory = board.on('historyChange', ({ canUndo, canRedo, strokeCount }) => {
  console.log({ canUndo, canRedo, strokeCount })
})

// Switch brushes or undo/redo
board.setBrush(BRUSH_MODE.BrushPen)
board.undo()

// Export artworks
const svgString = board.exportSVG()
const pngBlob = await board.exportPNG()
const fdrawBytes = await board.exportFdraw()
const jsonString = board.exportJSON()

// Clean up listeners, ResizeObserver, and canvas memory on unmount
offHistory()
board.destroy()
```

### 2. Read-Only Stroke Replay Player

```ts
import { createPlayer } from 'plumel/player'

const player = createPlayer(document.getElementById('player')!, {
  speed: 2,
  autoFit: true
})

player.subscribe((state) => {
  console.log(`Progress: ${Math.round(state.progress * 100)}% (${state.currentStroke}/${state.totalStrokes})`)
})

await player.loadFdraw(fdrawBytes)
player.play()
```

### 3. Headless Codec & SVG Rendering (Node.js / Workers)

```ts
import { readFileSync } from 'node:fs'
import { decodeFdraw, serializeDocumentToJSON } from 'plumel/codec'
import { exportDocumentToSVG } from 'plumel/svg'

const bytes = readFileSync('./artwork.fdraw')
const doc = await decodeFdraw(bytes)

const svg = exportDocumentToSVG(doc, { includeBackground: true })
const json = serializeDocumentToJSON(doc)
```

---

## API Reference

### `createBoard` (`plumel`)

```ts
function createBoard(container: HTMLElement, options?: PlumelBoardOptions): PlumelBoard
```

Mounts a multi-layer drawing canvas and pointer/gesture controller inside `container`. The container should have an explicit width and height (e.g. `position: relative; width: 100%; height: 600px;`).

#### `PlumelBoardOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `brush` | `BRUSH_MODE` | `BRUSH_MODE.FlexNib` | Initial brush preset |
| `size` | `number` | Preset default (`4`–`18`) | Base stroke diameter in CSS px |
| `color` | `string` | `'#ffffff'` | Initial ink color (hex, `rgb()`, `rgba()`) |
| `opacity` | `number` | `1` | Stroke opacity (`0`–`1`) |
| `backgroundColor` | `string` | `'#002217'` | Canvas/paper background color |
| `paperTexture` | `PAPER_TEXTURE` | `PAPER_TEXTURE.Notebook` | Procedural paper grain (`smooth`, `notebook`, `watercolor`, `xuan`, `kraft`) |
| `paperFriction` | `number` | `35` | Subtle tactile drag resistance (`0`–`100`) |
| `guidelineMode` | `GUIDELINE_MODE` | `GUIDELINE_MODE.None` | Calligraphy practice grid overlay |
| `stabilizer` | `number` | `25` | Position & pressure smoothing (`0`–`100`) |
| `pressureDeadzone` | `number` | `0` | Minimum stylus pressure threshold (`0`–`100`) before starting a stroke |
| `pressureCurve` | `PRESSURE_CURVE` | `PRESSURE_CURVE.Linear` | Pressure response curve (`linear`, `soft`, `hard`) |
| `hasSizePressure` | `boolean` | `true` | Modulate stroke width by pressure |
| `hasOpacityPressure` | `boolean` | `false` | Modulate stroke opacity by pressure |
| `simulateMousePressure` | `boolean` | `true` | Simulate natural velocity pressure when drawing with a mouse |
| `aspect` | `CANVAS_ASPECT` | `CANVAS_ASPECT.Free` | Fixed paper ratio (`free`, `9:16`, `3:4`, `1:1`, `16:9`) |
| `enableZoomPan` | `boolean` | `true` | Enable wheel zoom/pan and `Space + drag` panning |
| `enableTouchGestures` | `boolean` | `true` | Enable two-finger pinch-zoom and pan |
| `enableTailEraser` | `boolean` | `true` | Auto-switch to eraser when flipping stylus tail |
| `enableCursorOverlay` | `boolean` | `true` | Render GPU-accelerated brush nib preview cursor |
| `watermark` | `WatermarkOptions \| false` | `false` | Optional export watermark (`{ url?, brand?, showEmblem? }`) |
| `sound` | `boolean \| { volume?: number }` | `false` | Procedural paper-writing Web Audio feedback |

#### `PlumelBoard` Methods

**Brush & Canvas**

| Method | Description |
| --- | --- |
| `setBrush(mode, applyDefaultSize = true)` | Switch active brush mode (switches pen mode back to `Pen`) |
| `setPenMode(mode)` | Toggle between `PEN_MODE.Pen` and `PEN_MODE.Eraser` |
| `setBrushOptions(patch)` | Update `size`, `color`, `opacity`, `stabilizer`, `pressureDeadzone`, `pressureCurve`, `hasSizePressure`, `hasOpacityPressure`, `simulateMousePressure` |
| `setBackgroundColor(color, recordHistory = true)` | Change paper/canvas background color (undoable by default) |
| `setPaperTexture(texture, friction?)` | Change procedural paper texture and optional friction (`0`–`100`) |
| `setGuideline(mode)` | Show/hide practice grids (never included in PNG/SVG exports) |
| `setAspect(aspect, fitMode = 'contain')` | Switch paper aspect ratio while preserving 1:1 stroke scale |
| `setWatermark(watermark)` | Configure or disable (`false`) export watermarks |

**History & Viewport**

| Method | Description |
| --- | --- |
| `undo(): boolean` | Undo the last command; returns `true` if a step was undone |
| `redo(): boolean` | Redo the last undone command; returns `true` if a step was redone |
| `clear(): void` | Clear all strokes (undoable) |
| `resetViewport(): void` | Reset zoom/pan to default 1:1 or fitted paper view |
| `fitToContent(): void` | Frame all strokes & images cleanly inside the viewport |
| `resize(): void` | Manually sync canvas backing store to container dimensions (also handled automatically via `ResizeObserver`) |

**Data & Export**

| Method | Description |
| --- | --- |
| `getDocument(): DrawingDocument` | Snapshot current document metadata, strokes, and images |
| `loadDocument(doc, { autoFit = true }?)` | Load a `DrawingDocument` into the board |
| `exportJSON(): string` | Serialize current artwork to portable JSON |
| `loadJSON(json, { autoFit = true }?)` | Load an artwork from JSON |
| `exportFdraw(): Promise<Uint8Array>` | Encode current artwork to compact gzipped `.fdraw` binary |
| `loadFdraw(bytes, { autoFit = true }?)` | Decode and load a `.fdraw` binary |
| `exportPNG(options?): Promise<Blob>` | Export HD PNG blob (`{ includeBackground?, includePaper?, aspect? }`) |
| `exportSVG(options?): string` | Export lossless vector SVG (`{ includeBackground?, aspect? }`) |

**Events & Lifecycle**

```ts
const unsubscribe = board.on(event, handler)
```

| Event | Payload | Fired When |
| --- | --- | --- |
| `strokeStart` | `void` | User begins drawing a stroke |
| `strokeEnd` | `StrokeData \| null` | User finishes (or cancels) a stroke |
| `historyChange` | `{ canUndo, canRedo, index, total, strokeCount }` | Any stroke commit, undo, redo, clear, or load |
| `viewportChange` | `{ scale, offsetX, offsetY, isDefault }` | Zoom, pan, resize, or aspect change |
| `pointerTypeChange` | `'pen' \| 'mouse' \| 'touch'` | Active input device changes |

Always call `board.destroy()` when unmounting to detach all DOM/window listeners, disconnect `ResizeObserver`, and release canvas/audio resources.

---

### Enums & Constants

- **`BRUSH_MODE`**: `FlexNib` (`'flexNib'`), `Circle` (`'circle'`), `Calligraphy` (`'calligraphy'`), `BrushPen` (`'brushPen'`), `Square` (`'square'`), `Highlighter` (`'highlighter'`) *(plus legacy modes `Crayon`, `Watercolor`, `Chalk`, `ChineseBrush`, `Pencil`)*
- **`PEN_MODE`**: `Pen` (`'pen'`), `Eraser` (`'eraser'`)
- **`PAPER_TEXTURE`**: `Smooth`, `Notebook`, `Watercolor`, `Xuan`, `Kraft`
- **`GUIDELINE_MODE`**: `None`, `Ruled`, `Vertical`, `Grid`, `Tian`, `Mi`, `Calligraphy55`
- **`CANVAS_ASPECT`**: `Free` (`'free'`), `Portrait9x16` (`'9:16'`), `Portrait3x4` (`'3:4'`), `Square1x1` (`'1:1'`), `Landscape16x9` (`'16:9'`)
- **`EXPORT_ASPECT`**: `Original` (`'original'`), `Portrait9x16` (`'9:16'`), `Portrait3x4` (`'3:4'`), `Square1x1` (`'1:1'`), `Landscape16x9` (`'16:9'`)
- **`PRESSURE_CURVE`**: `Linear`, `Soft`, `Hard`

---

### `createPlayer` (`plumel/player`)

```ts
function createPlayer(container: HTMLElement, options?: PlumelPlayerOptions): PlumelPlayer
```

**Options (`PlumelPlayerOptions`)**:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `speed` | `number` | `2` | Playback speed multiplier (e.g. `1`, `2`, `4`, `8`) |
| `autoFit` | `boolean` | `true` | Automatically center and fit artwork inside container |
| `paperTexture` | `PAPER_TEXTURE` | `PAPER_TEXTURE.Notebook` | Background paper texture |
| `watermark` | `WatermarkOptions \| false` | `false` | Optional watermark for exported timelapse videos |

**Methods (`PlumelPlayer`)**:

- `loadDocument(doc)` / `loadFdraw(bytes)` / `loadJSON(json)` — Load artwork for playback
- `play()` / `pause()` / `togglePlay()` — Playback transport controls
- `setSpeed(speed)` — Adjust playback speed multiplier
- `seek(progress)` — Jump to normalized position (`0`..`1`)
- `exportVideo({ speed?, aspect?, includeCover?, createMuxer? })` — Export 60fps timelapse `Blob` using native `MediaRecorder` by default (zero dependencies), or pass a custom `VideoMuxerFactory` adapter (`{ addVideoChunk, finalize, mimeType? }`) to pair with WebCodecs `VideoEncoder` and your preferred muxer
- `cancelVideoExport()` — Abort an in-progress video export (rejects with `VideoExportCancelledError`)
- `subscribe(listener)` — Subscribe to `ReplayState` updates (`active`, `playing`, `progress`, `speed`, `currentStroke`, `totalStrokes`, `exportingVideo`, `exportProgress`, `exportStage`); returns unsubscribe function
- `destroy()` — Release resources

---

### Codec (`plumel/codec`)

Pure TypeScript, zero DOM dependencies:

| Function | Signature | Description |
| --- | --- | --- |
| `encodeFdraw` | `(doc: DrawingDocument, opts?: { compress?: boolean }) => Promise<Uint8Array>` | Encode document to compact `.fdraw` v1 binary (gzip on by default) |
| `decodeFdraw` | `(input: ArrayBuffer \| Uint8Array) => Promise<DrawingDocument>` | Decode `.fdraw` binary with built-in size & header safety limits |
| `isFdrawBinary` | `(input: ArrayBuffer \| Uint8Array) => boolean` | Check `"FDRW"` magic header |
| `serializeDocumentToJSON` | `(doc: DrawingDocument) => string` | Serialize document to portable JSON |
| `deserializeDocumentFromJSON` | `(json: string) => DrawingDocument` | Parse and validate JSON back into a `DrawingDocument` |

---

### SVG Exporter (`plumel/svg`)

Pure TypeScript, zero DOM dependencies:

```ts
exportDocumentToSVG(doc: DrawingDocument, options?: {
  includeBackground?: boolean      // default: true
  aspect?: EXPORT_ASPECT           // default: EXPORT_ASPECT.Original
  bitmapLookup?: (src: string) => HTMLImageElement | null
  watermark?: WatermarkOptions | false // default: false
}): string
```

---

### Low-Level Engine (`plumel/engine`)

For building full-featured handwriting or drawing applications that need custom image layers, stroke recoloring, history scrubbing, or tracing overlays, `plumel/engine` exports all internal primitives:

- `CanvasEngine`, `InputController`, `StrokeReplayController`
- `BrushRenderer`, `brushTextureCache`, `CommandHistory`, `StrokeBuilder`
- `PointStabilizer`, `MinDistanceFilter`, `VelocityPressureSimulator`, `PaperFrictionFilter`
- `WritingSoundEngine`, `SVGOverlay`, `computePaperFitViewport`, `computeExportFraming`

---

## Development

```bash
# Install dev dependencies
npm install

# Type check
npm run typecheck

# Run unit tests (Vitest)
npm test

# Build ESM bundles + .d.ts declarations into dist/
npm run build

# Watch mode during development
npm run dev
```

### Local HMR Debugging with a Host Vite App

You can point a host Vite project directly at `plumel-sdk/src/` for instant hot-reload without rebuilding on every edit:

```ts
// Host app vite.config.ts
resolve: {
  alias: [
    { find: /^plumel\/engine$/, replacement: resolve('../plumel-sdk/src/engine.ts') },
    { find: /^plumel\/player$/, replacement: resolve('../plumel-sdk/src/player.ts') },
    { find: /^plumel\/codec$/, replacement: resolve('../plumel-sdk/src/codec.ts') },
    { find: /^plumel\/svg$/, replacement: resolve('../plumel-sdk/src/svg.ts') },
    { find: /^plumel$/, replacement: resolve('../plumel-sdk/src/index.ts') }
  ]
}
```

---

## Showcase

All artworks below were written directly in the browser with a pen tablet using this SDK.

### English Calligraphy & Signatures

#### English Alphabet

![English Alphabet](./docs/showcase/english-alphabet.webp)

#### Business Penmanship

<img src="./docs/showcase/business-penmanship.webp" alt="Business Penmanship" width="360" />

#### John Hancock

![John Hancock](./docs/showcase/john-hancock.webp)

#### Hugh Dai

![Hugh Dai Signature](./docs/showcase/hugh-dai-signature.webp)

#### U.S. States

<img src="./docs/showcase/us-states.webp" alt="U.S. States" width="360" />

### Chinese Handwriting

#### 兰亭集序 (Lantingji Xu · Preface to the Orchid Pavilion)

![Lantingji Xu](./docs/showcase/lantingjixu.webp)

#### 内阁总理大臣臣袁世凯跪奏 (Yuan Shikai Memorial)

<img src="./docs/showcase/yuanshikai.webp" alt="Yuan Shikai Memorial" width="360" />

#### 翰林院修撰臣戴旭谨奏 (Hanlin Imperial Memorial)

<img src="./docs/showcase/hanlin-memorial.webp" alt="Hanlin Imperial Memorial" width="360" />

#### 般若波罗蜜多心经 (Heart Sutra · Prajñāpāramitā)

<img src="./docs/showcase/heart-sutra.webp" alt="Heart Sutra" width="360" />

---

## License

[MIT](./LICENSE) © Hugh Dai
