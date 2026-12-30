// @vitest-environment jsdom
import { translate } from '@shared/i18n';
import { PLAN_FEEDBACK_MAX, PLAN_FEEDBACK_TOO_LONG_ERROR, type PlanState } from '@shared/planMode';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'zh',
  respondPlan: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
  setApprovalMode: vi.fn(),
  addToast: vi.fn(),
  planApprovalFullText: false,
  settingsListeners: new Set<() => void>(),
}));

vi.mock('@/i18n', async () => {
  const { translate: translateFor } = await import('@shared/i18n');
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) =>
        translateFor(harness.locale, key, params),
      locale: harness.locale,
    }),
  };
});
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: {
    getState: () => ({
      respondPlan: harness.respondPlan,
      setApprovalMode: harness.setApprovalMode,
    }),
  },
}));
vi.mock('@/stores/settings', async () => {
  const React = await import('react');
  const subscribe = (listener: () => void) => {
    harness.settingsListeners.add(listener);
    return () => harness.settingsListeners.delete(listener);
  };
  const getSnapshot = () => harness.planApprovalFullText;
  const useSettingsStore = (select: (state: { planApprovalFullText: boolean }) => unknown) => {
    const planApprovalFullText = React.useSyncExternalStore(subscribe, getSnapshot);
    return select({ planApprovalFullText });
  };
  useSettingsStore.getState = () => ({ planApprovalFullText: harness.planApprovalFullText });
  return { useSettingsStore };
});
vi.mock('@/components/ui/toast', () => ({ addToast: harness.addToast }));
/** 浮层换成常驻节点：只验证文案与按钮状态，不验证 base-ui 的定位 */
vi.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props} />
  ),
  PopoverPopup: ({ children }: { children?: React.ReactNode }) => (
    <div data-popover-popup="">{children}</div>
  ),
}));
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock('./ApprovalModePicker', () => {
  const meta = {
    icon: () => null,
    labelKey: 'Full access',
    descKey: 'Run everything without asking',
  };
  return {
    APPROVAL_MODE_META: { supervised: meta, 'auto-edits': meta, full: meta, assistant: meta },
    APPROVAL_MODE_ORDER: ['full'],
    useApprovalReviewerReady: () => true,
  };
});

import { PlanBar } from './PlanBar';

const planState: PlanState = {
  active: true,
  pending: { planId: 'p1', title: 'Refactor login', text: 'Plan body' },
  resolutions: {},
};

let root: Root;
let container: HTMLDivElement;

const label = (key: string) => translate(harness.locale, key);
const button = (key: string) =>
  [...container.querySelectorAll('button')].find(
    (element) => element.textContent === label(key)
  ) as HTMLButtonElement;
const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;
const limitHint = () =>
  [...container.querySelectorAll('p')].find((element) => element.textContent?.includes('8192'));

function setPlanApprovalFullText(value: boolean) {
  harness.planApprovalFullText = value;
  for (const listener of [...harness.settingsListeners]) listener();
}

async function openFeedback() {
  await act(async () =>
    root.render(<PlanBar conversationId="conv-1" planState={planState} approvalMode="full" />)
  );
  await act(async () => button('Request changes').click());
}

