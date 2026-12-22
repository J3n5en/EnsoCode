import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addToast } from '@/components/ui/toast';
import { MemorySettings } from './MemorySettings';

const toggleBuiltinTool = vi.fn();
const setMemoryDistillEnabled = vi.fn();
const setMemoryDeepDreamEnabled = vi.fn();
const setMemoryDistillModel = vi.fn();
const setMemoryDistillReasoning = vi.fn();
let capturedModelPickerProps: Record<string, unknown> | null = null;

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
      toggleBuiltinTool,
      memoryDistillEnabled: true,
      setMemoryDistillEnabled,
      memoryDeepDreamEnabled: false,
      setMemoryDeepDreamEnabled,
      memoryDistillModel: null,
      setMemoryDistillModel,
      memoryDistillReasoning: 'high',
      setMemoryDistillReasoning,
    }),
}));

vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useOneShotProviders: () => [
    {
      id: 'prov-1',
      name: 'Provider 1',
      models: [{ id: 'model-1', name: 'Model 1', reasoning: true }],
    },
  ],
}));

vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: 'form-trigger',
  ModelPicker: (props: Record<string, unknown>) => {
    capturedModelPickerProps = props;
    return null;
  },
}));

vi.mock('@/components/ui/toast', () => ({
  addToast: vi.fn(),
}));

vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    confirmLabel: string;
    onConfirm: () => void;
    onOpenChange: (next: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

describe('MemorySettings v2 (极简 3 行设置 + 迁移卡片 + 立即整理)', () => {
  let root: Root | null = null;
  let container: HTMLElement;
  const dreamNow = vi.fn();
  const migrate = vi.fn();
  const cleanupLegacyModels = vi.fn();
  const openFolder = vi.fn();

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
      sessionsScanned: 2,
      stage1Extracted: 1,
      stage1Noop: 1,
      stage2Applied: 1,
      diffId: 'd1',
      summary: 'Updated 1 topic',
    });
    migrate.mockResolvedValue({
      ok: true,
      sourceCount: 12,
      writtenDocs: 5,
      spacesMigrated: 2,
      usedLlm: true,
      backupCreated: true,
    });
    cleanupLegacyModels.mockResolvedValue({
      ok: true,
      removedCount: 2,
      freedBytes: 1_100_000_000,
    });
    openFolder.mockResolvedValue({ ok: true, path: '/tmp/memory/v2' });

    (dom.window as unknown as Record<string, unknown>).electronAPI = {
      memory: {
        onChanged: () => () => {},
        v2: {
          stats: vi.fn().mockResolvedValue({
            totalDocs: 8,
            totalSpaces: 2,
            diskBytes: 24_576,
            tombstoneCount: 1,
            lastDreamAt: null,
            pendingSessions: 2,
            hasV1Db: true,
            v1Migrated: false,
          }),
          migrationStatus: vi.fn().mockResolvedValue({
            hasV1Db: true,
            v1ActiveCount: 12,
            v1SpaceCount: 2,
            migrated: false,
            migratedAt: null,
            backupPath: null,
            legacyModelCount: 2,
            legacyModelBytes: 1_100_000_000,
          }),
          dreamNow,
          migrate,
          cleanupLegacyModels,
          openFolder,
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

  it('渲染 3 行核心配置、未迁移旧库提示条并响应立即整理与迁移操作', async () => {
    await act(async () => {
      root!.render(<MemorySettings />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const text = container.textContent ?? '';
    expect(text).toContain('启用长期记忆');
    expect(text).toContain('自动睡眠整理');
    expect(text).toContain('深度整理模式（Agentic Dream）');
    expect(text).toContain('每 24 小时或累积 10 个会话');
    expect(text).toContain('Prompt Cache');
    expect(text).toContain('本地记忆目录');
    expect(text).toContain('检测到旧版记忆库（12 条有效记忆');

    // 确认不再出现旧版繁杂的 Embedding / 遗忘 / 图谱旋钮
    expect(text).not.toContain('Embedding model');
    expect(text).not.toContain('Extract entities');

    const buttons = [...container.querySelectorAll('button')];
    const dreamBtn = buttons.find((b) => b.textContent?.includes('立即整理'));
    expect(dreamBtn).toBeTruthy();
    await act(async () => {
      dreamBtn!.click();
    });
    expect(dreamNow).toHaveBeenCalledTimes(1);

    const deepDreamBtn = buttons.find((b) => b.textContent?.includes('深度整理'));
    expect(deepDreamBtn).toBeTruthy();
    await act(async () => {
      deepDreamBtn!.click();
    });
    expect(dreamNow).toHaveBeenLastCalledWith({ mode: 'deep' });

    const migrateBtn = buttons.find((b) => b.textContent?.includes('智能浓缩迁移'));
    expect(migrateBtn).toBeTruthy();
    await act(async () => {
      migrateBtn!.click();
    });
    expect(migrate).toHaveBeenCalledWith({ useLlm: true });

    // 旧版离线模型清理引导 + 二次确认
    expect(text).toContain('可清理旧版离线模型（2 项 · 占用 1.0 GB）');
    const cleanupBtn = buttons.find((b) => b.textContent?.includes('一键清理释放空间'));
    expect(cleanupBtn).toBeTruthy();
    await act(async () => {
      cleanupBtn!.click();
    });
    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-confirm-accept]');
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn!.click();
    });
    expect(cleanupLegacyModels).toHaveBeenCalledTimes(1);
  });

  it('深度整理后台运行时只在设置页显示实时进度条并禁用触发按钮', async () => {
    const api = (
      window as unknown as { electronAPI: { memory: { v2: { stats: ReturnType<typeof vi.fn> } } } }
    ).electronAPI;
    api.memory.v2.stats.mockResolvedValue({
      totalDocs: 8,
      totalSpaces: 2,
      diskBytes: 24_576,
      tombstoneCount: 1,
      lastDreamAt: null,
      pendingSessions: 2,
      hasV1Db: false,
      v1Migrated: true,
      dreamProgress: {
        mode: 'deep',
        phase: 'verifying',
        completedSpaces: 1,
        totalSpaces: 3,
        currentSpaceId: 'proj:enso',
        currentSpaceLabel: 'enso-code',
        currentStep: 4,
        maxSteps: 8,
        codeChecks: 5,
        appliedChanges: 2,
        lastAction: 'code_grep(MemoryV2Store)',
        startedAt: '2026-11-30T15:00:00Z',
      },
    });

    await act(async () => {
      root!.render(<MemorySettings />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const bar = container.querySelector('[data-enso="memory-deep-dream-progress"]');
    expect(bar).toBeTruthy();
    expect(bar?.textContent).toContain('空间 2/3（enso-code）');
    expect(bar?.textContent).not.toContain('proj:enso');
    expect(bar?.textContent).toContain('第 4/8 步');
    expect(bar?.textContent).toContain('代码核验 5 次');
    expect(bar?.textContent).toContain('code_grep(MemoryV2Store)');

    const deepBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('深度核验中')
    );
    expect(deepBtn?.disabled).toBe(true);

    // 验证整理模型 ModelPicker 开启了推理深度控件并正确双向映射三态（follow / off / ThinkingLevel）
    expect(capturedModelPickerProps).not.toBeNull();
    const pickerProps = capturedModelPickerProps!;
    expect(pickerProps.showReasoningControls).toBe(true);
    expect(pickerProps.reasoningMode).toBe('on');
    expect(pickerProps.thinkingLevel).toBe('high');
    (pickerProps.onReasoningModeChange as (m: string, l: string) => void)('off', 'high');
    expect(setMemoryDistillReasoning).toHaveBeenLastCalledWith('off');
    (pickerProps.onReasoningModeChange as (m: string, l: string) => void)('follow', 'medium');
    expect(setMemoryDistillReasoning).toHaveBeenLastCalledWith(null);
    (pickerProps.onThinkingChange as (l: string) => void)('xhigh');
    expect(setMemoryDistillReasoning).toHaveBeenLastCalledWith('xhigh');
  });

  it('立即整理遇到 dreamNow reject 时弹出错误 toast 并复位按钮，而不是静默吞掉', async () => {
    dreamNow.mockRejectedValueOnce(new Error('completion timed out'));
    await act(async () => {
      root!.render(<MemorySettings />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const dreamBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('立即整理')
    );
    expect(dreamBtn).toBeTruthy();
    await act(async () => {
      dreamBtn!.click();
      await Promise.resolve();
    });

    expect(vi.mocked(addToast)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        title: '整理未完成',
        description: 'completion timed out',
      })
    );
  });
});
