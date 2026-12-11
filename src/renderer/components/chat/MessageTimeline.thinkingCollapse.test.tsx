import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { MessageTimeline } from './MessageTimeline';

const settings = { autoCollapseTurns: true, expandLiveReasoning: true };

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
// 不做分组与轮次折叠：被手动收起的轮次才隐藏回复行，其余原样
vi.mock('./useFoldedTimeline', () => ({
  useFoldedTimeline: (
    rows: TimelineItem[],
    _running: boolean,
    _groups: unknown,
    options: { turnOverrides: ReadonlyMap<string, boolean> }
  ) => {
    const out: TimelineItem[] = [];
    let hidden = false;
    for (const row of rows) {
      if (row.kind === 'user') {
        hidden = options.turnOverrides.get(row.key) === true;
        out.push(hidden ? { ...row, collapsed: true } : row);
      } else if (!hidden) out.push(row);
    }
    return out;
  },
}));

const THINK_1 = '第一轮：先读配置';
const THINK_2 = '第二轮：再查日志';

const messages: ProjectedMessage[] = [
  { role: 'user', content: [{ type: 'text', text: '问题一' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: THINK_1 },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls -la' } },
    ],
    stopReason: 'toolUse',
  },
  {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'bash',
    isError: false,
    content: [{ type: 'text', text: 'README.md' }],
  },
  { role: 'assistant', content: [{ type: 'text', text: '回答一' }], stopReason: 'stop' },
  { role: 'user', content: [{ type: 'text', text: '问题二' }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: THINK_2 },
      { type: 'text', text: '回答二' },
    ],
    stopReason: 'stop',
  },
] as unknown as ProjectedMessage[];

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
  // 展开的工具卡片用它判断是否还在视口里
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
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

const items = buildTimeline(messages, false);
const keyOf = (kind: TimelineItem['kind']) =>
  items.filter((item) => item.kind === kind).map((item) => item.key);
const row = (key: string) => container.querySelector(`[data-nav-key="${key}"]`);
const thinkingHeads = () =>
  [...container.querySelectorAll('[data-enso="thinking"] > button')] as HTMLButtonElement[];
const turnFooters = () => container.querySelectorAll('[data-enso="turn-collapse"]').length;

describe('MessageTimeline 收起全部思考过程', () => {
  it('只收起所有思考块；轮次与工具卡片保持原样', async () => {
    expect(keyOf('thinking')).toHaveLength(2);
    expect(keyOf('text')).toHaveLength(2);
    const [toolKey] = keyOf('tool');
    expect(toolKey).toBeDefined();

    await act(async () =>
      root.render(
        createElement(MessageTimeline, {
          items,
          busy: false,
          running: false,
          emptyTitle: 'Project',
          virtualize: false,
        })
      )
    );
    expect(thinkingHeads()).toHaveLength(2);
    for (const head of thinkingHeads()) await act(async () => head.click());
    // 工具卡片也手动展开，确认「收起全部」不会顺带收起它
    const toolHead = row(toolKey)?.querySelector('button') as HTMLButtonElement | null;
    await act(async () => toolHead?.click());
    expect(row(toolKey)?.textContent).toContain('README.md');
    expect(container.textContent).toContain(THINK_1);
    expect(container.textContent).toContain(THINK_2);
    const footersBefore = turnFooters();
    expect(footersBefore).toBeGreaterThan(0);
    const toolBefore = row(toolKey)?.outerHTML;
    expect(toolBefore).toBeDefined();

    const all = container.querySelector(
      '[data-enso="thinking-collapse-all"]'
    ) as HTMLButtonElement | null;
    expect(all).not.toBe(null);
    await act(async () => all?.click());

    expect(container.textContent).not.toContain(THINK_1);
    expect(container.textContent).not.toContain(THINK_2);
    expect(container.querySelector('[data-enso="thinking-collapse"]')).toBe(null);
    for (const key of keyOf('text')) expect(row(key)).not.toBe(null);
    expect(container.textContent).toContain('回答一');
    expect(container.textContent).toContain('回答二');
    expect(turnFooters()).toBe(footersBefore);
    expect(row(toolKey)?.outerHTML).toBe(toolBefore);
  });
});

const renderRows = (rows: TimelineItem[]) =>
  act(async () =>
    root.render(
      createElement(MessageTimeline, {
        items: rows,
        busy: false,
        running: false,
        emptyTitle: 'Project',
        virtualize: false,
      })
    )
  );

const headOf = (key: string) =>
  container.querySelector(`[data-nav-key="${key}"] [data-enso="thinking"] > button`) as
    | HTMLButtonElement
    | null;

/** 滚出渲染范围时 Virtuoso 直接卸掉这一行，滚回来才重新挂载：行重建只有这一步 */
const scrolledAway = (rows: TimelineItem[], key: string) =>
  rows.filter((item) => item.key !== key);

describe('思考块展开态跟着块身份走，虚拟化重建不丢', () => {
  it('手动展开后滚出渲染范围再滚回，仍保持展开', async () => {
    const [thinkKey] = keyOf('thinking');
    expect(thinkKey).toBeDefined();
    await renderRows(items);
    await act(async () => headOf(thinkKey)?.click());
    expect(container.textContent).toContain(THINK_1);

    await renderRows(scrolledAway(items, thinkKey));
    expect(container.textContent).not.toContain(THINK_1);
    await renderRows(items);
    expect(container.textContent).toContain(THINK_1);
  });

  it('收起全部优先于个体状态：批量收起后滚出滚回不会被残留展开态翻回去', async () => {
    const [thinkKey, otherKey] = keyOf('thinking');
    await renderRows(items);
    for (const key of [thinkKey, otherKey]) await act(async () => headOf(key)?.click());
    expect(container.textContent).toContain(THINK_1);
    expect(container.textContent).toContain(THINK_2);

    const all = container.querySelector(
      '[data-enso="thinking-collapse-all"]'
    ) as HTMLButtonElement | null;
    await act(async () => all?.click());
    expect(container.textContent).not.toContain(THINK_1);
    expect(container.textContent).not.toContain(THINK_2);

    await renderRows(scrolledAway(items, thinkKey));
    await renderRows(items);
    expect(container.textContent).not.toContain(THINK_1);

    // 批量之后用户重新手动展开：以新的手动状态为准，滚出滚回也保持
    await act(async () => headOf(thinkKey)?.click());
    expect(container.textContent).toContain(THINK_1);
    await renderRows(scrolledAway(items, thinkKey));
    await renderRows(items);
    expect(container.textContent).toContain(THINK_1);
  });
});