/** 走原生 setter 再派 input 事件，React 的受控输入才会收到 onChange */
async function type(value: string) {
  const element = textarea();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
      element,
      value
    );
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  harness.locale = 'en';
  harness.planApprovalFullText = false;
  harness.settingsListeners.clear();
  harness.respondPlan.mockReset().mockResolvedValue(null);
  harness.setApprovalMode.mockReset();
  harness.addToast.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PlanBar 修改意见长度上限', () => {
  it('超过 8192 字符：发送按钮不可点，⌘+Enter 不发送，并提示上限', async () => {
    await openFeedback();
    await type('x'.repeat(PLAN_FEEDBACK_MAX + 1));
    expect(button('Send feedback').disabled).toBe(true);
    expect(limitHint()?.textContent).toContain('8192 characters');
    await act(async () => {
      textarea().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })
      );
    });
    expect(harness.respondPlan).not.toHaveBeenCalled();
  });

  it('正好 8192 字符：可以发送，没有上限提示', async () => {
    await openFeedback();
    await type('x'.repeat(PLAN_FEEDBACK_MAX));
    expect(button('Send feedback').disabled).toBe(false);
    expect(limitHint()).toBeUndefined();
  });

  it('Main 按超长拒收时，toast 显示与输入框下方相同的上限提示', async () => {
    await openFeedback();
    await type('x'.repeat(PLAN_FEEDBACK_MAX + 1));
    const hint = limitHint()?.textContent;
    expect(hint).toBeTruthy();
    harness.respondPlan.mockResolvedValue(PLAN_FEEDBACK_TOO_LONG_ERROR);
    await type('short feedback');
    await act(async () => button('Send feedback').click());
    expect(harness.respondPlan).toHaveBeenCalledWith('conv-1', 'p1', 'revise', 'short feedback');
    await vi.waitFor(() =>
      expect(harness.addToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', description: hint })
      )
    );
  });

  it('zh：按字符计数，上限提示是中文并写明 8192 个字符', async () => {
    harness.locale = 'zh';
    await openFeedback();
    await type('字'.repeat(PLAN_FEEDBACK_MAX));
    expect(button('Send feedback').disabled).toBe(false);
    await type('字'.repeat(PLAN_FEEDBACK_MAX + 1));
    expect(button('Send feedback').disabled).toBe(true);
    expect(limitHint()?.textContent).toContain('8192 个字符');
  });
});

describe('PlanBar 档位箭头文案', () => {
  const arrow = () => container.querySelector('button[aria-label]') as HTMLButtonElement;
  const popupText = () => container.querySelector('[data-popover-popup]')?.textContent ?? '';
  const mount = () =>
    act(async () =>
      root.render(<PlanBar conversationId="conv-1" planState={planState} approvalMode="full" />)
    );

  it('en：写明会切换本会话的审批档位', async () => {
    await mount();
    expect(arrow().getAttribute('aria-label')).toMatch(/this session/);
    expect(popupText()).toMatch(/this session/);
  });

  it('zh：写明会切换本会话的审批档位', async () => {
    harness.locale = 'zh';
    await mount();
    expect(arrow().getAttribute('aria-label')).toMatch(/本会话/);
    expect(popupText()).toMatch(/本会话/);
  });
});

