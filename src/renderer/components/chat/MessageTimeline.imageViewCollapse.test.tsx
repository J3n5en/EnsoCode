import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { imageViewCollapseTargets } from './imageViewCollapse';
import { MessageTimeline } from './MessageTimeline';

const settings = {
  autoCollapseTurns: false,
  expandLiveReasoning: true,
  autoExpandImageViews: true,
};

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select(settings),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: ComponentProps<'button'>) =>
    createElement('button', { type: 'button', ...props }),
}));
vi.mock('react-virtuoso', () => ({ Virtuoso: () => null }));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));
// 不做分组与轮次折叠：只看所有 image_view 工具行的展开态
vi.mock('./useFoldedTimeline', () => ({
  useFoldedTimeline: (rows: TimelineItem[]) => rows,
}));

const IMAGE = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
const facts = (path: string) =>
  JSON.stringify({ path, size: 2048, width: 1280, height: 720, mimeType: 'image/png' });
const messages = [
  { role: 'user', content: [{ type: 'text', text: '看看这两张图' }] },
  {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'iv-1', name: 'image_view', arguments: { path: '/tmp/a.png' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'iv-1',
    toolName: 'image_view',
    content: [{ type: 'text', text: facts('/tmp/a.png') }, IMAGE],
  },
  {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'iv-2', name: 'image_view', arguments: { path: '/tmp/b.png' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'iv-2',
    toolName: 'image_view',
    content: [{ type: 'text', text: facts('/tmp/b.png') }, IMAGE],
  },
  { role: 'assistant', content: [{ type: 'text', text: '看完了' }], stopReason: 'stop' },
] as unknown as ProjectedMessage[];
const items = buildTimeline(messages, false);
const rowIds = imageViewCollapseTargets(items, true).map((target) => target.id);
const secretaryMessages = (firstError: boolean) =>
  [
    { role: 'user', content: [{ type: 'text', text: '看看这几张图' }] },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'gv-1', name: 'image_view', arguments: { path: '/tmp/a.png' } },
      ],
      stopReason: 'toolUse',
    },
    firstError
      ? {
          role: 'toolResult',
          toolCallId: 'gv-1',
          toolName: 'image_view',
          isError: true,
          content: [{ type: 'text', text: 'path is out of scope' }],
        }
      : {
          role: 'toolResult',
          toolCallId: 'gv-1',
          toolName: 'image_view',
          content: [{ type: 'text', text: facts('/tmp/a.png') }, IMAGE],
        },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'gv-2', name: 'image_view', arguments: { path: '/tmp/b.png' } },
      ],
      stopReason: 'toolUse',
    },
    {
      role: 'toolResult',
      toolCallId: 'gv-2',
      toolName: 'image_view',
      content: [{ type: 'text', text: facts('/tmp/b.png') }, IMAGE],
    },
    { role: 'assistant', content: [{ type: 'text', text: '看完了' }], stopReason: 'stop' },
  ] as unknown as ProjectedMessage[];
const foldedSecretary = (firstError: boolean) =>
  foldTimeline(
    buildTimeline(secretaryMessages(firstError), false, [], '/tmp', { secretarySession: true }),
    false,
    new Set(),
    { readableToolCards: true }
  );

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  settings.autoExpandImageViews = true;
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
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  useTurnCollapseStore.setState({ byConversation: {}, toolRowsByConversation: {}, recent: [] });
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  settings.autoExpandImageViews = true;
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = (rows: TimelineItem[] = items, secretarySession = false) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items: rows,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
        conversationId: 'c1',
        secretarySession,
      })
    )
  );

const imgs = () => container.querySelectorAll('img').length;
const placeholders = () =>
  container.querySelectorAll('[data-enso="image-view-placeholder"]').length;
const toggleAll = () =>
  container.querySelector('[data-enso="image-view-toggle-all"]') as HTMLButtonElement | null;

describe('MessageTimeline 全部收起 / 全部展开 image_view 结果图', () => {
  it('默认自动展开时显示「全部收起」，点击全部收起/全部展开并写回覆盖', async () => {
    expect(rowIds).toHaveLength(2);
    await render();
    expect(imgs()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Collapse all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Expand all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({
      [rowIds[0] ?? '']: true,
      [rowIds[1] ?? '']: true,
    });

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toBeUndefined();
  });

  it('关闭自动展开后默认全部收起为占位，按钮初始是「全部展开」', async () => {
    settings.autoExpandImageViews = false;
    await render();
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Expand all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toEqual({
      [rowIds[0] ?? '']: false,
      [rowIds[1] ?? '']: false,
    });

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(2);
    expect(toggleAll()?.textContent).toContain('Expand all images');
    expect(useTurnCollapseStore.getState().toolRowsByConversation.c1).toBeUndefined();
  });

  it('秘书会话：连续 image_view 并成卡片组时、「全部展开」要打开组内每张图，再点全部收起', async () => {
    settings.autoExpandImageViews = false;
    await render(foldedSecretary(false), true);
    expect(imgs()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Expand all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(2);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Expand all images');
  });

  it('秘书会话：失败与成功 image_view 并组时，成功那张默认也收成占位并可全部展开', async () => {
    settings.autoExpandImageViews = false;
    await render(foldedSecretary(true), true);
    expect(imgs()).toBe(0);
    expect(placeholders()).toBe(1);
    expect(toggleAll()?.textContent).toContain('Expand all images');

    await act(async () => toggleAll()?.click());
    expect(imgs()).toBe(1);
    expect(placeholders()).toBe(0);
    expect(toggleAll()?.textContent).toContain('Collapse all images');
  });
});
