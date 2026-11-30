// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyProjection } from '@/stores/sessions/reducer';

const harness = vi.hoisted(() => ({ width: 0 }));

vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => false }));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? '')),
  }),
}));
const step = (output: number, first: number, end: number, cost?: number) => ({
  role: 'assistant',
  content: [],
  usage: { input: 100, output, cacheRead: 900, cacheWrite: 0, ...(cost ? { cost } : {}) },
  timing: { stepStartMs: 0, firstTokenMs: first, completedMs: end },
});
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: object) => unknown) =>
    select({
      conversations: {
        fixture: {
          ...emptyProjection,
          id: 'fixture',
          projectId: '',
          title: '',
          started: true,
          spawning: false,
          createdAt: 1,
          messages: [
            { role: 'user', content: [] },
            step(100, 500, 1500, 0.02), // 100 tok/s
            step(300, 500, 6500, 0.03), // 50 tok/s
          ],
        },
      },
    }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({
      providers: [],
      virtualModels: [],
      projects: [],
      statusLineSegments: ['tokens', 'speed'],
    }),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({ useMaterializedProviders: () => [] }));
vi.mock('@/components/ui/popover', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return { Popover: Wrap, PopoverPopup: Wrap, PopoverTrigger: Wrap };
});
vi.mock('./ContextInspector', () => ({ ContextInspector: () => null }));
vi.mock('./StatusLineSettings', () => ({ StatusLineSettings: () => null }));

import { StatsLine } from './StatsLine';

const mount = async () => {
  const host = document.createElement('div');
  document.body.append(host);
  await act(async () =>
    createRoot(host).render(createElement(StatsLine, { conversationId: 'fixture' }))
  );
  return host;
};

const hover = async (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => harness.width);
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('StatsLine 速度与费用详情', () => {
  it('窄栏收起时，会话统计里速度行只留首 token，下方是速率详情；token 行下方是参考费用', async () => {
    harness.width = 0;
    const host = await mount();
    const list = host.querySelector('[data-slot="status-line-details-list"]');
    expect(list).not.toBeNull();
    const text = list?.textContent ?? '';
    // 400 tok / 7s
    expect(text).toContain('Avg 57.1 · Peak 100 · Latest 50 tok/s');
    expect(text).toContain('Last 2 steps · excludes first-token wait');
    expect(text).toContain('First token avg 0.5s');
    // 平均值只在详情里出现一次，行内不再重复
    expect(text.split('57.1')).toHaveLength(2);
    expect(text).toContain('Est. cost ≈ $0.05');
    expect(list?.querySelector('[data-slot="throughput-sparkline"]')).not.toBeNull();
  });

  it('宽栏逐段显示时，悬停速度段与 token 段在提示里给出同样的详情', async () => {
    harness.width = 5000;
    const host = await mount();
    expect(host.querySelector('[data-slot="status-line-details"]')).toBeNull();
    const row = host.querySelector('[data-enso="status-line"] > div:not([aria-hidden])');
    const segments = [...(row?.querySelectorAll('span[title]') ?? [])];
    const speed = segments.find((el) => el.getAttribute('title')?.startsWith('Speed'));
    const tokens = segments.find((el) => el.getAttribute('title')?.startsWith('Tokens'));
    expect(speed && tokens).toBeTruthy();

    await hover(speed!);
    expect(speed?.querySelector('[data-slot="throughput-detail"]')?.textContent).toContain(
      'Avg 57.1 · Peak 100 · Latest 50 tok/s'
    );
    await hover(tokens!);
    expect(tokens?.querySelector('[data-slot="cost-detail"]')?.textContent).toContain(
      'Est. cost ≈ $0.05'
    );
  });
});