describe('PlanBar 待审批计划展示方式', () => {
  const mount = () =>
    act(async () =>
      root.render(<PlanBar conversationId="conv-1" planState={planState} approvalMode="full" />)
    );
  const review = () => container.querySelector('[data-enso="plan-review"]') as HTMLElement | null;
  const preview = () => container.querySelector('[data-enso="plan-preview"]') as HTMLElement | null;
  const titleToggle = () =>
    container.querySelector(
      '[data-enso="plan-review"] button[title="Refactor login"]'
    ) as HTMLButtonElement | null;

  it('默认关闭：保留可折叠与限高的审批框', async () => {
    await mount();
    expect(review()?.getAttribute('data-plan-view')).toBe('collapsible');
    expect(preview()?.textContent).toContain('Plan body');
    expect(preview()?.className).toContain('select-text');
    expect(preview()?.className).toContain('max-h-72');
    expect(preview()?.className).toContain('overflow-y-auto');
    expect(titleToggle()).not.toBeNull();
    await act(async () => titleToggle()?.click());
    expect(preview()).toBeNull();
    await act(async () => titleToggle()?.click());
    expect(preview()).not.toBeNull();
    expect(button('Approve and execute')).toBeTruthy();
    expect(button('Request changes')).toBeTruthy();
    expect(button('Discard and exit plan mode')).toBeTruthy();
  });

  it('开启时：直接展示全文，无折叠开关与高度限制，审批操作照常可用', async () => {
    setPlanApprovalFullText(true);
    await mount();
    expect(review()?.getAttribute('data-plan-view')).toBe('full');
    expect(preview()?.textContent).toContain('Plan body');
    expect(preview()?.className).toContain('select-text');
    expect(preview()?.className).not.toContain('max-h-72');
    expect(preview()?.className).not.toContain('overflow-y-auto');
    expect(review()?.className).toContain('min-w-0');
    expect(preview()?.className).toContain('min-w-0');
    expect(preview()?.className).toContain('[overflow-wrap:anywhere]');
    expect(titleToggle()).toBeNull();
    expect(button('Approve and execute')).toBeTruthy();
    expect(button('Request changes')).toBeTruthy();
    expect(button('Discard and exit plan mode')).toBeTruthy();
    await act(async () => button('Approve and execute').click());
    expect(harness.respondPlan).toHaveBeenCalledWith('conv-1', 'p1', 'approve', undefined);
  });

  it('开启全文时：修改意见、放弃、档位切换可用，且执行中计划条不受影响', async () => {
    setPlanApprovalFullText(true);
    const mountWith = (planId: string, approvalMode: 'supervised' | 'full' = 'full') =>
      act(async () =>
        root.render(
          <PlanBar
            conversationId="conv-1"
            planState={{
              ...planState,
              pending: { planId, title: 'Refactor login', text: 'Plan body' },
            }}
            approvalMode={approvalMode}
          />
        )
      );

    await mountWith('p1-revise');
    await act(async () => button('Request changes').click());
    await type('Keep section 2 short');
    await act(async () => button('Send feedback').click());
    expect(harness.respondPlan).toHaveBeenCalledWith(
      'conv-1',
      'p1-revise',
      'revise',
      'Keep section 2 short'
    );

    await mountWith('p1-mode', 'supervised');
    const modeOption = container.querySelector('[data-popover-popup] button') as HTMLButtonElement;
    await act(async () => modeOption.click());
    expect(harness.setApprovalMode).toHaveBeenCalledWith('conv-1', 'full');
    expect(harness.respondPlan).toHaveBeenCalledWith('conv-1', 'p1-mode', 'approve', undefined);

    await mountWith('p1-discard');
    await act(async () => button('Discard and exit plan mode').click());
    expect(harness.respondPlan).toHaveBeenCalledWith('conv-1', 'p1-discard', 'discard', undefined);

    const executingState: PlanState = {
      active: false,
      executing: { planId: 'p2', title: 'Executing plan', text: 'Step 1' },
      resolutions: { p1: 'approved' },
    };
    await act(async () =>
      root.render(
        <PlanBar conversationId="conv-1" planState={executingState} approvalMode="full" />
      )
    );
    expect(preview()).toBeNull();
    const execToggle = container.querySelector(
      'button[title="Executing plan"]'
    ) as HTMLButtonElement;
    await act(async () => execToggle.click());
    expect(preview()?.className).toContain('max-h-72');
    expect(preview()?.className).toContain('overflow-y-auto');
  });

  it('开关热切换后已挂载的审批框同步更新', async () => {
    await mount();
    expect(review()?.getAttribute('data-plan-view')).toBe('collapsible');
    await act(async () => setPlanApprovalFullText(true));
    expect(review()?.getAttribute('data-plan-view')).toBe('full');
    expect(titleToggle()).toBeNull();
    expect(preview()?.className).toContain('select-text');
    expect(preview()?.className).not.toContain('max-h-72');
    expect(button('Approve and execute')).toBeTruthy();
    await act(async () => setPlanApprovalFullText(false));
    expect(review()?.getAttribute('data-plan-view')).toBe('collapsible');
    expect(titleToggle()).not.toBeNull();
    expect(preview()?.className).toContain('max-h-72');
  });

  it('执行中计划展开后的预览也允许选择文本', async () => {
    await act(async () =>
      root.render(
        <PlanBar
          conversationId="conv-1"
          planState={{
            active: false,
            executing: { planId: 'p2', title: 'Executing plan', text: 'Executing body' },
            resolutions: {},
          }}
          approvalMode="full"
        />
      )
    );
    expect(preview()).toBeNull();
    const toggle = container.querySelector('button[title="Executing plan"]') as HTMLButtonElement;
    await act(async () => toggle.click());
    expect(preview()?.textContent).toContain('Executing body');
    expect(preview()?.className).toContain('select-text');
  });
});
