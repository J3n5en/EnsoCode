import type { ThinkingLevel } from '@shared/types/agent';
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  Code2,
  Download,
  ExternalLink,
  FileCode2,
  GitBranch,
  PanelRightOpen,
  ShieldCheck,
  Sparkles,
  TerminalSquare,
} from 'lucide-react';
import { useState } from 'react';
import { ModelPicker } from '@/components/chat/ModelPicker';
import { TimelineRow } from '@/components/chat/TimelineRow';
import { SecretaryProposalRow } from '@/components/secretary/SecretaryProposalRow';
import {
  EnsoCard,
  EnsoCardBody,
  EnsoCardFooter,
  EnsoCardHeader,
  EnsoDisclosure,
  EnsoIconButton,
  EnsoKbd,
  EnsoStatusPill,
} from '@/components/ui/enso-card';
import { SHOWCASE_IDS, SHOWCASE_PROVIDERS } from '../mockElectronApi';
import type { StoryEntry } from '../types';

function RedesignedBashAnchor() {
  const [open, setOpen] = useState(true);
  return (
    <EnsoCard variant="rail" accent="ok">
      <EnsoCardHeader
        hasRail
        expandable
        expanded={open}
        onToggle={() => setOpen((value) => !value)}
        icon={<TerminalSquare className="h-3 w-3" />}
        eyebrow={
          <>
            <span>bash</span>
            <span className="opacity-40">·</span>
            <span>2.8s</span>
            <span className="opacity-40">·</span>
            <span className="text-success">RTK -87%</span>
          </>
        }
        title={<span className="font-mono text-[12.5px]">pnpm typecheck && pnpm test:changed</span>}
        actions={<EnsoStatusPill tone="ok" dot label="代审放行" />}
      />
      <EnsoDisclosure open={open}>
        <EnsoCardBody flush className="bg-muted/30">
          <pre className="overflow-x-auto px-4 py-2.5 font-mono text-[11.5px] leading-relaxed text-foreground/85">
            {`✓ src/renderer/components/ui/enso-card.test.tsx (1 test) 42ms\n✓ src/renderer/showcase/ShowcaseApp.test.tsx (3 tests) 610ms\nTest Files  2 passed (2) · Tests  4 passed (4)`}
          </pre>
        </EnsoCardBody>
      </EnsoDisclosure>
    </EnsoCard>
  );
}

function RedesignedProposalAnchor() {
  const [approved, setApproved] = useState(false);
  return (
    <EnsoCard variant="rail" accent={approved ? 'ok' : 'pending'}>
      <EnsoCardHeader
        hasRail
        icon={<GitBranch className="h-3 w-3 text-primary" />}
        eyebrow={
          <>
            <span>dispatch</span>
            <span className="opacity-40">/</span>
            <span>worktree</span>
            <span className="opacity-40">·</span>
            <span className="truncate">claude-opus-5-5</span>
          </>
        }
        title="新建会话：重设计 Bash 终端工具卡片"
        subtitle="参考 docs/design-system.md 重构 TerminalOutput 与 Bash 工具行布局，保持深浅色一致。"
        actions={
          approved ? (
            <EnsoStatusPill tone="ok" dot label="已批准" />
          ) : (
            <>
              <EnsoIconButton variant="ghost">拒绝</EnsoIconButton>
              <EnsoIconButton variant="primary" onClick={() => setApproved(true)}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>批准</span>
                <EnsoKbd>⌘↵</EnsoKbd>
              </EnsoIconButton>
            </>
          )
        }
      />
      <EnsoDisclosure open={approved}>
        <EnsoCardFooter status="正在独立 worktree 中创建会话并派发任务…" />
      </EnsoDisclosure>
    </EnsoCard>
  );
}

