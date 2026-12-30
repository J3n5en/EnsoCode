// @vitest-environment jsdom
import {
  formatArtifactProceedMessage,
  formatArtifactReviewMessage,
  parseArtifactUserMessage,
} from '@shared/artifacts';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, foldTimeline } from '@/stores/sessions/timeline';
import { InlineArtifactReviewCard, MarkdownCarousel } from './ArtifactChatCards';

vi.mock('@/lib/sidePanelDock', () => ({
  openSidePanelArtifact: vi.fn(),
  openSidePanelBrowserUrl: vi.fn(),
}));
vi.mock('@/hooks/useColorScheme', () => ({ useColorScheme: () => 'light' }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    locale: 'en',
    t: (key: string, params?: Record<string, string | number>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k) => String(params[k] ?? '')) : key,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Artifact 聊天审阅气泡、Carousel 与 timeline 投影', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('InlineArtifactReviewCard 渲染 proceed 与多条审阅评论并支持展开全部', () => {
    const proceedText = formatArtifactProceedMessage({
      relPath: 'plan.md',
      title: 'Implementation Plan',
    });
    const parsedProceed = parseArtifactUserMessage(proceedText);
    expect(parsedProceed).not.toBeNull();
    if (!parsedProceed) return;

    act(() => {
      root.render(
        createElement(InlineArtifactReviewCard, { parsed: parsedProceed, conversationId: 'conv-1' })
      );
    });
    const proceedEl = host.querySelector('[data-testid="inline-artifact-proceed"]');
    expect(proceedEl?.textContent).toContain('Implementation Plan');

    const now = Date.now();
    const reviewText = formatArtifactReviewMessage({
      relPath: 'dashboard.html',
      title: 'Sales Dashboard',
      approvalStatus: 'changes_requested',
      note: 'Overall looks close',
      threads: [
        {
          id: 't1',
          relPath: 'dashboard.html',
          status: 'waiting',
          version: 1,
          selection: {
            kind: 'html_element',
            selector: 'header',
            tagName: 'header',
            sourceLine: 10,
            quote: 'Title',
          },
          replies: [{ id: 'm1', author: 'user', body: 'Make title larger', createdAt: now }],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 't2',
          relPath: 'dashboard.html',
          status: 'waiting',
          version: 1,
          selection: { kind: 'full_file' },
          replies: [{ id: 'm2', author: 'user', body: 'Fix spacing', createdAt: now }],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 't3',
          relPath: 'dashboard.html',
          status: 'waiting',
          version: 1,
          selection: { kind: 'full_file' },
          replies: [{ id: 'm3', author: 'user', body: 'Add legend', createdAt: now }],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 't4',
          relPath: 'dashboard.html',
          status: 'waiting',
          version: 1,
          selection: { kind: 'full_file' },
          replies: [{ id: 'm4', author: 'user', body: 'Fourth hidden comment', createdAt: now }],
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const parsedReview = parseArtifactUserMessage(reviewText);
    expect(parsedReview?.kind).toBe('review');
    if (!parsedReview) return;

    act(() => {
      root.render(
        createElement(InlineArtifactReviewCard, { parsed: parsedReview, conversationId: 'conv-1' })
      );
    });
    const card = host.querySelector('[data-testid="inline-artifact-comment-card"]');
    expect(card?.textContent).toContain('Sales Dashboard');
    expect(card?.textContent).toContain('Make title larger');
    expect(card?.textContent).not.toContain('Fourth hidden comment');

    const expandBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('View all')
    );
    expect(expandBtn).toBeTruthy();
    act(() => expandBtn?.click());
    expect(card?.textContent).toContain('Fourth hidden comment');
  });

  it('MarkdownCarousel 支持翻页与边界禁用', () => {
    act(() => {
      root.render(
        createElement(MarkdownCarousel, {
          slides: ['Slide Alpha', 'Slide Beta', 'Slide Gamma'],
          renderSlide: (slide: string) => createElement('div', null, slide),
        })
      );
    });
    expect(host.textContent).toContain('Slide Alpha');
    expect(host.textContent).toContain('1 / 3');

    const prev = host.querySelector('button[title="Previous slide"]') as HTMLButtonElement;
    const next = host.querySelector('button[title="Next slide"]') as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    act(() => next.click());
    expect(host.textContent).toContain('Slide Beta');
    expect(host.textContent).toContain('2 / 3');

    act(() => next.click());
    expect(host.textContent).toContain('Slide Gamma');
    expect(next.disabled).toBe(true);
  });

  it('buildTimeline 为用户可见的 artifact 写入调用提取 artifactCard，隐藏 scratch 内部文件', () => {
    const items = buildTimeline(
      [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Generate report' }],
          timestamp: 1000,
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'c1',
              name: 'artifact',
              arguments: {
                action: 'create',
                path: 'report.md',
                title: 'Weekly Report',
                summary: 'Key metrics',
              },
            },
            {
              type: 'toolCall',
              id: 'c2',
              name: 'artifact',
              arguments: {
                action: 'create',
                path: 'scratch/tmp.py',
                userFacing: false,
              },
            },
            {
              type: 'toolCall',
              id: 'c3',
              name: 'artifact',
              arguments: {
                action: 'read_comments',
                path: 'report.md',
              },
            },
            {
              type: 'toolCall',
              id: 'c4',
              name: 'artifact',
              arguments: {
                action: 'url',
                url: 'https://example.com',
                title: 'Docs',
              },
            },
          ],
          timestamp: 2000,
        },
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'artifact',
          content: [{ type: 'text', text: 'Created report.md' }],
          isError: false,
          timestamp: 2100,
        },
        {
          role: 'toolResult',
          toolCallId: 'c2',
          toolName: 'artifact',
          content: [{ type: 'text', text: 'Created scratch/tmp.py' }],
          isError: false,
          timestamp: 2200,
        },
        {
          role: 'toolResult',
          toolCallId: 'c3',
          toolName: 'artifact',
          content: [{ type: 'text', text: 'No comments' }],
          isError: false,
          timestamp: 2300,
        },
        {
          role: 'toolResult',
          toolCallId: 'c4',
          toolName: 'artifact',
          content: [{ type: 'text', text: 'Saved bookmark' }],
          isError: false,
          timestamp: 2400,
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done.' }],
          timestamp: 3000,
        },
      ],
      false
    );
    const toolItems = items.filter((item) => item.kind === 'tool');
    expect(toolItems).toHaveLength(4);
    expect(toolItems[0].artifactCard).toEqual({
      action: 'create',
      path: 'report.md',
      title: 'Weekly Report',
      summary: 'Key metrics',
    });
    expect(toolItems[1].artifactCard).toBeUndefined();
    expect(toolItems[2].artifactCard).toBeUndefined();
    expect(toolItems[3].artifactCard).toEqual({
      action: 'url',
      path: 'Docs.url.json',
      title: 'Docs',
    });

    // 完成后 foldTimeline 时，用户可见的 artifactCard 保持在 activity 组外展示，内部调用正常折叠
    const folded = foldTimeline(items, false, new Set(), {
      compact: true,
      collapseCompletedActivity: true,
    });
    const topLevelArtifactPaths = folded
      .filter((item) => item.kind === 'tool' && item.artifactCard)
      .map((item) => (item.kind === 'tool' ? item.artifactCard?.path : undefined));
    expect(topLevelArtifactPaths).toEqual(['report.md', 'Docs.url.json']);
    // scratch 内部写入与 read_comments 仍被折叠进 activity/tool-group，不直接摊在顶层
    const leakedInternal = folded.filter(
      (item) => item.kind === 'tool' && !item.artifactCard && item.name === 'artifact'
    );
    expect(leakedInternal).toHaveLength(0);
    expect(folded.some((item) => item.kind === 'tool-group' && Boolean(item.activity))).toBe(true);
  });

  it('buildTimeline 归一化 artifactCard.path 并丢弃非法穿越路径', () => {
    const items = buildTimeline(
      [
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'norm1',
              name: 'artifact',
              arguments: {
                action: 'create',
                path: 'charts\\\\perf.html',
                title: 'Perf',
              },
            },
            {
              type: 'toolCall',
              id: 'bad1',
              name: 'artifact',
              arguments: {
                action: 'create',
                path: '../escape.md',
                title: 'Bad',
              },
            },
          ],
          timestamp: 1000,
        },
      ],
      false
    );
    const tools = items.filter((item) => item.kind === 'tool');
    expect(tools[0]?.artifactCard?.path).toBe('charts/perf.html');
    expect(tools[1]?.artifactCard).toBeUndefined();
  });
});
