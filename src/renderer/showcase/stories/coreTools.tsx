import { useState } from 'react';
import { MemoryReceiptBar } from '@/components/chat/MemoryReceiptRow';
import { TimelineRow } from '@/components/chat/TimelineRow';
import type { TimelineItem } from '@/stores/sessions/timeline';
import type { StoryEntry } from '../types';

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>;

// 使用客户端预览支持的 PNG 格式。
const PREVIEW_IMAGE = new URL('../../../../docs/readme/appearance.zh-CN.png', import.meta.url).href;

function makeTool(overrides: Partial<ToolItem> & { key: string; name: string }): ToolItem {
  return {
    kind: 'tool',
    summary: '',
    output: null,
    state: 'ok',
    edits: null,
    writeContent: null,
    todos: null,
    durationMs: 320,
    agentMeta: null,
    ...overrides,
  };
}

function InteractiveToolGroup({ item }: { item: Extract<TimelineItem, { kind: 'tool-group' }> }) {
  const [expanded, setExpanded] = useState(item.expanded);
  return (
    <div className="space-y-1">
      <TimelineRow
        item={{ ...item, expanded }}
        onToggleGroup={() => setExpanded((value) => !value)}
      />
      {expanded && item.children.map((child) => <TimelineRow key={child.key} item={child} />)}
    </div>
  );
}

