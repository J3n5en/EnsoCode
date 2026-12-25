import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryDiffOperationsList } from './MemoryDiffOperationsList';

vi.mock('@/i18n', async () => {
  const { translate } = await import('@shared/i18n');
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
    }),
  };
});

vi.mock('@/components/ui/toast', () => ({
  addToast: vi.fn(),
}));

vi.mock('@/components/settings/kit', () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('./MemoryLineageChips', () => ({ MemoryLineageChips: () => null }));
vi.mock('@/components/chat/Markdown', () => ({ Markdown: () => null }));

const openSettingsMock = vi.fn();
vi.mock('@/stores/appView', () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
}));

const { MemoryNotebook } = await import('./MemoryNotebook');

describe('MemoryNotebook & MemoryDiffOperationsList — F1 safe undo & F4 failure banner', () => {
  let root: Root | null = null;
  let container: HTMLElement;
  const dreamNow = vi.fn();

  beforeEach(() => {
    const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: dom.HTMLElement,
      Node: dom.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    dreamNow.mockResolvedValue({
      ok: true,
      sessionsScanned: 1,
      stage1Extracted: 0,
      stage1Noop: 1,
      stage2Applied: 0,
      diffId: null,
      summary: 'Done',
    });
    (dom.window as unknown as Record<string, unknown>).electronAPI = {
      memory: {
        onChanged: () => () => {},
        v2: {
          spaces: vi.fn().mockResolvedValue([]),
          stats: vi.fn().mockResolvedValue({
            totalDocs: 2,
            totalSpaces: 1,
            diskBytes: 2048,
            tombstoneCount: 0,
            diffCount: 1,
            lastDreamAt: null,
            pendingSessions: 2,
            hasV1Db: false,
            v1Migrated: true,
            lastDreamRun: {
              id: 'r1',
              ok: false,
              mode: 'fast',
              trigger: 'auto',
              reason: 'no_model',
              error: 'No LLM model is configured for memory consolidation.',
              summary: 'No LLM model available.',
              sessionsScanned: 0,
              stage1Extracted: 0,
              stage1Noop: 0,
              stage2Applied: 0,
              diffId: null,
              createdAt: '2026-12-25T09:00:00.000Z',
            },
          }),
          diffs: vi.fn().mockResolvedValue([]),
          dreamNow,
          undoDiff: vi.fn(),
        },
      },
    };
    container = dom.document.getElementById('root') as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.clearAllMocks();
  });

  it('renders F4 failure banner in MemoryNotebook with configure-model and retry actions', async () => {
    await act(async () => {
      root!.render(<MemoryNotebook />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-enso="memory-notebook-dream-failure"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain('上次自动记忆整理失败');
    expect(banner?.textContent).toContain('尚未配置整理模型');

    const configBtn = [...(banner?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('配置模型')
    );
    expect(configBtn).toBeTruthy();
    await act(async () => {
      configBtn!.click();
    });
    expect(openSettingsMock).toHaveBeenCalledWith({
      category: 'memory',
      rowId: 'memory.distillation-model',
    });

    const retryBtn = [...(banner?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('立即重试')
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    expect(dreamNow).toHaveBeenCalledWith({ mode: 'auto' });
  });

  it('renders single-op undo, conflict warning, and force undo in MemoryDiffOperationsList', async () => {
    const onUndoOp = vi.fn();
    await act(async () => {
      root!.render(
        <MemoryDiffOperationsList
          diffId="diff-1"
          operations={[
            {
              op: 'update',
              spaceId: 'global',
              relPath: 'decisions/cache.md',
              title: 'Cache Policy',
              beforeMarkdown: 'old',
              afterMarkdown: 'new',
              sourceSessionIds: ['sess-1'],
            },
            {
              op: 'add',
              spaceId: 'global',
              relPath: 'preferences/lint.md',
              title: 'Lint Rule',
              beforeMarkdown: null,
              afterMarkdown: 'use biome',
              sourceSessionIds: ['sess-2'],
            },
          ]}
          revertedOpIndices={[1]}
          conflicts={[
            {
              opIndex: 0,
              spaceId: 'global',
              relPath: 'decisions/cache.md',
              reason: 'modified_since_diff',
            },
          ]}
          onUndoOp={onUndoOp}
        />
      );
    });

    expect(container.textContent).toContain('1 个来源会话');
    expect(container.textContent).toContain('已撤回');
    expect(container.querySelector('[data-enso="memory-diff-op-conflict"]')).toBeTruthy();

    const undoBtn = container.querySelector<HTMLButtonElement>('[data-enso="memory-diff-op-undo"]');
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });
    expect(onUndoOp).toHaveBeenCalledWith(0);

    const forceBtn = container.querySelector<HTMLButtonElement>(
      '[data-enso="memory-diff-op-force-undo"]'
    );
    expect(forceBtn).toBeTruthy();
    await act(async () => {
      forceBtn!.click();
    });
    expect(onUndoOp).toHaveBeenCalledWith(0, { force: true });
  });
});