function CurrentModelPickerDemo() {
  const [providerId, setProviderId] = useState('prov-anthropic');
  const [modelId, setModelId] = useState('claude-opus-5-5');
  const [reasoning, setReasoning] = useState(true);
  const [thinking, setThinking] = useState<ThinkingLevel>('high');
  return (
    <ModelPicker
      providers={SHOWCASE_PROVIDERS as never}
      providerId={providerId}
      modelId={modelId}
      reasoningEnabled={reasoning}
      thinkingLevel={thinking}
      side="bottom"
      onSelect={(p, m) => {
        setProviderId(p);
        setModelId(m);
      }}
      onReasoningChange={setReasoning}
      onThinkingChange={setThinking}
    />
  );
}

const ANCHOR_MODELS = [
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    provider: 'Anthropic',
    ctx: '200k',
    pinned: true,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    provider: 'Anthropic',
    ctx: '200k',
    pinned: true,
  },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'Google', ctx: '1M', pinned: false },
] as const;

function RedesignedModelPickerAnchor() {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string>('claude-opus-5-5');
  const [level, setLevel] = useState<'low' | 'medium' | 'high'>('high');
  const active = ANCHOR_MODELS.find((m) => m.id === selectedId) ?? ANCHOR_MODELS[0];
  const filtered = ANCHOR_MODELS.filter(
    (m) =>
      !search.trim() ||
      m.name.toLowerCase().includes(search.toLowerCase()) ||
      m.provider.toLowerCase().includes(search.toLowerCase())
  );
  const nextLevel = () =>
    setLevel((curr) => (curr === 'low' ? 'medium' : curr === 'medium' ? 'high' : 'low'));

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center rounded-xl border border-border/70 bg-card p-0.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-muted/70"
          >
            <Sparkles className="h-3.5 w-3.5 text-primary" />
            <span>{active.name}</span>
            <ChevronDown
              className={`h-3 w-3 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`}
            />
          </button>
          <span className="h-4 w-px bg-border/60" />
          <button
            type="button"
            onClick={nextLevel}
            title="点击切换思考力度"
            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <Brain className="h-3.5 w-3.5 text-primary" />
            <span>{level}</span>
          </button>
        </div>
        <span className="font-mono text-[11px] text-muted-foreground/80">{active.ctx} ctx</span>
      </div>

      <EnsoDisclosure open={open}>
        <div className="w-full max-w-[340px] overflow-hidden rounded-xl border border-border/70 bg-popover text-popover-foreground shadow-md">
          <div className="border-b border-border/50 p-2">
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索模型或服务商…"
              className="w-full rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-border"
            />
          </div>
          <div className="p-1.5 space-y-0.5">
            {filtered.map((model) => {
              const isSelected = model.id === active.id;
              return (
                <button
                  key={model.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(model.id);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                    isSelected
                      ? 'bg-accent text-accent-foreground font-medium'
                      : 'text-foreground/85 hover:bg-muted/60'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate">{model.name}</div>
                    <div className="font-mono text-[10.5px] text-muted-foreground">
                      {model.provider} · {model.ctx}
                    </div>
                  </div>
                  {isSelected && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-primary" />}
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-between border-t border-border/50 bg-muted/30 px-2.5 py-1.5 text-[11px]">
            <span className="text-muted-foreground">思考力度</span>
            <div className="flex items-center gap-0.5 rounded-md bg-background/80 p-0.5">
              {(['low', 'medium', 'high'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => setLevel(item)}
                  className={`rounded px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                    level === item
                      ? 'bg-foreground text-background font-medium'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        </div>
      </EnsoDisclosure>
    </div>
  );
}

export const DESIGN_SYSTEM_STORIES: readonly StoryEntry[] = [
  {
    id: 'ds-tokens-primitives',
    title: 'Design Tokens & 三档卡片形态（Atelier Triage）',
    category: 'design-system',
    status: 'in_progress',
    sourcePath: 'docs/design-system.md',
    description:
      '展示统一表面层级、语义状态徽标与三档卡片形态（低噪单行 / 结构化卡 / 决策审批卡），深浅色全量复用主题变量。',
    variants: [
      {
        id: 'ds-status-grammar',
        label: '1. 统一状态语法（EnsoStatusPill）',
        render: () => (
          <div className="flex flex-wrap items-center gap-2">
            <EnsoStatusPill tone="neutral" label="v10" />
            <EnsoStatusPill tone="running" dot label="执行中 · 4.2s" />
            <EnsoStatusPill tone="pending" dot label="等待确认" />
            <EnsoStatusPill tone="ok" dot label="已批准" />
            <EnsoStatusPill tone="warning" dot label="DCG 警告" />
            <EnsoStatusPill tone="error" dot label="exit 128" />
          </div>
        ),
      },
      {
        id: 'ds-morphology-action',
        label: '2. 2B 精修版 — 决策审批卡（Pending / 待审阅）',
        description:
          '2px 极细语义色条 + 极简 mono eyebrow + 右侧幽灵次动作与高对比主按钮（含 ⌘↵ 快捷键）。',
        render: () => (
          <EnsoCard variant="rail" accent="pending">
            <EnsoCardHeader
              hasRail
              icon={<Code2 className="h-3 w-3 text-primary" />}
              eyebrow={
                <>
                  <span>artifact</span>
                  <span className="opacity-40">·</span>
                  <span>v10</span>
                  <span className="opacity-40">·</span>
                  <span className="text-warning">等待评审</span>
                </>
              }
              title="EnsoCode UI Redesign — Atelier Triage"
              subtitle="Codex/Claude inline diff commenting, Zed Steer/Queue toggle…"
              actions={
                <>
                  <EnsoIconButton variant="ghost" aria-label="外部打开" className="w-7 px-0">
                    <ExternalLink className="h-3.5 w-3.5" />
                  </EnsoIconButton>
                  <EnsoIconButton variant="ghost" aria-label="下载" className="w-7 px-0">
                    <Download className="h-3.5 w-3.5" />
                  </EnsoIconButton>
                  <EnsoIconButton variant="outline">
                    <PanelRightOpen className="h-3 w-3" />
                    <span>打开</span>
                  </EnsoIconButton>
                  <EnsoIconButton variant="primary">
                    <span>批准</span>
                    <EnsoKbd>⌘↵</EnsoKbd>
                  </EnsoIconButton>
                </>
              }
            />
          </EnsoCard>
        ),
      },
      {
        id: 'ds-morphology-states',
        label: '3. 2B 精修版 — 多状态色条一览（Running / Error）',
        description: '不同状态只通过左侧 2px 极细色条 + eyebrow 语义词表达，整卡保持克制冷静。',
        render: () => (
          <div className="space-y-2">
            <EnsoCard variant="rail" accent="running">
              <EnsoCardHeader
                hasRail
                icon={<TerminalSquare className="h-3 w-3 text-info" />}
                eyebrow={
                  <>
                    <span>bash</span>
                    <span className="opacity-40">·</span>
                    <span className="text-info">运行中 14s</span>
                  </>
                }
                title={<span className="font-mono text-[12.5px]">pnpm build:mac:dir</span>}
                actions={<EnsoIconButton variant="ghost">转后台</EnsoIconButton>}
              />
            </EnsoCard>
            <EnsoCard variant="rail" accent="error">
              <EnsoCardHeader
                hasRail
                icon={<TerminalSquare className="h-3 w-3 text-destructive" />}
                eyebrow={
                  <>
                    <span>bash</span>
                    <span className="opacity-40">·</span>
                    <span className="text-destructive">exit 128</span>
                    <span className="opacity-40">·</span>
                    <span className="text-warning">DCG 警告</span>
                  </>
                }
                title={<span className="font-mono text-[12.5px]">git reset --hard HEAD~1</span>}
                subtitle="fatal: ambiguous argument 'HEAD~1': unknown revision"
              />
            </EnsoCard>
          </div>
        ),
      },
      {
        id: 'ds-morphology-inline',
        label: '4. 低噪单行形态（Inline Row — 只读检索工具）',
        render: () => (
          <div className="space-y-1">
            <div className="flex min-h-7 items-center gap-2 rounded-lg px-2 text-[13px] transition-colors hover:bg-muted/40">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-medium text-foreground/85">read</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
                src/renderer/components/ui/enso-card.tsx (1–120)
              </span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70 tabular-nums">
                38ms
              </span>
            </div>
            <div className="flex min-h-7 items-center gap-2 rounded-lg px-2 text-[13px] transition-colors hover:bg-muted/40">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-medium text-foreground/85">grep</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
                "EnsoCard" in src/renderer
              </span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70 tabular-nums">
                14ms
              </span>
            </div>
          </div>
        ),
      },
    ],
  },
  {
    id: 'ds-anchor-bash',
    title: '锚点 1：Bash 工具卡（旧版 vs 新版）',
    category: 'design-system',
    status: 'in_progress',
    sourcePath: 'src/renderer/components/ui/enso-card.tsx',
    description: '对比现有 TimelineRow bash 行与基于 EnsoCard 的新版结构化终端卡。',
    variants: [
      {
        id: 'anchor-bash-before',
        label: 'Before（当前线上样式）',
        render: () => (
          <TimelineRow
            item={{
              kind: 'tool',
              key: 'ds-bash-before',
              name: 'bash',
              summary: 'pnpm typecheck && pnpm test:changed',
              output:
                '✓ src/renderer/components/ui/enso-card.test.tsx (1 test) 42ms\nTest Files  1 passed (1)',
              state: 'ok',
              edits: null,
              writeContent: null,
              todos: null,
              durationMs: 2840,
              agentMeta: null,
              rtk: {
                status: 'compressed',
                originalCommand: 'pnpm typecheck && pnpm test:changed',
                inputTokens: 4820,
                outputTokens: 610,
              },
            }}
          />
        ),
      },
      {
        id: 'anchor-bash-after',
        label: 'After（Atelier Triage 新版打样，可折叠）',
        render: () => <RedesignedBashAnchor />,
      },
    ],
  },
  {
    id: 'ds-anchor-proposal',
    title: '锚点 2：审批 / 提案卡（旧版 vs 新版）',
    category: 'design-system',
    status: 'in_progress',
    sourcePath: 'src/renderer/components/secretary/SecretaryProposalRow.tsx',
    description: '对比现有 SecretaryProposalRow 与新版三段式决策审批卡（可点击批准体验状态流转）。',
    variants: [
      {
        id: 'anchor-proposal-before',
        label: 'Before（当前线上 SecretaryProposalRow）',
        render: () => <SecretaryProposalRow proposalId={SHOWCASE_IDS.proposalPending} />,
      },
      {
        id: 'anchor-proposal-after',
        label: 'After（Atelier Triage 新版打样）',
        render: () => <RedesignedProposalAnchor />,
      },
    ],
  },
  {
    id: 'ds-anchor-model-picker',
    title: '锚点 3：ModelPicker 触发器（旧版 vs 新版）',
    category: 'design-system',
    status: 'in_progress',
    sourcePath: 'src/renderer/components/chat/ModelPicker.tsx',
    description: '对比现有 ModelPicker 触发器与新版双段式胶囊（模型 + 思考力度一键切换）。',
    variants: [
      {
        id: 'anchor-model-before',
        label: 'Before（当前线上 ModelPicker）',
        render: () => <CurrentModelPickerDemo />,
      },
      {
        id: 'anchor-model-after',
        label: 'After（Atelier Triage 新版触发器打样，点右侧力度可切换）',
        render: () => <RedesignedModelPickerAnchor />,
      },
    ],
  },
];
