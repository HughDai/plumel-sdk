# plumel

[English](./README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](https://www.typescriptlang.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#安装)

为 Wacom 等数位板打造的零框架浏览器手写与书法画布 SDK，源自 [Plumel Studio](https://plumel.hughdai.com/) 核心引擎。

专注真实数字墨迹体验：支持 8192 级压感与倾斜角、7 款精调笔刷、单通道平滑矢量轮廓渲染、紧凑二进制 `.fdraw` + 通用 JSON 双格式序列化、无损 SVG 导出以及逐笔动态回放。

---

## 目录

- [核心特性](#核心特性)
- [安装](#安装)
- [子入口与按需引入](#子入口与按需引入)
- [快速开始](#快速开始)
- [API 参考](#api-参考)
  - [`createBoard`（`plumel`）](#createboardplumel)
  - [枚举与常量](#枚举与常量)
  - [`createPlayer`（`plumel/player`）](#createplayerplumelplayer)
  - [编解码器（`plumel/codec`）](#编解码器plumelcodec)
  - [SVG 导出（`plumel/svg`）](#svg-导出plumelsvg)
  - [底层引擎（`plumel/engine`）](#底层引擎plumelengine)
- [本地开发与联调](#本地开发与联调)
- [作品示例](#作品示例)
- [开源协议](#开源协议)

---

## 核心特性

- **零 UI 框架依赖**：可无缝接入原生 JS、Vue、React、Svelte 或 Web Components。
- **数位板原生输入管线**：支持 Pointer Events 高频合并采样、8192 级压感、倾斜角（Tilt）、翻转笔尾自动切换橡皮、手掌防误触、压感曲线、防抖稳笔（Stabilizer）与纸面阻尼模拟。
- **7 款精调笔刷**：弹性钢笔（`flexNib`）、圆珠笔（`circle`）、平尖（`calligraphy`）、秀丽笔（`brushPen`）、马克笔（`highlighter`）、蜡笔（`crayon`）、水彩笔（`watercolor`）。
- **高清渲染与无损导出**：单通道超椭圆矢量轮廓（杜绝印章叠加导致的边缘发硬）、2x–3x SSAA 渲染缓冲、支持橡皮擦 `<mask>` 的无损 SVG 导出以及高清 PNG 导出。
- **双格式数据持久化**：紧凑二进制 `.fdraw`（Delta + ZigZag Varint + Gzip，单幅作品通常仅 5–40 KB）与可读性强的通用 JSON 格式。
- **无 DOM 服务端 / Worker 支持**：`plumel/codec` 与 `plumel/svg` 零 DOM 依赖，可直接在 Node.js、Deno、Bun 或 Cloudflare Workers 中运行。

---

## 安装

```bash
npm install plumel
```

`plumel` 为**纯零运行时依赖**。

---

## 子入口与按需引入

`plumel` 拆分为 5 个支持 Tree-Shaking 的子入口，按业务场景按需引入：

| 子入口 | 用途 | 运行环境 | 外部依赖 |
| --- | --- | --- | --- |
| `plumel` | 交互式手写画板（`createBoard`）+ 常用枚举与类型 | 浏览器 | 无 |
| `plumel/player` | 只读逐笔回放播放器（`createPlayer`） | 浏览器 | 无 |
| `plumel/codec` | `.fdraw` 二进制与 JSON 编解码（`encodeFdraw`、`decodeFdraw`、`serializeDocumentToJSON`、`deserializeDocumentFromJSON`） | 浏览器 / Node / Worker | 无 |
| `plumel/svg` | 无损矢量 SVG 导出（`exportDocumentToSVG`） | 浏览器 / Node / Worker | 无 |
| `plumel/engine` | 完整底层原语（`CanvasEngine`、`InputController`、`StrokeReplayController`、`BrushRenderer`、`CommandHistory`、`WritingSoundEngine`） | 浏览器 | 无 |

---

## 快速开始

### 1. 嵌入交互式手写画板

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

// 监听历史栈变化，用于同步业务 UI 按钮状态
const offHistory = board.on('historyChange', ({ canUndo, canRedo, strokeCount }) => {
  console.log({ canUndo, canRedo, strokeCount })
})

// 切换笔刷、撤销重做
board.setBrush(BRUSH_MODE.BrushPen)
board.undo()

// 导出多格式作品
const svgString = board.exportSVG()
const pngBlob = await board.exportPNG()
const fdrawBytes = await board.exportFdraw()
const jsonString = board.exportJSON()

// 组件卸载时清理事件监听、ResizeObserver 与画布内存
offHistory()
board.destroy()
```

### 2. 只读逐笔回放播放器

```ts
import { createPlayer } from 'plumel/player'

const player = createPlayer(document.getElementById('player')!, {
  speed: 2,
  autoFit: true
})

player.subscribe((state) => {
  console.log(`回放进度：${Math.round(state.progress * 100)}%（第 ${state.currentStroke}/${state.totalStrokes} 笔）`)
})

await player.loadFdraw(fdrawBytes)
player.play()
```

### 3. 服务端 / Worker 无 DOM 编解码与 SVG 渲染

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

## API 参考

### `createBoard`（`plumel`）

```ts
function createBoard(container: HTMLElement, options?: PlumelBoardOptions): PlumelBoard
```

在 `container` 内挂载多层绘制画布与输入/手势控制器。请确保 `container` 具有明确宽高（例如 `position: relative; width: 100%; height: 600px;`）。

#### `PlumelBoardOptions` 配置项

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `brush` | `BRUSH_MODE` | `BRUSH_MODE.FlexNib` | 初始笔刷模式 |
| `size` | `number` | 各笔刷默认值（`4`–`18`） | 基础笔刷直径（CSS px） |
| `color` | `string` | `'#ffffff'` | 初始墨水颜色（支持 hex / `rgb()` / `rgba()`） |
| `opacity` | `number` | `1` | 笔迹不透明度（`0`–`1`） |
| `backgroundColor` | `string` | `'#002217'` | 纸面/画布背景色 |
| `paperTexture` | `PAPER_TEXTURE` | `PAPER_TEXTURE.Notebook` | 程序化纸纹（`smooth`、`notebook`、`watercolor`、`xuan`、`kraft`） |
| `paperFriction` | `number` | `35` | 纸面书写阻尼感（`0`–`100`） |
| `guidelineMode` | `GUIDELINE_MODE` | `GUIDELINE_MODE.None` | 练字辅助格（导出时自动隐藏） |
| `stabilizer` | `number` | `25` | 坐标与压感防抖稳笔强度（`0`–`100`） |
| `pressureDeadzone` | `number` | `0` | 起笔压感死区阈值（`0`–`100`） |
| `pressureCurve` | `PRESSURE_CURVE` | `PRESSURE_CURVE.Linear` | 压感响应曲线（`linear`、`soft`、`hard`） |
| `hasSizePressure` | `boolean` | `true` | 是否启用压感控制粗细 |
| `hasOpacityPressure` | `boolean` | `false` | 是否启用压感控制透明度 |
| `simulateMousePressure` | `boolean` | `true` | 鼠标书写时是否按运笔速度模拟压感 |
| `aspect` | `CANVAS_ASPECT` | `CANVAS_ASPECT.Free` | 固定纸张画幅（`free`、`9:16`、`3:4`、`1:1`、`16:9`） |
| `enableZoomPan` | `boolean` | `true` | 是否启用滚轮缩放平移与 `空格 + 拖拽` 平移 |
| `enableTouchGestures` | `boolean` | `true` | 是否启用双指捏合缩放与平移 |
| `enableTailEraser` | `boolean` | `true` | 是否支持翻转数位笔尾自动切橡皮 |
| `enableCursorOverlay` | `boolean` | `true` | 是否显示 GPU 加速的笔尖形状光标 |
| `watermark` | `WatermarkOptions \| false` | `false` | 导出水印配置（`{ url?, brand?, showEmblem? }`），三方接入默认关闭 |
| `sound` | `boolean \| { volume?: number }` | `false` | 是否开启程序化纸笔书写音效（默认关闭） |

#### `PlumelBoard` 实例方法

**笔刷与画布**

| 方法 | 说明 |
| --- | --- |
| `setBrush(mode, applyDefaultSize = true)` | 切换笔刷（自动切回书写模式，默认应用该笔刷推荐粗细） |
| `setPenMode(mode)` | 在 `PEN_MODE.Pen` 与 `PEN_MODE.Eraser` 之间切换 |
| `setBrushOptions(patch)` | 批量更新 `size`、`color`、`opacity`、`stabilizer`、`pressureDeadzone`、`pressureCurve`、`hasSizePressure`、`hasOpacityPressure`、`simulateMousePressure` |
| `setBackgroundColor(color, recordHistory = true)` | 修改纸张背景色（默认记录到撤销栈） |
| `setPaperTexture(texture, friction?)` | 切换纸纹材质与可选阻尼强度（`0`–`100`） |
| `setGuideline(mode)` | 切换练字辅助格（不会写入 PNG/SVG 导出） |
| `setAspect(aspect, fitMode = 'contain')` | 切换画幅比例，保持已有笔迹 1:1 比例无损居中 |
| `setWatermark(watermark)` | 配置自定义导出水印或传 `false` 关闭 |

**历史与视口**

| 方法 | 说明 |
| --- | --- |
| `undo(): boolean` | 撤销一步，返回是否成功撤销 |
| `redo(): boolean` | 重做一步，返回是否成功重做 |
| `clear(): void` | 清空画布（支持撤销恢复） |
| `resetViewport(): void` | 重置缩放与平移至默认视图 |
| `fitToContent(): void` | 自动居中并缩放以完整显示全部笔迹与图片 |
| `resize(): void` | 手动同步画布尺寸（容器变化已默认通过 `ResizeObserver` 自动响应） |

**数据读写与导出**

| 方法 | 说明 |
| --- | --- |
| `getDocument(): DrawingDocument` | 获取当前文档对象（元数据、笔迹数组、画布图片） |
| `loadDocument(doc, { autoFit = true }?)` | 加载 `DrawingDocument` |
| `exportJSON(): string` | 序列化为通用 JSON 字符串 |
| `loadJSON(json, { autoFit = true }?)` | 从 JSON 字符串加载作品 |
| `exportFdraw(): Promise<Uint8Array>` | 编码为紧凑 Gzip 压缩 `.fdraw` 二进制 |
| `loadFdraw(bytes, { autoFit = true }?)` | 解码并加载 `.fdraw` 二进制 |
| `exportPNG(options?): Promise<Blob>` | 导出高清 PNG（支持 `{ includeBackground?, includePaper?, aspect? }`） |
| `exportSVG(options?): string` | 导出无损矢量 SVG（支持 `{ includeBackground?, aspect? }`） |

**事件订阅与销毁**

```ts
const unsubscribe = board.on(event, handler)
```

| 事件名 | 回调载荷 | 触发时机 |
| --- | --- | --- |
| `strokeStart` | `void` | 落笔开始书写 |
| `strokeEnd` | `StrokeData \| null` | 抬笔结束（或取消）单笔 |
| `historyChange` | `{ canUndo, canRedo, index, total, strokeCount }` | 落笔提交、撤销、重做、清空或加载文档 |
| `viewportChange` | `{ scale, offsetX, offsetY, isDefault }` | 缩放、平移、窗口变化或切换画幅 |
| `pointerTypeChange` | `'pen' \| 'mouse' \| 'touch'` | 检测到输入设备切换 |

组件卸载时请务必调用 `board.destroy()`，彻底释放 DOM/Window 监听器、`ResizeObserver`、Canvas 与音频上下文。

---

### 枚举与常量

- **`BRUSH_MODE`**：`FlexNib`（`'flexNib'`）、`Circle`（`'circle'`）、`Calligraphy`（`'calligraphy'`）、`BrushPen`（`'brushPen'`）、`Highlighter`（`'highlighter'`）、`Crayon`（`'crayon'`）、`Watercolor`（`'watercolor'`）*（兼容历史笔刷：`Chalk`、`Square`、`ChineseBrush`、`Pencil`）*
- **`PEN_MODE`**：`Pen`（`'pen'`）、`Eraser`（`'eraser'`）
- **`PAPER_TEXTURE`**：`Smooth`、`Notebook`、`Watercolor`、`Xuan`、`Kraft`
- **`GUIDELINE_MODE`**：`None`、`Ruled`、`Vertical`、`Grid`、`Tian`、`Mi`、`Calligraphy55`
- **`CANVAS_ASPECT`**：`Free`（`'free'`）、`Portrait9x16`（`'9:16'`）、`Portrait3x4`（`'3:4'`）、`Square1x1`（`'1:1'`）、`Landscape16x9`（`'16:9'`）
- **`EXPORT_ASPECT`**：`Original`（`'original'`）、`Portrait9x16`（`'9:16'`）、`Portrait3x4`（`'3:4'`）、`Square1x1`（`'1:1'`）、`Landscape16x9`（`'16:9'`）
- **`PRESSURE_CURVE`**：`Linear`、`Soft`、`Hard`

---

### `createPlayer`（`plumel/player`）

```ts
function createPlayer(container: HTMLElement, options?: PlumelPlayerOptions): PlumelPlayer
```

**配置项（`PlumelPlayerOptions`）**：

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `speed` | `number` | `2` | 回放倍速（如 `1`、`2`、`4`、`8`） |
| `autoFit` | `boolean` | `true` | 加载作品时自动居中适配容器 |
| `paperTexture` | `PAPER_TEXTURE` | `PAPER_TEXTURE.Notebook` | 背景纸纹材质 |
| `watermark` | `WatermarkOptions \| false` | `false` | 导出延时视频时的可选水印 |

**实例方法（`PlumelPlayer`）**：

- `loadDocument(doc)` / `loadFdraw(bytes)` / `loadJSON(json)`：加载待回放作品
- `play()` / `pause()` / `togglePlay()`：播放、暂停与切换
- `setSpeed(speed)`：动态调整回放倍速
- `seek(progress)`：跳转至归一化进度（`0`..`1`）
- `exportVideo({ speed?, aspect?, includeCover?, createMuxer? })`：默认基于浏览器原生 `MediaRecorder` 导出 60fps 延时视频 `Blob`（零依赖）；也可传入自定义的 `VideoMuxerFactory` 适配器（`{ addVideoChunk, finalize, mimeType? }`）对接 WebCodecs `VideoEncoder` 与任意封装库
- `cancelVideoExport()`：取消正在进行的视频导出（Promise 会以 `VideoExportCancelledError` 拒绝）
- `subscribe(listener)`：订阅 `ReplayState` 状态（含 `active`、`playing`、`progress`、`speed`、`currentStroke`、`totalStrokes`、`exportingVideo`、`exportProgress`、`exportStage`），返回取消订阅函数
- `destroy()`：销毁播放器并释放资源

---

### 编解码器（`plumel/codec`）

纯 TypeScript 实现，无 DOM 依赖：

| 函数 | 签名 | 说明 |
| --- | --- | --- |
| `encodeFdraw` | `(doc: DrawingDocument, opts?: { compress?: boolean }) => Promise<Uint8Array>` | 编码为 `.fdraw` v1 紧凑二进制（默认开启 Gzip） |
| `decodeFdraw` | `(input: ArrayBuffer \| Uint8Array) => Promise<DrawingDocument>` | 解码 `.fdraw` 二进制（内置文件头与点数安全上限校验） |
| `isFdrawBinary` | `(input: ArrayBuffer \| Uint8Array) => boolean` | 判断是否为 `"FDRW"` 魔数头 |
| `serializeDocumentToJSON` | `(doc: DrawingDocument) => string` | 序列化为可读的通用 JSON |
| `deserializeDocumentFromJSON` | `(json: string) => DrawingDocument` | 解析并校验 JSON 为 `DrawingDocument` |

---

### SVG 导出（`plumel/svg`）

纯 TypeScript 实现，无 DOM 依赖：

```ts
exportDocumentToSVG(doc: DrawingDocument, options?: {
  includeBackground?: boolean          // 默认: true
  aspect?: EXPORT_ASPECT               // 默认: EXPORT_ASPECT.Original
  bitmapLookup?: (src: string) => HTMLImageElement | null
  watermark?: WatermarkOptions | false // 默认: false
}): string
```

---

### 底层引擎（`plumel/engine`）

如果你需要构建类似 [Plumel Studio](https://plumel.hughdai.com/) 的完整应用（含画布贴图图层、历史进度条拖动、笔迹一键换色、临摹底图等深度能力），可通过 `plumel/engine` 直接引入底层原语：

- `CanvasEngine`、`InputController`、`StrokeReplayController`
- `BrushRenderer`、`brushTextureCache`、`CommandHistory`、`StrokeBuilder`
- `PointStabilizer`、`MinDistanceFilter`、`VelocityPressureSimulator`、`PaperFrictionFilter`
- `WritingSoundEngine`、`SVGOverlay`、`computePaperFitViewport`、`computeExportFraming`

---

## 本地开发与联调

```bash
# 安装依赖
npm install

# 类型检查
npm run typecheck

# 运行单元测试（Vitest）
npm test

# 构建 ESM 产物与 .d.ts 类型声明到 dist/
npm run build

# 监听模式构建
npm run dev
```

### 在宿主 Vite 项目中源码直连热更新调试

在宿主应用的 `vite.config.ts` 中添加以下 alias，即可直接指向 `plumel-sdk/src/` 实现修改 SDK 源码后的秒级热更新（无需每次重新 build）：

```ts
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

## 作品示例

以下示例均基于 Plumel 引擎在浏览器中连接数位板直接书写完成。

### 英文手写与签名

#### English Alphabet

![English Alphabet](./docs/showcase/english-alphabet.webp)

#### Business Penmanship

<img src="./docs/showcase/business-penmanship.webp" alt="Business Penmanship" width="360" />

#### John Hancock

![John Hancock](./docs/showcase/john-hancock.webp)

#### Hugh Dai

![Hugh Dai Signature](./docs/showcase/hugh-dai-signature.webp)

#### 美国州名手写体 (U.S. States)

<img src="./docs/showcase/us-states.webp" alt="美国州名手写体" width="360" />

### 中文书法

#### 兰亭集序

![兰亭集序](./docs/showcase/lantingjixu.webp)

#### 内阁总理大臣臣袁世凯跪奏

<img src="./docs/showcase/yuanshikai.webp" alt="内阁总理大臣臣袁世凯跪奏" width="360" />

#### 翰林院修撰臣戴旭谨奏

<img src="./docs/showcase/hanlin-memorial.webp" alt="翰林院修撰臣戴旭谨奏" width="360" />

---

## 开源协议

[MIT](./LICENSE) © Hugh Dai
