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
  harness.respondPlan.mockReset().mockResolvedValue(null);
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
