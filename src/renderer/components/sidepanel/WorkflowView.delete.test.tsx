import type { WorkflowRunSnapshot } from '@shared/types/workflow';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => params[k] ?? '') : key,
    locale: 'en',
  }),
}));
// base-ui 弹窗在 linkedom 里打不开；换成只保留确认/取消两个出口的薄壳
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          {cancelLabel ?? 'Cancel'}
        </button>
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

// 组件顶层的 store 只用到这两个选择器；其余重依赖与本次确认无关
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({ conversations: {}, activeId: null }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({ disabledWorkflowPresets: [], projects: [], projectGroups: [] }),
}));
vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: { getState: () => ({ snapshot: null }) },
  oauthCredentialContext: () => ({}),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  readMaterializedProviders: () => [],
}));
vi.mock('@/stores/appView', () => ({ openSettings: () => {} }));

const dom = parseHTML('<html><body><div id="root"></div></body></html>');
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.document);
vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
vi.stubGlobal('Element', dom.window.Element);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const { WorkflowView } = await import('./WorkflowView');
const { useWorkflowRunsStore } = await import('@/stores/workflowRuns');

const CONVERSATION = 'conv-1';

function run(runId: string, status: WorkflowRunSnapshot['status']): WorkflowRunSnapshot {
  return {
    runId,
    name: `run ${runId}`,
    description: `${runId} description`,
    status,
    logs: [],
    members: [],
  };
}

let root: Root;
let container: HTMLElement;
let clearFinished: ReturnType<typeof vi.spyOn>;

/** 面板里的运行卡片标题；同级的「Presets」小节标题不算 */
const runNames = () =>
  [...container.querySelectorAll('section h3')]
    .map((node) => node.textContent ?? '')
    .filter((name) => name !== 'Presets');
const clearButton = () =>
  container.querySelector<HTMLButtonElement>('button[title="Clear finished runs"]') ??
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    node.textContent?.includes('Clear finished runs')
  ) ??
  null;
const confirmDialog = () => container.querySelector('[data-confirm-dialog]');

beforeEach(() => {
  (window as unknown as Record<string, unknown>).electronAPI = {
    assets: { listWorkflowPresets: vi.fn(async () => []) },
  };
  useWorkflowRunsStore.setState({
    byConversation: {
      [CONVERSATION]: [run('r1', 'completed'), run('r2', 'running')],
    },
  });
  // 动作被组件通过 selector 取走，装到 state 上的 spy 才会被调用
  clearFinished = vi.spyOn(useWorkflowRunsStore.getState(), 'clearFinished');
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  clearFinished.mockRestore();
  useWorkflowRunsStore.setState({ byConversation: {} });
});

async function mount() {
  await act(async () => {
    root.render(<WorkflowView conversationId={CONVERSATION} />);
  });
}

describe('清空已结束运行的二次确认', () => {
  it('点清空只弹确认框，已结束的运行还在', async () => {
    await mount();
    expect(runNames()).toEqual(['run r1', 'run r2']);

    await act(async () => clearButton()?.click());

    expect(clearFinished).not.toHaveBeenCalled();
    expect(confirmDialog()?.querySelector('h2')?.textContent).toBe('Clear finished workflow runs?');
    expect(runNames()).toEqual(['run r1', 'run r2']);
  });

  it('取消后不清空，运行列表不变', async () => {
    await mount();
    await act(async () => clearButton()?.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.click()
    );

    expect(clearFinished).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(runNames()).toEqual(['run r1', 'run r2']);
  });

  it('确认后清掉已结束的运行，运行中的留着', async () => {
    await mount();
    await act(async () => clearButton()?.click());

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-accept]')?.click()
    );

    expect(clearFinished).toHaveBeenCalledTimes(1);
    expect(clearFinished).toHaveBeenCalledWith(CONVERSATION);
    expect(confirmDialog()).toBeNull();
    expect(runNames()).toEqual(['run r2']);
  });
});
