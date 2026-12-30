import { parseHTML } from 'linkedom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { SessionCollapseProvider, SessionCollapseStore } from './sessionCollapse';
import { TimelineRow } from './TimelineRow';

const harness = vi.hoisted(() => ({
  planApprovalFullText: false,
  settingsListeners: new Set<() => void>(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/stores/settings', async () => {
  const React = await import('react');
  const subscribe = (listener: () => void) => {
    harness.settingsListeners.add(listener);
    return () => harness.settingsListeners.delete(listener);
  };
  const getSnapshot = () => harness.planApprovalFullText;
  const useSettingsStore = (select: (state: object) => unknown) => {
    const planApprovalFullText = React.useSyncExternalStore(subscribe, getSnapshot);
    return select({
      planApprovalFullText,
      projects: [],
      compactReadOnlyTools: false,
      expandLiveReasoning: true,
      expandLiveEdits: false,
      autoExpandImageViews: true,
    });
  };
  useSettingsStore.getState = () => ({ planApprovalFullText: harness.planApprovalFullText });
  return { useSettingsStore };
});
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({
  Markdown: ({ text }: { text: string }) => createElement('div', { 'data-markdown': '' }, text),
  LocalFileTrigger: ({ children }: { children?: ReactNode }) => children,
}));

const plan = { title: 'Refactor login', text: 'Plan body\nDetailed steps' };

function planItem(): TimelineItem {
  return {
    kind: 'tool',
    key: 'plan-row-1',
    toolCallId: 'call-plan-1',
    name: 'submit_plan',
    summary: 'submit_plan',
    output: 'Plan submitted',
    state: 'ok',
    edits: null,
    writeContent: null,
    fileChanges: null,
    todos: null,
    durationMs: 12,
    agentMeta: null,
    plan,
  } as TimelineItem;
}

let root: Root | undefined;
let container: HTMLElement;

function setPlanApprovalFullText(value: boolean) {
  harness.planApprovalFullText = value;
  for (const listener of [...harness.settingsListeners]) listener();
}

async function mount(planPending: boolean, collapseStore?: SessionCollapseStore) {
  const row = createElement(TimelineRow, { item: planItem(), planPending });
  await act(async () =>
    root?.render(
      collapseStore ? (
        <SessionCollapseProvider store={collapseStore}>{row}</SessionCollapseProvider>
      ) : (
        row
      )
    )
  );
}

const fullCard = () => container.querySelector('[data-enso="plan-full"]') as HTMLElement | null;
const collapsibleRow = () =>
  container.querySelector('[data-enso="plan-row"]') as HTMLElement | null;
const titleToggle = () =>
  (collapsibleRow()?.querySelector('button') as HTMLButtonElement | null | undefined) ?? null;
const markdown = () => [...container.querySelectorAll('[data-markdown]')];

beforeEach(() => {
  harness.planApprovalFullText = false;
  harness.settingsListeners.clear();
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

describe('时间线里的待审批计划全文', () => {
  it('关闭时保持可折叠计划行，默认不渲染正文', async () => {
    await mount(true);
    expect(fullCard()).toBeNull();
    expect(collapsibleRow()?.getAttribute('data-plan-view')).toBe('collapsible');
    expect(collapsibleRow()?.className).toContain('select-text');
    expect(markdown()).toHaveLength(0);
    expect(titleToggle()).not.toBeNull();
    await act(async () => titleToggle()?.click());
    expect(markdown()[0]?.textContent).toContain('Plan body');
  });

  it('开启时待审批计划在时间线直接展示全文卡片，不限高且可划选', async () => {
    setPlanApprovalFullText(true);
    await mount(true);
    expect(collapsibleRow()).toBeNull();
    expect(fullCard()?.getAttribute('data-plan-view')).toBe('full');
    expect(fullCard()?.className).toContain('select-text');
    expect(fullCard()?.className).not.toContain('max-h-72');
    expect(fullCard()?.className).not.toContain('overflow-y-auto');
    expect(titleToggle()).toBeNull();
    expect(fullCard()?.querySelector('button')).toBeNull();
    expect(markdown()).toHaveLength(1);
    expect(markdown()[0]?.textContent).toContain('Detailed steps');
  });

  it('已挂载的计划行随设置热切换即时展开与收起', async () => {
    await mount(true);
    expect(collapsibleRow()).not.toBeNull();
    expect(markdown()).toHaveLength(0);

    await act(async () => setPlanApprovalFullText(true));
    expect(fullCard()).not.toBeNull();
    expect(collapsibleRow()).toBeNull();
    expect(markdown()[0]?.textContent).toContain('Plan body');

    await act(async () => setPlanApprovalFullText(false));
    expect(fullCard()).toBeNull();
    expect(collapsibleRow()).not.toBeNull();
    expect(markdown()).toHaveLength(0);
  });

  it('非待审批计划行开启设置后仍保持可折叠，不重复展示全文', async () => {
    setPlanApprovalFullText(true);
    await mount(false);
    expect(fullCard()).toBeNull();
    expect(collapsibleRow()).not.toBeNull();
    expect(titleToggle()).not.toBeNull();
    expect(markdown()).toHaveLength(0);
  });

  it('全文卡片态不登记会话级全部收起，热切回可折叠态时保留原先的展开态', async () => {
    const collapseStore = new SessionCollapseStore();
    await mount(true, collapseStore);
    await act(async () => titleToggle()?.click());
    expect(markdown()).toHaveLength(1);

    await act(async () => setPlanApprovalFullText(true));
    expect(fullCard()).not.toBeNull();

    // 全文卡片不可折叠：此时触发会话级全部收起不应清空隐藏的 expanded
    await act(async () => collapseStore.collapseAll());
    expect(fullCard()).not.toBeNull();

    await act(async () => setPlanApprovalFullText(false));
    expect(collapsibleRow()).not.toBeNull();
    expect(markdown()).toHaveLength(1);

    // 回到可折叠态后，会话级全部收起照常收起它
    await act(async () => collapseStore.collapseAll());
    expect(markdown()).toHaveLength(0);
  });
});
