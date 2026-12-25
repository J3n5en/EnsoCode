import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemorySettings } from './MemorySettings';

vi.mock('@/i18n', async () => {
  const { translate } = await import('@shared/i18n');
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
    }),
  };
});

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      disabledBuiltinTools: [],
      toggleBuiltinTool: vi.fn(),
      memoryDistillEnabled: true,
      setMemoryDistillEnabled: vi.fn(),
      memoryDeepDreamEnabled: false,
      setMemoryDeepDreamEnabled: vi.fn(),
      memoryDistillModel: null,
      setMemoryDistillModel: vi.fn(),
      memoryDistillReasoning: null,
      setMemoryDistillReasoning: vi.fn(),
    }),
}));

vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useOneShotProviders: () => [
    {
      id: 'prov-1',
      name: 'Provider 1',
      models: [{ id: 'model-1', name: 'Model 1', reasoning: false }],
    },
  ],
}));

vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: () => <button type="button">Pick model</button>,
}));

vi.mock('@/components/ui/toast', () => ({
  addToast: vi.fn(),
}));

vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: () => null,
}));

describe('MemorySettings F4 — auto-dream failure banner', () => {
  let root: Root | null = null;
  let container: HTMLElement;
  const dreamNow = vi.fn();
  const stats = vi.fn();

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
      summary: 'All clear',
    });
    stats.mockResolvedValue({
      totalDocs: 4,
      totalSpaces: 1,
      diskBytes: 4096,
      tombstoneCount: 0,
      diffCount: 0,
      lastDreamAt: null,
      pendingSessions: 3,
      hasV1Db: false,
      v1Migrated: true,
      lastDreamRun: {
        id: 'run-fail-1',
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
    });
    (dom.window as unknown as Record<string, unknown>).electronAPI = {
      memory: {
        onChanged: () => () => {},
        v2: {
          stats,
          migrationStatus: vi.fn().mockResolvedValue({
            hasV1Db: false,
            v1ActiveCount: 0,
            v1SpaceCount: 0,
            migrated: true,
            migratedAt: null,
            backupPath: null,
            legacyModelCount: 0,
            legacyModelBytes: 0,
          }),
          dreamNow,
          migrate: vi.fn(),
          cleanupLegacyModels: vi.fn(),
          openFolder: vi.fn(),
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

  it('shows warning banner with model-config guidance and retry action when last dream failed with no_model', async () => {
    await act(async () => {
      root!.render(<MemorySettings />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-enso="memory-dream-failure-banner"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain('上次自动记忆整理失败');
    expect(banner?.textContent).toContain('尚未配置整理模型');

    const chooseBtn = [...(banner?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('选择模型')
    );
    expect(chooseBtn).toBeTruthy();

    const retryBtn = [...(banner?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('立即重试')
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    expect(dreamNow).toHaveBeenCalledTimes(1);
  });

  it('hides warning banner when lastDreamRun succeeded', async () => {
    stats.mockResolvedValueOnce({
      totalDocs: 4,
      totalSpaces: 1,
      diskBytes: 4096,
      tombstoneCount: 0,
      diffCount: 0,
      lastDreamAt: '2026-12-25T09:05:00.000Z',
      pendingSessions: 0,
      hasV1Db: false,
      v1Migrated: true,
      lastDreamRun: {
        id: 'run-ok-1',
        ok: true,
        mode: 'fast',
        trigger: 'auto',
        reason: null,
        error: null,
        summary: 'Consolidated',
        sessionsScanned: 2,
        stage1Extracted: 1,
        stage1Noop: 1,
        stage2Applied: 1,
        diffId: 'd1',
        createdAt: '2026-12-25T09:05:00.000Z',
      },
    });

    await act(async () => {
      root!.render(<MemorySettings />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector('[data-enso="memory-dream-failure-banner"]')).toBeNull();
  });
});
