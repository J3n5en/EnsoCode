# 组件规范

## 三层组件

| 目录 | 用途 | 命名 | 改动策略 |
|------|------|------|----------|
| `components/ui/` | base-ui 的样式封装 | kebab-case | 尽量不改，改了影响全局 |
| `components/app/` | 应用级组件（标题栏等） | PascalCase | 按需 |
| `components/settings/` | 设置页各面板与弹窗 | PascalCase | 业务改动主要在这里 |

**不要直接 import `@base-ui/react`**，一律经 `components/ui/` 封装。
需要的组件那里没有时，先看是否能用现有的组合出来，确实需要再新增一个封装文件，
风格对齐同目录既有文件（`cn()` 合并 className、透传 props、`data-slot` 标记）。

## className 落在哪一层

这是本仓库最容易出错的地方。`Input` 渲染的是**两层结构**：

```tsx
<span className={cn('relative inline-flex w-full rounded-lg border ...', className)}>
  <InputPrimitive className="h-8.5 w-full px-[calc(--spacing(3)-1px)] ..." />
</span>
```

传给 `Input` 的 `className` 落在**外层 span**（带边框那层），内部 `<input>` 有自己的
`px-3`。所以：

- 想改**边框、背景、高度、字号** → 直接传，`className="h-8 text-xs"`。
- 想改**内部输入区的内边距**（比如给图标腾位置）→ 必须用子选择器：

```tsx
// 正确
<Input className="[&_input]:pl-8" />
// 错误：撑的是外层容器内边距，整个输入区被往右推 2rem，视觉上一大片留白
<Input className="pl-8" />
```

实例见 `ProviderEditDialog.tsx` 的筛选框（`[&_input]:pl-8`）和 API Key 输入框
（`[&_input]:pr-10`）。

## 输入框内的图标要 z-10

图标绝对定位在 `Input` **之前**时会被输入框自身的 `bg-background` 盖住 ——
同层叠上下文里后来的定位元素覆盖先来的。加 `z-10`：

```tsx
<div className="relative min-w-0 flex-1">
  <Search className="pointer-events-none absolute left-2.5 top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
  <Input className="[&_input]:pl-8" />
</div>
```

写在 `Input` **之后**的元素（如 API Key 的眼睛按钮）不受影响。

## Field 不会自动撑满

`components/ui/field.tsx` 的 `Field` 是 `flex flex-col items-start`，
子元素会收缩到内容宽度。所以 `Field` 内的容器都要显式 `w-full`：

```tsx
<Field>
  <div className="flex w-full items-center justify-between">...</div>
  <div className="max-h-48 w-full overflow-y-auto rounded-md border p-1">...</div>
</Field>
```

`Input` / `SelectTrigger` 自带 `w-full`，其余自写的 div 都要加。

## 列表行的统一形状

设置页的列表项（provider / skill / MCP / instruction）用同一套结构，
新增列表照抄这个形状：

```tsx
<div className="group flex items-center justify-between gap-3 rounded-md px-3 py-2 transition-colors hover:bg-accent/50">
  <div className="flex min-w-0 items-center gap-2">
    <span className={cn('shrink-0 font-medium text-sm', !enabled && 'text-muted-foreground line-through')}>{name}</span>
    <Badge variant="outline" className="shrink-0 text-[11px]">{kind}</Badge>
    <span className="min-w-0 truncate text-muted-foreground text-xs">{detail}</span>
  </div>
  <div className="flex shrink-0 items-center gap-1">
    <Switch checked={enabled} onCheckedChange={...} />
    {/* 操作按钮：平时隐藏，悬停显现 */}
    <Button variant="ghost" size="icon"
      className="h-7 w-7 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
      <Pencil className="h-3.5 w-3.5" />
    </Button>
  </div>
</div>
```

要点：容器 `group` + 按钮 `opacity-0 group-hover:opacity-100`；
可伸缩文本 `min-w-0 truncate`，固定元素 `shrink-0`；禁用态用删除线加灰字。

## 长列表要能筛选和批量操作

超过几十项的列表（如某个 provider 有 134 个模型）必须提供：搜索框过滤、
对**筛选结果**生效的全开/全关、以及「已启用 N/M」计数。
参照 `ProviderEditDialog.tsx` 的模型列表 —— 批量按钮只作用于 `visibleModels`，
这样「搜 gpt-4 → 全部启用」才有意义。

## 空态

列表为空时用虚线框空态，不要只留一片空白：

```tsx
<div className="rounded-md border border-dashed px-3 py-8 text-center">
  <Icon className="mx-auto h-5 w-5 text-muted-foreground" />
  <p className="mt-3 font-medium text-sm">{t('No skills yet')}</p>
  <p className="mt-1 text-muted-foreground text-xs">{t('...引导下一步操作')}</p>
</div>
```

