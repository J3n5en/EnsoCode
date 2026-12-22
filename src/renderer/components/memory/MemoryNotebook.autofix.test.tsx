import type { MemoryV2Doc, MemoryV2SpaceSummary, MemoryV2Stats } from '@shared/memory/v2';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockAddToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({ addToast: mockAddToast }));
vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/settings/kit', () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('./MemoryLineageChips', () => ({ MemoryLineageChips: () => null }));
vi.mock('@/components/chat/Markdown', () => ({ Markdown: () => null }));

const { MemoryNotebook } = await import('./MemoryNotebook');

const docSummary: MemoryV2SpaceSummary['docs'][number] = {
  id: 'proj:lint/decisions/lint-note.md',
  relPath: 'decisions/lint-note.md',
  category: 'decisions',
  title: '待修复笔记',
  abstract: '含断链',
  keywords: [],
  links: ['decisions/missing.md'],
  source: 'observed',
  updatedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: null,
  usageCount: 0,
};

const fullDoc: MemoryV2Doc = {
  id: 'proj:lint/decisions/lint-note.md',
  spaceId: 'proj:lint',
  relPath: 'decisions/lint-note.md',
  category: 'decisions',
  title: '待修复笔记',
  abstract: '含断链',
  keywords: [],
  links: ['decisions/missing.md'],
  source: 'observed',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: null,
  body: '旧笔记引用了 [[decisions/missing.md]]。',
  usageCount: 0,
};

function makeSpaces(): MemoryV2SpaceSummary[] {
  return [
    {
      spaceId: 'proj:lint',
      label: 'Project Lint',
      kind: 'project',
      docCount: 1,
      docs: [docSummary],
    },
  ];
}

function makeStats(): MemoryV2Stats {
  return {
    totalDocs: 1,
    totalSpaces: 1,
    diskBytes: 0,
    tombstoneCount: 0,
    diffCount: 0,
    lastDreamAt: null,
    pendingSessions: 0,
    hasV1Db: false,
    v1Migrated: false,
  };
}

let root: Root;
let container: HTMLElement;
let v2: Record<string, ReturnType<typeof vi.fn>>;

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text)) as
    | HTMLButtonElement
    | undefined;
}

