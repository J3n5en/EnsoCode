// @vitest-environment jsdom

import { translate } from '@shared/i18n';
import { DEFAULT_STATUS_LINE_SEGMENTS } from '@shared/statusLine';
import type { ModelProvider } from '@shared/types';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyProjection } from '@/stores/sessions/reducer';
import { formatTokens } from '@/stores/sessions/stats';

const usage = {
  provider: 'google-ai-ultra',
  month: '2026-09',
  monthStart: 1,
  monthEnd: 2,
  totals: {
    input: 800_000,
    cacheRead: 50_000,
    output: 350_000,
    reasoning: 40_000,
    tokens: 1_200_000,
    messages: 2,
  },
  byModel: [
    {
      model: 'gemini-4-neon',
      input: 800_000,
      cacheRead: 50_000,
      output: 300_000,
      reasoning: 40_000,
      tokens: 1_000_000,
      messages: 1,
    },
    {
      model: 'gemini-4-hydrogen',
      input: 0,
      cacheRead: 0,
      output: 50_000,
      reasoning: 0,
      tokens: 200_000,
      messages: 1,
    },
  ],
};

const calls = vi.hoisted(() => ({
  providerMonthly: vi.fn(async () => ({ ok: true as const, usage })),
  oauthAccountUsage: vi.fn(async () => ({ windows: [{ label: 'should-not', usedPercent: 99 }] })),
}));

const harness = vi.hoisted(() => ({
  providers: [] as ModelProvider[],
  lastProviderId: 'google-ai-ultra',
  width: 5000,
}));

vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => false }));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
  }),
}));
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
          lastProviderId: harness.lastProviderId,
          lastModelId: 'gemini-4-neon',
          messages: [],
        },
      },
    }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({
      providers: harness.providers,
      virtualModels: [],
      projects: [],
      statusLineSegments: [...DEFAULT_STATUS_LINE_SEGMENTS],
    }),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useMaterializedProviders: () => harness.providers,
}));
vi.mock('@/components/ui/popover', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return { Popover: Wrap, PopoverPopup: Wrap, PopoverTrigger: Wrap };
});
vi.mock('./ContextInspector', () => ({ ContextInspector: () => null }));
vi.mock('./StatusLineSettings', () => ({ StatusLineSettings: () => null }));

import { StatsLine } from './StatsLine';

const ultraProvider = (id: string, oauthAccountKey: string): ModelProvider => ({
  id,
  name: 'Google AI Ultra',
  api: 'google-generative-ai',
  baseUrl: '',
  apiKey: '',
  enabled: true,
  oauthAccountKey,
  models: [{ id: 'gemini-4-neon' }],
});

let root: Root | undefined;

async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(StatsLine, { conversationId: 'fixture' }));
  });
  await act(async () => {
    await calls.providerMonthly.mock.results.at(-1)?.value;
  });
  return host;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => harness.width);
  calls.providerMonthly.mockClear();
  calls.oauthAccountUsage.mockClear();
  Object.assign(window, {
    electronAPI: {
      usage: { providerMonthly: calls.providerMonthly },
      providers: { oauthAccountUsage: calls.oauthAccountUsage },
    },
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('StatsLine Google AI Ultra 本月用量', () => {
  it('默认状态栏显示本月紧凑用量，悬停列出模型和本地统计说明，且不查订阅额度接口', async () => {
    harness.providers = [ultraProvider('g-ultra', 'google-ai-ultra#2')];
    harness.lastProviderId = 'g-ultra';
    const host = await mount();
    expect(host.textContent).toContain(`本月 ${formatTokens(1_200_000)}`);
    expect(calls.providerMonthly).toHaveBeenCalledWith('google-ai-ultra');
    expect(calls.oauthAccountUsage).not.toHaveBeenCalled();

    const badge = [...host.querySelectorAll('span[title]')].find((el) =>
      el.textContent?.includes('本月')
    );
    expect(badge).toBeTruthy();
    await act(async () => {
      badge?.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })
      );
    });
    const detail = badge?.querySelector('[data-slot="google-ultra-usage-detail"]');
    expect(detail?.textContent).toContain('本地统计，非 Google 官方剩余额度');
    expect(detail?.textContent).toContain('2026-09');
    expect(detail?.textContent).toContain('gemini-4-neon');
    expect(detail?.textContent).toContain('gemini-4-hydrogen');
    expect(detail?.textContent).toContain(formatTokens(1_000_000));
  });

  it('不是 google-ai-ultra 时不显示本月徽标，也不读取本地月用量', async () => {
    harness.providers = [
      {
        id: 'google',
        name: 'Gemini',
        api: 'google-generative-ai',
        baseUrl: '',
        apiKey: 'key',
        enabled: true,
        models: [{ id: 'gemini-2.5-pro' }],
      },
    ];
    harness.lastProviderId = 'google';
    const host = await mount();
    expect(host.textContent).not.toContain('本月');
    expect(host.querySelector('[data-slot="google-ultra-usage-detail"]')).toBeNull();
    expect(calls.providerMonthly).not.toHaveBeenCalled();
  });
});
