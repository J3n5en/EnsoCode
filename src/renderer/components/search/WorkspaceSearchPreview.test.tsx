// @vitest-environment jsdom
import { act, createElement, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/lib/time', () => ({ formatRelativeTime: () => '1m ago' }));
vi.mock('@/components/settings/settingsCategories', () => ({ settingsEntryPath: () => '' }));
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/components/ui/kbd', () => ({
  Kbd: ({ children }: { children?: ReactNode }) => createElement('kbd', null, children),
}));
vi.mock('@/components/chat/thinkingCollapse', () => ({
  ThinkingCollapseProvider: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}));
vi.mock('@/components/chat/TimelineRow', () => ({
  TimelineRow: ({
    item,
    onToggleGroup,
  }: {
    item: { kind: string; key: string; text?: string; name?: string; expanded?: boolean };
    onToggleGroup?: (key: string) => void;
  }) => {
    const [localOpen, setLocalOpen] = useState(false);
    return createElement(
      'div',
      {
        'data-timeline-kind': item.kind,
        'data-timeline-key': item.key,
        'data-local-open': localOpen ? 'true' : 'false',
        'data-group-expanded': item.expanded ? 'true' : 'false',
      },
      createElement(
        'button',
        {
          type: 'button',
          'data-toggle-local': item.key,
          onClick: () => setLocalOpen((v) => !v),
        },
        item.text ?? item.name ?? item.kind
      ),
      item.kind === 'tool-group' && onToggleGroup
        ? createElement('button', {
            type: 'button',
            'data-toggle-group': item.key,
            onClick: () => onToggleGroup(item.key),
          })
        : null
    );
  },
}));