function toasts() {
  return mockAddToast.mock.calls.map(
    ([arg]) => arg as { type?: string; title?: string; description?: string }
  );
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  v2 = {
    spaces: vi.fn(async () => makeSpaces()),
    stats: vi.fn(async () => makeStats()),
    diffs: vi.fn(async () => []),
    read: vi.fn(async () => fullDoc),
    search: vi.fn(async () => []),
    dreamNow: vi.fn(),
    repairBrokenLinks: vi.fn(async () => ({
      ok: true,
      repairedDocs: 0,
      removedLinks: 0,
      diffIds: [],
    })),
  };
  (dom.window as unknown as Record<string, unknown>).electronAPI = {
    memory: { v2, onChanged: vi.fn(() => () => {}) },
  };
  mockAddToast.mockClear();
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function mountNotebook() {
  await act(async () => {
    root.render(<MemoryNotebook />);
  });
  await act(async () => {
    await flush();
  });
}

async function openTelemetryView() {
  const tab = [...container.querySelectorAll('button')].find(
    (el) => el.getAttribute('role') === 'tab' && el.textContent?.includes('链路与统计')
  ) as HTMLButtonElement | undefined;
  expect(tab).toBeTruthy();
  await act(async () => {
    tab?.click();
  });
}

describe('静态健康体检「AI 自动修复」按钮的失败可见性与反馈', () => {
  it('复现 1：dreamNow reject 时出现错误 toast、刷新面板、按钮复位可重试', async () => {
    v2.dreamNow.mockRejectedValueOnce(
      new Error('Error invoking remote method memory:v2:dreamNow: agent worker exited')
    );
    await mountNotebook();
    await openTelemetryView();
    const fixBtn = buttonByText('AI 自动修复');
    expect(fixBtn).toBeTruthy();

    await act(async () => {
      fixBtn?.click();
      await flush();
    });

    const input = '点击「AI 自动修复」按钮，dreamNow 以 agent worker exited 拒绝';
    const expected =
      '出现 error toast（title 含「AI 自动修复未完成」），spaces() 被再次调用刷新面板，按钮恢复「AI 自动修复」';
    const actual = `toasts=${JSON.stringify(toasts())} spacesCalls=${v2.spaces.mock.calls.length} fixButtonPresent=${Boolean(buttonByText('AI 自动修复'))}`;
    console.log('[ui-repro-1] 输入:', input);
    console.log('[ui-repro-1] 实际:', actual);
    console.log('[ui-repro-1] 期望:', expected);

    expect(
      toasts().some((t) => t.type === 'error' && (t.title ?? '').includes('AI 自动修复'))
    ).toBe(true);
    expect(v2.spaces.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(buttonByText('AI 自动修复')).toBeTruthy();
  });

  it('复现 3：stage2Applied=0 时 toast 如实说明未修改记忆，且不宣称无需修复（面板仍显示待修复项）', async () => {
    v2.dreamNow.mockResolvedValueOnce({
      ok: true,
      mode: 'deep',
      stepsExecuted: 1,
      codeChecks: 0,
      sessionsScanned: 0,
      stage1Extracted: 0,
      stage1Noop: 0,
      stage2Applied: 0,
      diffId: null,
      summary: 'proj:lint: 无需改动',
    });
    await mountNotebook();
    await openTelemetryView();
    const fixBtn = buttonByText('AI 自动修复');
    expect(fixBtn).toBeTruthy();

    await act(async () => {
      fixBtn?.click();
      await flush();
    });

    const input =
      '点击「AI 自动修复」，dreamNow 返回 ok=true 且 stage2Applied=0（面板仍显示 1 项待修复）';
    const expected =
      'toast title 含「本次未修改任何记忆」，description 提示待修复项仍在面板中；不再出现「无需改动」或「没有新增可修复项」';
    const actual = `toasts=${JSON.stringify(toasts())}`;
    console.log('[ui-repro-3] 输入:', input);
    console.log('[ui-repro-3] 实际:', actual);
    console.log('[ui-repro-3] 期望:', expected);

    const success = toasts().find(
      (t) => t.type === 'success' && (t.title ?? '').includes('AI 自动修复')
    );
    expect(success?.title).toContain('本次未修改任何记忆');
    expect(success?.description ?? '').toContain('待修复项');
    expect(success?.title ?? '').not.toContain('无需改动');
    expect(success?.title ?? '').not.toContain('没有新增可修复项');
  });

  it('并发整理中返回 busy 结果时显示错误 toast 并带上原因', async () => {
    v2.dreamNow.mockResolvedValueOnce({
      ok: false,
      error: '记忆整理正在进行中，请稍后再试。',
      sessionsScanned: 0,
      stage1Extracted: 0,
      stage1Noop: 0,
      stage2Applied: 0,
      diffId: null,
      summary: 'Another consolidation is already running.',
    });
    await mountNotebook();
    await openTelemetryView();
    const fixBtn = buttonByText('AI 自动修复');
    expect(fixBtn).toBeTruthy();

    await act(async () => {
      fixBtn?.click();
      await flush();
    });

    expect(
      toasts().some((t) => t.type === 'error' && (t.description ?? '').includes('正在进行中'))
    ).toBe(true);
  });

  it('同文件另一处：深度整理此空间按钮遇到 dreamNow reject 时也出现错误 toast', async () => {
    v2.dreamNow.mockRejectedValueOnce(new Error('completion timed out'));
    await mountNotebook();
    const deepBtn = buttonByText('深度整理此空间');
    expect(deepBtn).toBeTruthy();

    await act(async () => {
      deepBtn?.click();
      await flush();
    });

    expect(
      toasts().some((t) => t.type === 'error' && (t.title ?? '').includes('深度整理未完成'))
    ).toBe(true);
  });

  it('深度整理此空间返回 ok=false 时也刷新面板（可能已有中断前写入的可撤回 Diff）', async () => {
    v2.dreamNow.mockResolvedValueOnce({
      ok: false,
      error: 'proj:lint: completion timed out',
      mode: 'deep',
      sessionsScanned: 0,
      stage1Extracted: 0,
      stage1Noop: 0,
      stage2Applied: 1,
      diffId: 'diff-partial',
      summary: 'proj:lint: AI 模型调用失败：completion timed out（中断前已写入 1 处改动，可撤回）',
    });
    await mountNotebook();
    const before = v2.spaces.mock.calls.length;
    const deepBtn = buttonByText('深度整理此空间');
    expect(deepBtn).toBeTruthy();

    await act(async () => {
      deepBtn?.click();
      await flush();
    });

    expect(v2.spaces.mock.calls.length).toBeGreaterThan(before);
    expect(
      toasts().some((t) => t.type === 'error' && (t.title ?? '').includes('深度整理未完成'))
    ).toBe(true);
  });
});
