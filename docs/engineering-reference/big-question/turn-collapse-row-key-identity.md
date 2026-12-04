# 轮次折叠态按行 key 记：翻页即失配、重开即丢失

## 症状

用户在长会话里上滑翻历史：**已经展开的轮次在滚动过程中被自动收起**。
下次重新打开这个会话，上次收起的轮次**先展开、再收起**（明显闪烁）。

## 根因

三处各自独立，凑成同一个「状态没了」的观感：

1. **折叠态按下标记。** `timeline.ts` 的 `prepareTimeline` 用 `turnOverrides.get(item.key)`
   决定这一轮收不收。当前代的 key 是绝对下标（`historyBaseIndex + messageIndex`），稳定；
   但老代（上下文轮换前的历史）的行 key 由 `buildPriorGenerationItems` 拼成
   `prior-<段号>-<页内下标>`，段号是渲染时的累加器。上滑每前置一页，已渲染的老代整段
   重新编号 → 用户的记录失配 → 掉回默认折叠值，看着就是「翻页时被我收起」。
2. **折叠态存在组件 state 里。** 它在 `MessageTimeline` 的 `useState`，而
   `ChatSessionTimeline` 用 `key={conversationId}` 挂它：切走、重开、Bot 模式来回切都会
   重挂归零，上次的展开/收起不留痕迹。
3. **默认值是异步到的。** 折叠默认读 `settings.autoCollapseTurns`，memory 初值
   `false`，真值走 IPC 读盘。冷启动的头几帧按 `false` 渲染 = 全部展开，设置回包后
   再收起——就是那一下闪烁。

## 修法

- 折叠态按**轮次身份**记：user 项新增 `turnId`，取已落盘 user entry 的 `entryId`
  （`withUserEntryIds` 在尾巴和分页两条投影链路上都会带上），没有 entryId 时退回行 key。
- 折叠态提到 `stores/turnCollapse.ts`：localStorage 同步加载、按会话分桶、删会话时
  `forgetConversation` 一并清，单会话记录数封顶防长会话无限增长。
- 折叠开关每次变化镜像一份到 localStorage，`MessageTimeline` 在 settings 水合前
  用这份快照算默认值，首个渲染帧就是正确的收起态。

## 教训

凡是「用户在某一行上做的选择」，键都不能是位置性的渲染下标。要问它跟的是
渲染位置、还是数据本身；跨分页重新编号的行 key 只能当引用，不能当身份。

## 回归防线

- `timeline.history.test.ts`：老代轮次 `turnId` 稳定、前置更早一页后展开态不变。
- `MessageTimeline.turnCollapse.test.tsx`：重挂后首帧即收起、行回收后展开态不变、
  设置未水合时首帧按快照默认值渲染。
- `stores/turnCollapse.test.ts`：按会话分桶、删会话清理、单会话记录封顶。

## 相关代码

- `src/renderer/stores/turnCollapse.ts`
- `src/renderer/stores/sessions/timeline.ts`（`turnId`、`prepareTimeline`、`buildPriorGenerationItems`）
- `src/renderer/components/chat/MessageTimeline.tsx`
- `src/renderer/stores/settings/index.ts`（首帧镜像的写入点）

