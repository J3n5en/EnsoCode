import { translate } from '@shared/i18n';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { MessageTimeline } from './MessageTimeline';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
  }),
}));
vi.mock('@/stores/settings', () => ({ useSettingsStore: () => false }));
vi.mock('@/stores/sessions/timeline', () => ({
  historyPageChrome: () => 'none',
  pendingPlanRowKey: () => null,
  shouldPrefetchOlderHistory: () => false,
}));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: Record<string, unknown>) => createElement('button', { type: 'button', ...props }),
}));
vi.mock('react-virtuoso', () => ({ Virtuoso: () => null }));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./useFoldedTimeline', () => ({ useFoldedTimeline: (items: unknown) => items }));
vi.mock('./TimelineRow', () => ({
  TimelineRow: () => null,
  ReplyHeader: () => null,
  RetryTurnButton: () => null,
  isCompactRow: () => false,
  isToolStepRow: () => false,
}));

const MONTHLY =
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Learn more: https://ai.dev/connect";
const EXHAUSTED = '本月 Google AI Ultra 第三方额度已用完，可以改连 Gemini API key 继续。';
const user: TimelineItem = {
  kind: 'user',
  key: 'u1',
  text: 'hi',
  images: [],
  timestamp: 1,
};

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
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
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function renderTimeline(props: { items: TimelineItem[]; busy: boolean; error: string }) {
  await act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items: props.items,
        busy: props.busy,
        running: false,
        emptyTitle: 'Demo',
        virtualize: false,
        error: props.error,
      })
    )
  );
}

describe('会话错误里的 Google AI Ultra 月度额度', () => {
  it.each([
    ['空会话', [] as TimelineItem[], false],
    ['空会话加载中', [] as TimelineItem[], true],
    ['已有消息的页脚', [user], false],
  ])('%s 显示改连 Gemini API key，突发限流不改写', async (_label, items, busy) => {
    await renderTimeline({ items, busy, error: MONTHLY });
    expect(container.textContent).toContain(EXHAUSTED);
    expect(container.querySelector('[data-enso="google-ultra-quota-error"]')).not.toBeNull();

    await renderTimeline({
      items,
      busy,
      error: '429 Rate limit exceeded',
    });
    expect(container.textContent).toContain('429 Rate limit exceeded');
    expect(container.textContent).not.toContain('本月 Google AI Ultra 第三方额度已用完');
    expect(container.querySelector('[data-enso="google-ultra-quota-error"]')).toBeNull();
  });
});
