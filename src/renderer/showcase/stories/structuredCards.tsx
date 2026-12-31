import { ToolCallCards } from '@/components/chat/ToolCallCard';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { SHOWCASE_IDS } from '../mockElectronApi';
import type { StoryEntry } from '../types';

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;

const CARD_SVG_BASE64 = btoa(
  '<svg xmlns="http://www.w3.org/2000/svg" width="440" height="180" viewBox="0 0 440 180">' +
    '<rect width="440" height="180" rx="12" fill="#0f172a"/>' +
    '<text x="32" y="84" fill="#f8fafc" font-family="ui-monospace, monospace" font-size="16">image_view · ToolCallCard</text>' +
    '<text x="32" y="114" fill="#94a3b8" font-family="ui-sans-serif, sans-serif" font-size="12">440 × 180 · Secretary Framed Preview</text>' +
    '</svg>'
);

function makeCardTool(overrides: Partial<ToolItem> & { key: string; name: string }): ToolItem {
  return {
    kind: 'tool',
    summary: '',
    output: null,
    state: 'ok',
    edits: null,
    writeContent: null,
    todos: null,
    durationMs: 140,
    agentMeta: null,
    ...overrides,
  };
}

export const STRUCTURED_CARD_STORIES: readonly StoryEntry[] = [
  {
    id: 'card-shell',
    title: 'ToolCallCards 通用壳与状态徽标',
    category: 'structured-cards',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/ToolCallCard.tsx',
    toolNames: ['ToolCallCards'],
    description: '结构化工具卡片的通用外壳，顶部切换「秘书边框」可实时对比 framed 与无边框形态。',
    variants: [
      {
        id: 'shell-ok',
        label: '成功态（点击展开详情块）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'shell-ok',
              name: 'project_info',
              args: { projectId: SHOWCASE_IDS.projectMain },
              output: JSON.stringify({
                id: SHOWCASE_IDS.projectMain,
                name: 'enso-code',
                path: '/Users/j3n5en/project/enso-code',
                branch: 'enso/0313ff83',
              }),
            })}
          />
        ),
      },
      {
        id: 'shell-running',
        label: '执行中',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'shell-running',
              name: 'repo_status',
              state: 'running',
              args: { projectId: SHOWCASE_IDS.projectMain },
            })}
          />
        ),
      },
      {
        id: 'shell-error',
        label: '失败态',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'shell-error',
              name: 'session_send',
              state: 'error',
              args: { sessionId: SHOWCASE_IDS.conversationA, message: '请继续跑验收' },
              output: 'Session is archived and cannot receive new messages.',
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-task-settle',
    title: 'task_settle（后台任务收尾表态）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['task_settle'],
    description: '所有会话通用的结构化卡片，逐条列出停止与保留的后台任务及原因。',
    variants: [
      {
        id: 'task-settle-multi',
        label: '多任务 stop / keep 混合（点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'task-settle-multi',
              name: 'task_settle',
              args: {
                tasks: [
                  {
                    taskId: 'bg-vite-showcase',
                    action: 'keep',
                    reason: '保留展示台开发服务供用户随时预览组件',
                  },
                  {
                    taskId: 'bg-vitest-watch',
                    action: 'stop',
                    reason: '测试已全部通过，关闭临时监听进程',
                  },
                ],
              },
              output: JSON.stringify({
                settled: [
                  {
                    taskId: 'bg-vite-showcase',
                    action: 'keep',
                    reason: '保留展示台开发服务供用户随时预览组件',
                  },
                  {
                    taskId: 'bg-vitest-watch',
                    action: 'stop',
                    reason: '测试已全部通过，关闭临时监听进程',
                  },
                ],
              }),
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-session-dispatch',
    title: 'session_create / todo_item_dispatch（派活）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['session_create', 'todo_item_dispatch', 'session_stop'],
    description: '秘书新建或派发会话任务的结构化卡片，支持展示目标项目、提示词与确认状态。',
    variants: [
      {
        id: 'session-create-ok',
        label: '已创建会话（点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'session-create-ok',
              name: 'session_create',
              args: {
                projectId: SHOWCASE_IDS.projectMain,
                title: '重构工具调用卡片设计系统',
                prompt:
                  '先搭建 Storybook 风格组件展示台，再按 docs/tool-cards-redesign.md 逐个重设计。',
              },
              output: JSON.stringify({
                conversationId: SHOWCASE_IDS.conversationA,
                status: 'created',
              }),
            })}
          />
        ),
      },
      {
        id: 'session-create-awaiting',
        label: '等待确认态',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'session-create-awaiting',
              name: 'session_create',
              args: {
                projectId: SHOWCASE_IDS.projectMain,
                title: '重设计 Bash 终端工具卡片',
                prompt: '统一 TerminalOutput 头部与失败徽标样式。',
              },
              output: JSON.stringify({
                status: 'awaiting_confirmation',
                proposalId: SHOWCASE_IDS.proposalPending,
              }),
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-session-send',
    title: 'session_send（单条 & 连续同名聚合）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['session_send', 'session_answer', 'session_list', 'session_read'],
    description: '支持单条发送与连续多次同名调用自动合并为 grouped 嵌套卡片（cardPeers）。',
    variants: [
      {
        id: 'session-send-grouped',
        label: '连续发送 2 条消息（grouped 聚合态，点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'session-send-grouped',
              name: 'session_send',
              args: {
                conversationId: SHOWCASE_IDS.conversationA,
                message: '请先补充 `task_settle` 卡片的暗色主题用例。',
              },
              output: JSON.stringify({ ok: true, delivered: 'queued' }),
              cardPeers: [
                {
                  key: 'session-send-peer-2',
                  args: {
                    conversationId: SHOWCASE_IDS.conversationB,
                    message: 'iOS 切后台黑屏的回归测试麻烦补一下。',
                  },
                  output: JSON.stringify({ ok: true, delivered: 'steered' }),
                  state: 'ok',
                },
              ],
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-todo-schedule',
    title: 'todo_item_* / schedule_add（待办与日程）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['todo_item_add', 'todo_item_update', 'todo_list', 'schedule_add'],
    description: '秘书待办增改（含字段前后 Diff）与定时规则卡片。',
    variants: [
      {
        id: 'todo-update-diff',
        label: 'todo_item_update（字段 Diff，点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'todo-update-diff',
              name: 'todo_item_update',
              args: {
                id: SHOWCASE_IDS.todoFirst,
                status: 'done',
                priority: 'high',
              },
              output: JSON.stringify({
                ok: true,
                before: { status: 'in_progress', priority: 'normal' },
                after: { status: 'done', priority: 'high' },
              }),
            })}
          />
        ),
      },
      {
        id: 'schedule-add',
        label: 'schedule_add（定时巡检）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'schedule-add',
              name: 'schedule_add',
              args: {
                name: '每日 PR 视觉回归巡检',
                cron: '0 10 * * 1-5',
                prompt: '检查打开的 UI PR 截图与深浅色对比度',
              },
              output: JSON.stringify({ ok: true, id: 'sched-01' }),
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-repo-status',
    title: 'repo_status / repo_diff（仓库状态）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['repo_status', 'repo_diff', 'project_list'],
    description: '项目 Git 分支、工作区变更与 Diff 摘要卡片。',
    variants: [
      {
        id: 'repo-status-dirty',
        label: 'repo_status（分支与变更文件，点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'repo-status-dirty',
              name: 'repo_status',
              args: { projectId: SHOWCASE_IDS.projectMain },
              output: JSON.stringify({
                branch: 'enso/0313ff83',
                ahead: 1,
                behind: 0,
                staged: ['docs/tool-cards-redesign.md'],
                modified: ['package.json'],
                untracked: ['vite.showcase.config.ts'],
              }),
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-session-stats',
    title: 'session_stats / session_activity（会话统计）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['session_stats', 'session_activity', 'session_tasks'],
    description: '会话用量、Token 与活跃状态汇总卡片。',
    variants: [
      {
        id: 'session-stats-ok',
        label: 'session_stats（点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'session-stats-ok',
              name: 'session_stats',
              args: { conversationId: SHOWCASE_IDS.conversationA },
              output: JSON.stringify({
                turns: 12,
                inputTokens: 48_200,
                outputTokens: 9_450,
                cacheReadTokens: 31_000,
                costUsd: 0.42,
              }),
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-proposal',
    title: 'skill_propose / profile_propose（提案工具）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['skill_propose', 'tool_propose', 'secretary_profile_propose'],
    description: '秘书提交技能或人设草案的工具调用卡片。',
    variants: [
      {
        id: 'skill-propose-ok',
        label: 'skill_propose（点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'skill-propose-ok',
              name: 'skill_propose',
              args: {
                name: 'tool-card-audit',
                description: '校验新增工具卡片是否已加入展示台',
              },
              output: JSON.stringify({
                status: 'awaiting_confirmation',
                proposalId: SHOWCASE_IDS.proposalApproved,
              }),
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-memory-web',
    title: 'memory_read / web_search（秘书卡片态）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['memory_read', 'memory_search', 'web_search', 'web_fetch'],
    description: '在秘书会话中以结构化卡片呈现的记忆读取与网页检索。',
    variants: [
      {
        id: 'card-web-search',
        label: 'web_search（点击展开）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'card-web-search',
              name: 'web_search',
              args: { query: 'Atelier Triage UI card design system' },
              output:
                '1. Atelier Triage Pattern — Clean action footer & version pill.\n2. Inline diff review ergonomics.',
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'card-mcp-custom',
    title: 'image_view / mcp__* / my_*（开放生态与兜底）',
    category: 'structured-cards',
    status: 'todo',
    sourcePath: 'src/renderer/lib/toolCards/render.ts',
    toolNames: ['image_view', 'mcp__github__create_pull_request', 'my_deploy-preview'],
    description: '看图卡片、MCP 插件工具、自定义工具及通用兜底渲染器。',
    variants: [
      {
        id: 'card-image-view',
        label: 'image_view（结构化看图卡片）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'card-image-view',
              toolCallId: 'tc-card-image-view',
              name: 'image_view',
              args: { path: 'docs/mockups/card-preview.svg' },
              output: 'Image loaded: 440x180 (0.9 KB)',
              image: {
                mimeType: 'image/svg+xml',
                data: CARD_SVG_BASE64,
              },
            })}
          />
        ),
      },
      {
        id: 'card-mcp-tool',
        label: 'mcp__github__create_pull_request（MCP 工具）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'card-mcp-tool',
              name: 'mcp__github__create_pull_request',
              args: {
                title: 'feat(ui): redesign tool call cards',
                base: 'main',
                head: 'feat/tool-cards-v2',
              },
              output: JSON.stringify({
                number: 1185,
                url: 'https://github.com/J3n5en/enso-code/pull/1185',
                state: 'open',
              }),
            })}
          />
        ),
      },
      {
        id: 'card-custom-tool',
        label: 'my_deploy-preview（自定义工具）',
        render: ({ framed }) => (
          <ToolCallCards
            framed={framed}
            item={makeCardTool({
              key: 'card-custom-tool',
              name: 'my_deploy-preview',
              args: { env: 'staging', sha: 'c95632bca' },
              output: 'Preview deployed at https://preview.enso.local/c95632bca',
            })}
          />
        ),
      },
    ],
  },
];