## 代码 diff 高亮走 worker 池

`@pierre/diffs` 的 `CodeView` / `FileDiff` / `File` 默认在主线程同步跑 shiki **JS 正则引擎**：
100 KB 源码 ≈ 2 s 卡死（CDP profile 全在 `findNextMatchSync`）。主窗口根部已挂
`components/chat/DiffWorkerPool.tsx`（`WorkerPoolContextProvider`，worker 经 Vite `?worker` 引入，
`electron.vite.config.ts` 里 `worker.format: 'es'`——iife 打不了 code-splitting）。

- 新的 diff 展示**不要传 `disableWorkerPool`**，直接吃池；主题/语言只改 `codeHighlighter.ts` 的
  `CODE_THEME` / `LANGS`，provider 引用同一份，不另开分叉。
- 聊天 `EditDiff` 也已接池（它展开时是全文 diff，量和 Changes 面板同级）。只剩编辑态 `File edit`（FilesView）
  仍是 `disableWorkerPool`：每次击键重高亮，走 worker 会变成颜色晚半拍跟上，去掉前在真机验一次编辑回显。
- **`fileDiff.cacheKey` 必须掺内容**：用 `lib/diffCacheKey.ts` 的 `diffCacheKey(name, old, new)` 覆盖。库默认只拿
  文件名当 key（`parseDiffFromFile` 和 `FileDiff.render` 都会自动填），worker 池按 key 缓存高亮，同名不同内容
  （Agent 连续改同一文件、聊天里多条同文件 edit）会拿旧结果套新 diff，直接抛
  `DiffHunksRenderer.processDiffResult: deletionLine and additionLine are null`。
- 只有 `index.html` 挂了 provider，设置窗没有；`index.html` CSP 的 `worker-src 'self' blob:` 是它的前提。
- 验证方法：CDP `/json/list` 应出现 `type: worker`；prod 是 `file://`，模块 worker 照常可加载
  （已用 bogus 消息回 `Unknown request type` 验过）。

## 生成图片是产物，不随工具过程折叠

ImageGen 同时返回 JSON 回执和标准 image content 附件：附件进入模型上下文和 JSONL，JSON 回执经 worker 投影为 `generatedImages` 本地路径列表。codemode 嵌套生成时，由 `CodemodeHost` 的 `tool_result` 钩子将图片附件合入父结果 content，路径合入 details，随 JSONL 持久化。不能依赖脚本主动 `text()` 或 `image()` 输出嵌套结果。后续追问的图片保留策略见 [Main services](../main/services.md)。

时间线把路径交给 `local-image` 协议和 `ZoomableImage` 展示，默认可见，不进入普通工具分组或已完成过程折叠。只展示 `status: success` 的产物；后续脚本失败仍保留已生成图片。原始工具回执继续在详情中展示。回归见 `imageGenerationResults.test.ts`、`codemode.test.ts`、`projection.test.ts` 和 `TimelineRow.image.test.tsx`。

## 手机看图的双指缩放只能预览层自己做

手机壳（`packages/phone/index.html`）的 viewport 写死了 `maximum-scale=1`，浏览器原生的页面捏合缩放因此是空操作。它加载的就是桌面 renderer 包，和桌面窗口共用 `ZoomableImage`，所以预览层是手机上看大图唯一的放大入口 —— 它不实现，双指张开就什么都不会发生。

实测过、别再改回去的两点：

- 该 viewport 下双指张开后 `visualViewport.scale` 恒为 1，而两指 `touchmove` 照常送达（`touches.length === 2`，没有 `touchcancel`）。手势没被谁吃掉，是没人接。
- `touch-action: none` 只加在预览层自己身上，`html`/`body` 的 `touch-action: manipulation` 不动。页面滚动和浏览器手势不归这次改动管。

缩放计算在 `lib/imageZoom.ts`（纯函数：`MIN_ZOOM`–`MAX_ZOOM` 钳制、平移边界、以某点为中心缩放），手势在 `hooks/useImageZoom.ts`。`wheel` 和 `touchmove` 必须用 `{ passive: false }` 的原生监听，React 的 `onWheel`/`onTouchMove` 是 passive，拦不住默认滚动。单击关闭必须同步：为双击判定加等待会让关闭手势变慢，而双击放大是可有可无的。

回归：`imageZoom.test.ts`、`useImageZoom.test.tsx`，真触摸事件的 `node scripts/verify-mobile-image-pinch.mjs --after`（`--before --ref=HEAD` 是修复前的对照）。

