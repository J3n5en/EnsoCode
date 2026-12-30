// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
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
  TimelineRow: ({ item }: { item: { kind: string; text?: string; name?: string } }) =>
    createElement('div', { 'data-timeline-kind': item.kind }, item.text ?? item.name ?? item.kind),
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
});