export const CORE_TOOL_STORIES: readonly StoryEntry[] = [
  {
    id: 'core-read',
    title: 'read（文件读取）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TimelineRow.tsx',
    toolNames: ['read'],
    description: '读取代码或文本文件的工具行，展开后调用 ReadFileView 展示高亮内容。',
    variants: [
      {
        id: 'read-ok',
        label: '读取成功（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'read-ok',
              name: 'read',
              summary: 'src/renderer/components/chat/ToolCallCard.tsx (1-40)',
              output:
                'import { ChevronRight } from \'lucide-react\';\nexport function ToolCallCards({ item }: Props) {\n  return <div data-enso="tool-card" />;\n}',
              durationMs: 42,
            })}
          />
        ),
      },
      {
        id: 'read-running',
        label: '读取中',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'read-running',
              name: 'read',
              summary: 'src/renderer/stores/sessions/timeline.ts',
              state: 'running',
              durationMs: null,
              startedAt: Date.now() - 2500,
            })}
          />
        ),
      },
      {
        id: 'read-error',
        label: '读取失败',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'read-error',
              name: 'read',
              summary: 'src/renderer/nonexistent.tsx',
              state: 'error',
              output: 'ENOENT: no such file or directory, open src/renderer/nonexistent.tsx',
              durationMs: 12,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-edit',
    title: 'edit / apply_patch（代码 Diff）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/EditDiff.tsx',
    toolNames: ['edit', 'apply_patch'],
    description: '单文件替换与多文件补丁的 Diff 展示行。',
    variants: [
      {
        id: 'edit-diff',
        label: 'edit 单文件 Diff（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'edit-diff',
              name: 'edit',
              summary: 'src/renderer/components/chat/ToolCallCard.tsx',
              edits: [
                {
                  oldText: "const radius = 'rounded-lg';\nconst border = 'border-border/70';",
                  newText:
                    "const radius = 'rounded-xl';\nconst border = 'border-border';\nconst shadow = 'shadow-xs';",
                },
              ],
              durationMs: 185,
            })}
          />
        ),
      },
      {
        id: 'apply-patch-multi',
        label: 'apply_patch 多文件变更（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'apply-patch-multi',
              name: 'apply_patch',
              summary: '2 files (+18 -4)',
              fileChanges: [
                {
                  path: 'src/renderer/components/chat/ToolCallCard.tsx',
                  type: 'update',
                  oldText: 'const oldCard = true;\n',
                  newText: 'const newCard = true;\nconst redesigned = true;\n',
                },
                {
                  path: 'docs/tool-cards-redesign.md',
                  type: 'add',
                  oldText: '',
                  newText: '# Tool Cards Redesign\nTrack progress here.\n',
                },
              ],
              durationMs: 410,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-write',
    title: 'write（写入新文件）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/ReadFileView.tsx',
    toolNames: ['write'],
    description: '新建或覆写文件，展开后展示完整写入内容。',
    variants: [
      {
        id: 'write-ok',
        label: '写入完成（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'write-ok',
              name: 'write',
              summary: 'src/renderer/showcase/types.ts',
              writeContent:
                "export type RedesignStatus = 'todo' | 'in_progress' | 'done';\nexport interface StoryEntry {\n  id: string;\n  title: string;\n}",
              durationMs: 95,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-bash',
    title: 'bash / powershell（终端命令）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TerminalOutput.tsx',
    toolNames: ['bash', 'powershell'],
    description: '终端命令执行行，包含运行态、RTK 压缩统计、代审判定、失败分类与 DCG 警告徽标。',
    variants: [
      {
        id: 'bash-ok-rtk',
        label: '成功 + RTK 统计 + 代审放行（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'bash-ok-rtk',
              name: 'bash',
              summary: 'pnpm typecheck && pnpm test:changed',
              output:
                '✓ src/renderer/components/chat/ToolCallCard.test.tsx (14 tests) 312ms\nTest Files  1 passed (1)\n     Tests  14 passed (14)',
              durationMs: 2840,
              rtk: {
                status: 'compressed',
                originalCommand: 'pnpm typecheck && pnpm test:changed',
                rewrittenCommand: 'rtk pnpm typecheck && rtk pnpm test:changed',
                inputTokens: 4820,
                outputTokens: 610,
              },
              approvalReview: {
                verdict: 'allow',
                model: 'claude-opus-5-5',
                allow: 0.96,
                ask: 0.03,
                block: 0.01,
                reason: 'read_only',
              },
            })}
          />
        ),
      },
      {
        id: 'bash-running',
        label: '运行中 + 移交后台标签',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'bash-running',
              name: 'bash',
              summary: 'pnpm build:mac:dir',
              state: 'running',
              output: 'vite v7.0.0 building for production...\n✓ 1420 modules transformed.',
              durationMs: null,
              startedAt: Date.now() - 14_000,
              callId: 'call-showcase-bash',
            })}
          />
        ),
      },
      {
        id: 'bash-error-dcg',
        label: '执行失败 + 失败分类 + DCG 警告',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'bash-error-dcg',
              name: 'bash',
              summary: 'git reset --hard HEAD~1',
              state: 'error',
              output: 'fatal: ambiguous argument "HEAD~1": unknown revision',
              durationMs: 78,
              shellFailure: {
                kind: 'exit_nonzero',
                exitCode: 128,
                retryable: false,
              },
              dcgWarning: {
                ruleId: 'git.destructive-reset',
                reason: 'Destructive git reset command detected',
              },
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-sandbox',
    title: 'exec / codemode（隔离沙箱）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TimelineRow.tsx',
    toolNames: ['exec', 'codemode'],
    description: '沙箱脚本执行行，汇总嵌套工具调用次数与输出。',
    variants: [
      {
        id: 'sandbox-ok',
        label: '沙箱执行完成（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'sandbox-ok',
              name: 'exec',
              summary: 'batch-audit-cards.js',
              source:
                'const files = await find("src/renderer/**/*Card*.tsx");\nreturn files.length;',
              output: '18 card components audited.',
              sandbox: {
                calls: [
                  { name: 'find', count: 1 },
                  { name: 'read', count: 6 },
                ],
              } as unknown as ToolItem['sandbox'],
              durationMs: 650,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-image-view',
    title: 'image_view（看图预览）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/ToolImagePreview.tsx',
    toolNames: ['image_view'],
    description: '展开工作过程后可查看图片、放大预览或收起为文件名和尺寸。',
    variants: [
      {
        id: 'image-view-open',
        label: '默认展开态（点标题可切换收起占位）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'image-view-open',
              toolCallId: 'tc-image-view-open',
              name: 'image_view',
              summary: 'docs/readme/appearance.zh-CN.png',
              output: JSON.stringify({ path: 'docs/readme/appearance.zh-CN.png' }),
              image: {
                mimeType: 'image/png',
                imageUrl: PREVIEW_IMAGE,
              },
              durationMs: 64,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-search-web',
    title: 'grep / find / web_search（检索类工具）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TimelineRow.tsx',
    toolNames: ['grep', 'find', 'ls', 'web_search', 'web_fetch'],
    description: '代码检索与网页搜索工具行。',
    variants: [
      {
        id: 'grep-ok',
        label: 'grep 代码搜索',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'grep-ok',
              name: 'grep',
              summary: '"usesToolCard" in src/renderer',
              output: [
                'src/renderer/lib/toolCards/render.ts:44: export function usesToolCard(name: string, secretarySession = false)',
                'src/renderer/lib/toolCards/render.ts:78: if (!usesToolCard(name, secretarySession)) return null;',
                'src/renderer/components/chat/TimelineRow.tsx:1838: const card = usesToolCard(item.name, secretaryChat);',
              ].join('\n'),
              durationMs: 31,
            })}
          />
        ),
      },
      {
        id: 'find-ok',
        label: 'find 文件查找',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'find-ok',
              name: 'find',
              summary: 'src/renderer/components/ui',
              output: [
                'src/renderer/components/ui/',
                'src/renderer/components/ui/enso-card.tsx',
                'src/renderer/components/ui/button.tsx',
                'src/renderer/components/ui/badge.tsx',
              ].join('\n'),
              durationMs: 18,
            })}
          />
        ),
      },
      {
        id: 'web-search-ok',
        label: 'web_search 网页搜索',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'web-search-ok',
              name: 'web_search',
              summary: 'Tailwind v4 semantic surface tokens dark mode',
              output: [
                '1. Tailwind CSS v4 Theme Variables — https://tailwindcss.com/docs/theme',
                'Define custom semantic tokens with @theme and map light/dark surfaces cleanly.',
                '2. Base UI Styling Guide — https://base-ui.com/react/overview/styling',
                'Headless component primitives with data-attribute state styling.',
              ].join('\n'),
              durationMs: 1120,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-browser',
    title: 'browser_*（浏览器自动化）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TimelineRow.tsx',
    toolNames: ['browser_navigate', 'browser_click', 'browser_screenshot'],
    description: '浏览器导航、点击与截图工具行。',
    variants: [
      {
        id: 'browser-nav',
        label: 'browser_navigate',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'browser-nav',
              name: 'browser_navigate',
              summary: 'http://127.0.0.1:5179/#story=core-bash',
              output:
                'Navigated to http://127.0.0.1:5179/#story=core-bash (title: EnsoCode Tool Cards Showcase)',
              durationMs: 420,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-todo',
    title: 'todo（任务清单）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TodoBar.tsx',
    toolNames: ['todo'],
    description: '会话内步骤清单与进度条；清空时折叠为单行。',
    variants: [
      {
        id: 'todo-active',
        label: '进行中的清单',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'todo-active',
              name: 'todo',
              todos: [
                { content: '盘点所有 38 类工具调用卡片', status: 'completed' },
                { content: '搭建独立 Storybook 风格组件展示台', status: 'in_progress' },
                { content: '逐个重设计并验证深浅色主题', status: 'pending' },
              ],
              durationMs: 18,
            })}
          />
        ),
      },
      {
        id: 'todo-cleared',
        label: '清空清单（单行态）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'todo-cleared',
              name: 'todo',
              todos: [],
              durationMs: 9,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-plan-goal',
    title: 'plan_graph / goal_*（计划与目标信号）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TimelineRow.tsx',
    toolNames: ['plan_graph', 'goal_complete', 'goal_blocked', 'goal_wait'],
    description: '强语义的计划提交卡与目标完成/受阻/等待横幅。',
    variants: [
      {
        id: 'goal-complete',
        label: 'goal_complete（目标达成）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'goal-complete',
              name: 'goal_complete',
              summary: '已完成全部 38 类工具卡片盘点，typecheck / lint / vitest 全绿。',
              durationMs: 15,
            })}
          />
        ),
      },
      {
        id: 'goal-blocked',
        label: 'goal_blocked（目标受阻）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'goal-blocked',
              name: 'goal_blocked',
              summary: '等待确认卡片圆角与状态徽标的新版设计规范。',
              durationMs: 15,
            })}
          />
        ),
      },
      {
        id: 'goal-wait',
        label: 'goal_wait（等待外部条件）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'goal-wait',
              name: 'goal_wait',
              summary: '等待 CI 打包完成并验证产物签名。',
              durationMs: 15,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-ask-user',
    title: 'ask_user（向用户提问）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/AskUserResult.tsx',
    toolNames: ['ask_user'],
    description: '提问记录与选项高亮结果，支持等待中、已选预设项与自定义回答。',
    variants: [
      {
        id: 'ask-answered',
        label: '已选择预设选项（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'ask-answered',
              name: 'ask_user',
              summary: '组件展示台优先采用哪种方案？',
              ask: {
                question: '组件展示台优先采用哪种方案？',
                options: ['独立轻量 Vite Showcase（零重依赖）', '安装完整 Storybook 8'],
                answer: '独立轻量 Vite Showcase（零重依赖）',
                autoSelected: false,
              },
              durationMs: 4200,
            })}
          />
        ),
      },
      {
        id: 'ask-waiting',
        label: '等待用户回答',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'ask-waiting',
              name: 'ask_user',
              state: 'running',
              summary: '是否先重设计 Bash 与 Diff 卡片？',
              ask: {
                question: '是否先重设计 Bash 与 Diff 卡片？',
                options: ['先做 Bash 与 Diff', '先做结构化 ToolCallCard 底座'],
                answer: null,
                autoSelected: false,
              },
              durationMs: null,
              startedAt: Date.now() - 8000,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-subagent',
    title: 'subagent（子代理编排）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/SubagentResult.tsx',
    toolNames: ['subagent'],
    description: '子代理 spawn / report / wait / list 行及运行元数据。',
    variants: [
      {
        id: 'subagent-report',
        label: 'subagent 报告完成（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'subagent-report',
              name: 'subagent',
              subagentOp: 'report',
              summary: 'UI Card Auditor',
              output:
                '已完成盘点：共发现 **38** 类工具调用卡片，其中结构化卡片底座 `ToolCallCard.tsx` 覆盖 35+ 个工具渲染器。',
              agentMeta: {
                modelId: 'claude-opus-5-5',
                outputTokens: 1420,
                steps: 6,
              },
              durationMs: 18_400,
            })}
          />
        ),
      },
    ],
  },
  {
    id: 'core-memory',
    title: 'memory_* / TurnMemoryReceiptRow（记忆工具）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/MemorySearchResults.tsx',
    toolNames: ['memory_search', 'memory_read', 'memory_write', 'memory_capture'],
    description: '长期记忆检索、读取、写入与轮末记忆变更回执条。',
    variants: [
      {
        id: 'memory-write',
        label: 'memory_write（点击展开）',
        render: () => (
          <TimelineRow
            item={makeTool({
              key: 'memory-write',
              name: 'memory_write',
              summary: 'preferences/ui-detail-conventions.md',
              memoryContent:
                '## 视觉约定\n- 深浅色主题均使用语义变量，不硬编码颜色。\n- 工具卡片统一使用 2B `EnsoCard` 轨道原语与折叠动画。',
              output: JSON.stringify({
                status: 'updated',
                id: 'mem-ui-detail-conventions',
                path: 'preferences/ui-detail-conventions.md',
                title: 'UI 细节约定',
                spaceId: 'project',
              }),
              durationMs: 55,
            })}
          />
        ),
      },
      {
        id: 'memory-receipt',
        label: 'TurnMemoryReceiptRow（轮末记忆回执）',
        render: () => (
          <MemoryReceiptBar
            items={[
              {
                diffId: 'diff-showcase-01',
                opIndex: 0,
                op: 'update',
                spaceId: 'project',
                relPath: 'preferences/ui-detail-conventions.md',
                title: 'UI 细节约定',
                trigger: 'manual',
                createdAt: '2026-12-31T14:00:00Z',
                reverted: false,
                beforeMarkdown:
                  '---\ntitle: UI 细节约定\nabstract: 主题与卡片视觉规范\n---\n\n- 使用语义 token\n',
                afterMarkdown:
                  '---\ntitle: UI 细节约定\nabstract: 主题与 2B 卡片视觉规范\n---\n\n- 使用语义 token\n- 工具卡片统一使用 EnsoCard 轨道原语\n',
              },
            ]}
            defaultOpen
            onUndoItem={() => {}}
            onUndoAll={() => {}}
            onOpenMemory={() => {}}
          />
        ),
      },
    ],
  },
  {
    id: 'core-tool-group',
    title: 'ToolGroupRow（过程折叠组）',
    category: 'core-tools',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/TimelineRow.tsx',
    toolNames: ['tool-group'],
    description: '多步只读/过程工具调用的折叠容器，支持点击展开查看内部子行。',
    variants: [
      {
        id: 'tool-group-activity',
        label: '回答完成后的过程折叠组（可点击展开）',
        render: () => (
          <InteractiveToolGroup
            item={{
              kind: 'tool-group',
              key: 'tg-activity',
              expanded: false,
              count: 2,
              stats: { reads: 1, searches: 1, commands: 0, others: 0 },
              exploring: false,
              activity: { thinking: 0, workedMs: 4200 },
              summary: '盘点工具卡片与渲染器清单',
              children: [
                makeTool({
                  key: 'tg-c1',
                  name: 'find',
                  summary: 'src/renderer/**/*Card*.tsx',
                  output: 'ToolCallCard.tsx\nTaskWrapUpCard.tsx',
                  durationMs: 28,
                }),
                makeTool({
                  key: 'tg-c2',
                  name: 'read',
                  summary: 'src/renderer/lib/toolCards/render.ts',
                  output: 'export function usesToolCard() ...',
                  durationMs: 36,
                }),
              ],
            }}
          />
        ),
      },
      {
        id: 'tool-group-running',
        label: '工作中，已完成的步骤包含一次失败',
        render: () => (
          <InteractiveToolGroup
            item={{
              kind: 'tool-group',
              key: 'tg-running',
              expanded: false,
              count: 2,
              stats: { reads: 1, searches: 1, commands: 0, others: 0 },
              exploring: false,
              live: true,
              activity: { thinking: 0, workedMs: 0, failed: 1 },
              children: [
                makeTool({
                  key: 'missing',
                  name: 'read',
                  state: 'error',
                  summary: 'notes.md',
                  output: 'File not found',
                }),
                makeTool({
                  key: 'locate',
                  name: 'find',
                  state: 'running',
                  summary: '**/notes.md',
                  durationMs: null,
                }),
              ],
            }}
          />
        ),
      },
    ],
  },
];