## 全屏看图的预览层必须挂到 body

`ZoomableImage` 的预览层是 `position: fixed; inset: 0`，却渲染在消息里。旁路对话（侧栏）打开时，侧栏内容层带 title-row 外壳的卡片 `clip-path`（mac / windows / desktop-web，见 `SidePanel.tsx` 的 `TITLE_ROW_SEAM_CLIP`）：`fixed` 的几何仍按视口算，绘制却被这个祖先裁掉，于是在旁路里点开图只看得见侧栏那一条，表现为「图片位置不对」。Linux 外壳没有这一层 clip-path，所以本机跑桌面窗口不会复现 —— 这也是它长时间没被发现的原因。

预览层因此用 `createPortal(..., document.body)`：挂点在 `#root` 之外、`z-index: NESTED_MODAL_BACKDROP`，既不被侧栏的 `clip-path` / `transform` 裁，也绘制在侧栏之上（此前侧栏比消息后绘制，遮罩压不住它，侧栏区还能点）。同理由的现成先例：`QuoteSelectionButton.tsx`。

实测过、别再往这里写错的根因：时间线根节点的 `@container`（`container-type: inline-size`）**不会**抢走 `fixed` 的 containing block，`getBoundingClientRect` 在修复前后都是整窗 `0/0/0/0`。判断「被裁」要用命中测试：clip-path 挂上后 `document.elementFromPoint` 在视口中心和左下角都落到普通 `div`，不落进 `[data-enso="image-lightbox"]`。

回归：`ZoomableImage.test.tsx`（挂点是 `body` 直接子节点、Esc 与点遮罩关闭），隔离实例 `node scripts/verify-sidechat-image-lightbox.mjs --phase=after`（主对话与旁路各量一次，桌面 1440×900 与移动 390×844，并把源码里的 `TITLE_ROW_SEAM_CLIP` 原样挂上去做对照）。

## 时间线初始高度不能取首条消息

`MessageTimeline` 切会话会重挂 Virtuoso 并定位 `LAST`。必须提供 `defaultItemHeight` 初始估算，不能让首条长文本的探测高度外推到全部消息；实际行高仍动态测量，不能改成 `fixedItemHeight`。

首条高度异常时，总高会被放大几十倍，初始定位反复修正。此时 Virtuoso 隐藏正文、但不隐藏 Footer，表现为白屏只剩三个点，滚动条先很短、滚动测量后又变长，不代表历史尚未读回。

即便提供初始估算，持续行高变化仍会让初始定位的完成信号迟迟不到。`TimelineList` 经公开 `components.List` 接口给隐藏态加 100 毫秒显示上限，只放开 visibility，透传 ref 和测量样式，不重挂列表、不改滚动位置或会话正文。上限从本次挂载第一次 hidden 起算，Virtuoso 来回切换 visibility 不得重计，否则切换 coworker 时正文会一直不出现。`initialTopMostItemIndex`、`increaseViewportBy`、`followOutput` 必须是稳定引用：库每次渲染都重发 props，按引用去重的输入不能每次都是新对象。不能用等待整个轮次结束替代显示保障；PWA 的非虚拟化路径不受此门控。

回归：在隔离 dev 环境、窗口保持可见时运行 `node scripts/verify-timeline-height.mjs`，真实测量长首条 / 长末条 / 往返切换 / 短列表以及持续测高时的总高、正文可见和末条贴底。持续测高必须在停止之前显示正文；脚本不改会话或设置。

## 子模型思考与条目开关

条目 enabled（可供派发）和 reasoning（是否思考）是两个开关。禁用条目保留编辑内容，显示“已停用”。
思考 popup 使用三态：Follow 清除 reasoning/thinkingLevel；On 立即显示滑块，缺档位时同时写入支持的默认档；Off 隐藏滑块但保留上次程度。
不能再叠“自定义”“深度跟随”要求第二次点击，也不要拿全局默认值伪装父会话状态。

`ModelPicker` 主聊天保留二态开关；子模型传 `reasoningMode` 和 `onReasoningModeChange(mode, level)`。
自定义子模型编辑允许条目覆盖 provider 行，选择的努力档不能反过来缩小滑块而无法升档；OAuth 仍以 catalog 支持集为界。

Slider tick 与 thumb 必须共用 `index / max(1, levels.length - 1)` 坐标。不要用等宽 flex 格子中心画刻度。
本选择器局部用 `thumbAlignment="center"` 并去除 indicator 起点外边距；单档 min=0/max=1/value=0 且 disabled。
回归验收要真实测量 thumb center、fill right、tick x；SSR/mock Slider 只能验证 props，不能证明布局对齐。