import {
  sliceTimelineForPreview,
  WorkspaceSearchPreview,
  type WorkspaceSearchPreviewTarget,
} from './WorkspaceSearchPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('WorkspaceSearchPreview', () => {
  let container: HTMLDivElement;
  let root: Root;
  const readParentHistoryTail = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    readParentHistoryTail.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        agent: {
          readParentHistoryTail,
        },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('冷会话 messages 为空时自动拉取历史尾窗并用 TimelineRow 渲染', async () => {
    readParentHistoryTail.mockResolvedValue({
      ok: true,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '帮我看一下搜索预览' }],
          timestamp: 100,
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '已接入真实时间线组件' }],
          timestamp: 200,
        },
      ],
    });

    const target: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-cold-1',
      hit: {
        conversationId: 'cold-1',
        projectId: 'p1',
        title: '冷会话标题',
        field: 'title',
        snippet: '',
      },
      projectName: 'enso-code',
      messages: [],
      onOpen: vi.fn(),
    };

    act(() => {
      root.render(createElement(WorkspaceSearchPreview, { target, query: '' }));
    });

    expect(container.textContent).toContain('Loading…');

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    expect(readParentHistoryTail).toHaveBeenCalledWith('cold-1');
    expect(container.textContent).toContain('帮我看一下搜索预览');
    expect(container.textContent).toContain('已接入真实时间线组件');
    expect(container.textContent).not.toContain('No preview snippet available');
  });

  it('热会话包含 toolCall/toolResult 时经 buildTimeline 折叠而非裸露 toolResult', () => {
    const target: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-hot-1',
      hit: {
        conversationId: 'hot-1',
        projectId: 'p1',
        title: '带工具调用的会话',
        field: 'title',
        snippet: '',
      },
      projectName: 'enso-code',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '读一下配置' }],
          timestamp: 100,
        },
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'a.ts' } }],
          timestamp: 150,
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'read',
          content: [{ type: 'text', text: 'RAW_TOOL_RESULT_JSON_NOISE' }],
          timestamp: 160,
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '配置检查完成' }],
          timestamp: 200,
        },
      ],
      onOpen: vi.fn(),
    };

    act(() => {
      root.render(createElement(WorkspaceSearchPreview, { target, query: '' }));
    });

    expect(readParentHistoryTail).not.toHaveBeenCalled();
    expect(container.textContent).toContain('读一下配置');
    expect(container.textContent).toContain('配置检查完成');
    expect(container.textContent).not.toContain('RAW_TOOL_RESULT_JSON_NOISE');
  });

  it('sliceTimelineForPreview 有查询时截取命中上下文，无查询时取尾部', () => {
    const items = Array.from({ length: 24 }, (_, idx) => ({
      kind: 'text' as const,
      key: `k-${idx}`,
      text: idx === 5 ? 'special needle here' : `msg ${idx}`,
      streaming: false,
    }));
    const matched = sliceTimelineForPreview(items, 'needle');
    expect(matched.some((item) => item.key === 'k-5')).toBe(true);
    expect(matched.length).toBeLessThanOrEqual(11);

    const tail = sliceTimelineForPreview(items, '');
    expect(tail).toHaveLength(16);
    expect(tail.at(-1)?.key).toBe('k-23');
  });

  it('sliceTimelineForPreview 覆盖空/单条边界、tool summary/error 搜索与多词全命中优先', () => {
    expect(sliceTimelineForPreview([], '')).toEqual([]);
    expect(sliceTimelineForPreview([], 'needle')).toEqual([]);

    const single = [{ kind: 'text' as const, key: '0', text: 'only one', streaming: false }];
    expect(sliceTimelineForPreview(single, '')).toEqual(single);

    const longItems = [
      ...Array.from({ length: 18 }, (_, idx) => ({
        kind: 'text' as const,
        key: `t-${idx}`,
        text: idx === 2 ? 'alpha only' : idx === 12 ? 'alpha and beta together' : `msg ${idx}`,
        streaming: false,
      })),
      {
        kind: 'tool' as const,
        key: 'tool-18',
        name: 'read',
        summary: 'src/special/target-config.ts',
        output: 'ok',
        state: 'ok' as const,
        edits: null,
        writeContent: null,
        todos: null,
        durationMs: 5,
        agentMeta: null,
      },
    ];
    const both = sliceTimelineForPreview(longItems, 'alpha beta');
    expect(both.some((item) => item.key === 't-12')).toBe(true);
    expect(both.some((item) => item.key === 't-2')).toBe(false);

    const byToolSummary = sliceTimelineForPreview(longItems, 'target-config.ts');
    expect(byToolSummary.some((item) => item.key === 'tool-18')).toBe(true);
  });

  it('readParentHistoryTail 失败后不污染缓存，切走再切回可重试成功', async () => {
    readParentHistoryTail
      .mockRejectedValueOnce(new Error('transient ipc failure'))
      .mockResolvedValueOnce({ ok: false, code: 'unavailable', error: 'busy' })
      .mockResolvedValueOnce({
        ok: true,
        messages: [
          { role: 'user', content: [{ type: 'text', text: '重试后的历史' }], timestamp: 10 },
        ],
      });

    const coldA: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-cold-a',
      hit: { conversationId: 'cold-a', projectId: 'p1', title: 'A', field: 'title', snippet: '' },
      projectName: 'enso',
      messages: [],
      onOpen: vi.fn(),
    };
    const hotB: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-hot-b',
      hit: { conversationId: 'hot-b', projectId: 'p1', title: 'B', field: 'title', snippet: '' },
      projectName: 'enso',
      messages: [{ role: 'user', content: [{ type: 'text', text: '热会话 B' }], timestamp: 20 }],
      onOpen: vi.fn(),
    };

    act(() => root.render(createElement(WorkspaceSearchPreview, { target: coldA, query: '' })));
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('No preview snippet available');

    act(() => root.render(createElement(WorkspaceSearchPreview, { target: hotB, query: '' })));
    act(() => root.render(createElement(WorkspaceSearchPreview, { target: coldA, query: '' })));
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(readParentHistoryTail).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('No preview snippet available');

    act(() => root.render(createElement(WorkspaceSearchPreview, { target: hotB, query: '' })));
    act(() => root.render(createElement(WorkspaceSearchPreview, { target: coldA, query: '' })));
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(readParentHistoryTail).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('重试后的历史');
  });

  it('50ms 防抖内快速切换不请求中间会话，在途请求切回时不重复发 IPC，卸载后回包安全无报错', async () => {
    let resolveFirst!: (value: unknown) => void;
    readParentHistoryTail.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        })
    );
    const targetOf = (id: string): WorkspaceSearchPreviewTarget => ({
      kind: 'conversation',
      key: `recent-${id}`,
      hit: { conversationId: id, projectId: 'p1', title: id, field: 'title', snippet: '' },
      projectName: 'enso',
      messages: [],
      onOpen: vi.fn(),
    });

    // 50ms 内从 c1 切到 c2：c1 被防抖取消
    act(() =>
      root.render(createElement(WorkspaceSearchPreview, { target: targetOf('c1'), query: '' }))
    );
    act(() => {
      vi.advanceTimersByTime(20);
    });
    act(() =>
      root.render(createElement(WorkspaceSearchPreview, { target: targetOf('c2'), query: '' }))
    );
    act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(readParentHistoryTail).toHaveBeenCalledTimes(1);
    expect(readParentHistoryTail).toHaveBeenCalledWith('c2');

    // c2 在途时切到 c3（未满 50ms）又切回 c2：复用在途请求，不再发第二次 c2 IPC
    act(() =>
      root.render(createElement(WorkspaceSearchPreview, { target: targetOf('c3'), query: '' }))
    );
    act(() => {
      vi.advanceTimersByTime(10);
    });
    act(() =>
      root.render(createElement(WorkspaceSearchPreview, { target: targetOf('c2'), query: '' }))
    );
    act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(readParentHistoryTail).toHaveBeenCalledTimes(1);

    // 卸载后再回包不会抛出状态更新异常
    act(() => root.unmount());
    await act(async () => {
      resolveFirst({
        ok: true,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'late' }], timestamp: 1 }],
      });
      await Promise.resolve();
    });
    root = createRoot(container);
  });

  it('冷换代会话仅返回 priorGenerations 时仍能渲染上一代时间线', async () => {
    readParentHistoryTail.mockResolvedValue({
      ok: true,
      messages: [],
      baseIndex: 0,
      priorGenerations: {
        pages: [
          { role: 'user', content: [{ type: 'text', text: '上一代历史消息' }], timestamp: 90 },
          { role: 'assistant', content: [{ type: 'text', text: '上一代回复' }], timestamp: 95 },
          { kind: 'generation', at: 100, generationIndex: 1 },
        ],
        cursor: null,
      },
    });

    const target: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-rot-1',
      hit: {
        conversationId: 'rot-1',
        projectId: 'p1',
        title: '换代会话',
        field: 'title',
        snippet: '',
      },
      projectName: 'enso',
      messages: [],
      onOpen: vi.fn(),
    };
    act(() => root.render(createElement(WorkspaceSearchPreview, { target, query: '' })));
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('上一代历史消息');
    expect(container.textContent).toContain('上一代回复');
    expect(container.textContent).not.toContain('No preview snippet available');
  });

  it('冷支线提问仅展示分叉后的自身消息，不泄露父会话历史', async () => {
    readParentHistoryTail.mockResolvedValue({
      ok: true,
      baseIndex: 0,
      customEntries: [{ kind: 'side-question-boundary', inheritedMessageCount: 2, at: 150 }],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'PARENT_SECRET_HISTORY' }],
          timestamp: 100,
        },
        { role: 'assistant', content: [{ type: 'text', text: 'PARENT_REPLY' }], timestamp: 110 },
        {
          role: 'user',
          content: [{ type: 'text', text: '<role>\nsys\n</role>\n\n支线自己的问题' }],
          timestamp: 200,
        },
      ],
    });

    const target: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'conv-sq-1-body',
      hit: {
        conversationId: 'sq-1',
        projectId: 'p1',
        title: '支线问题',
        field: 'body',
        snippet: '支线自己的问题',
        sideQuestionParentId: 'parent-1',
      },
      projectName: 'enso',
      messages: [],
      onOpen: vi.fn(),
    };
    act(() => root.render(createElement(WorkspaceSearchPreview, { target, query: '支线' })));
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('支线自己的问题');
    expect(container.textContent).not.toContain('PARENT_SECRET_HISTORY');
    expect(container.textContent).not.toContain('<role>');
  });

  it('切换不同会话时重置时间线行内展开态，不跨会话串态', () => {
    const targetA: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-a',
      hit: { conversationId: 'conv-a', projectId: 'p1', title: 'A', field: 'title', snippet: '' },
      projectName: 'enso',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'A msg' }], timestamp: 10 }],
      onOpen: vi.fn(),
    };
    const targetB: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-b',
      hit: { conversationId: 'conv-b', projectId: 'p1', title: 'B', field: 'title', snippet: '' },
      projectName: 'enso',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'B msg' }], timestamp: 20 }],
      onOpen: vi.fn(),
    };

    act(() => root.render(createElement(WorkspaceSearchPreview, { target: targetA, query: '' })));
    const btnA = container.querySelector('[data-toggle-local="0"]') as HTMLButtonElement;
    act(() => btnA.click());
    expect(
      container.querySelector('[data-timeline-key="0"]')?.getAttribute('data-local-open')
    ).toBe('true');

    act(() => root.render(createElement(WorkspaceSearchPreview, { target: targetB, query: '' })));
    expect(
      container.querySelector('[data-timeline-key="0"]')?.getAttribute('data-local-open')
    ).toBe('false');
  });

  it('搜索正文命中在尾窗之外时保留高亮命中摘录而不被无关尾部淹没', async () => {
    readParentHistoryTail.mockResolvedValue({
      ok: true,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '无关的最新闲聊' }], timestamp: 500 },
        { role: 'assistant', content: [{ type: 'text', text: '好的没问题' }], timestamp: 510 },
      ],
    });

    const target: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'conv-old-body',
      hit: {
        conversationId: 'old-1',
        projectId: 'p1',
        title: '长历史会话',
        field: 'body',
        snippet: '这里讨论了 ancient_needle_token 故障',
        nearby: ['前一句', '这里讨论了 ancient_needle_token 故障'],
      },
      projectName: 'enso',
      messages: [],
      onOpen: vi.fn(),
    };
    act(() =>
      root.render(createElement(WorkspaceSearchPreview, { target, query: 'ancient_needle_token' }))
    );
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('ancient_needle_token');
    const marks = [...container.querySelectorAll('mark')].map((node) => node.textContent);
    expect(marks).toEqual(['ancient', 'needle', 'token']);
    // 尾窗本身也仍保留
    expect(container.textContent).toContain('无关的最新闲聊');
  });

  it('已完成轮次的连续工具调用与聊天视图一致折成 tool-group 且支持点击展开', () => {
    const target: WorkspaceSearchPreviewTarget = {
      kind: 'conversation',
      key: 'recent-tools',
      hit: {
        conversationId: 'hot-tools',
        projectId: 'p1',
        title: '工具折叠',
        field: 'title',
        snippet: '',
      },
      projectName: 'enso',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '查一下代码' }], timestamp: 100 },
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'a.ts' } },
            { type: 'toolCall', id: 'tc-2', name: 'read', arguments: { path: 'b.ts' } },
          ],
          timestamp: 110,
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'read',
          content: [{ type: 'text', text: 'A' }],
          timestamp: 120,
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-2',
          toolName: 'read',
          content: [{ type: 'text', text: 'B' }],
          timestamp: 130,
        },
        { role: 'assistant', content: [{ type: 'text', text: '检查完了' }], timestamp: 200 },
      ],
      onOpen: vi.fn(),
    };

    act(() => root.render(createElement(WorkspaceSearchPreview, { target, query: '' })));
    const groupRow = container.querySelector('[data-timeline-kind="tool-group"]');
    expect(groupRow).not.toBeNull();
    const toggleBtn = container.querySelector('[data-toggle-group]') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 400 });
    scroller.scrollTop = 120;
    act(() => toggleBtn.click());
    expect(
      container
        .querySelector('[data-timeline-kind="tool-group"]')
        ?.getAttribute('data-group-expanded')
    ).toBe('true');
    expect(scroller.scrollTop).toBe(120);
  });
});
