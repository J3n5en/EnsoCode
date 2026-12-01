import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  MemoryCaptureResult,
  MemoryReadResult,
  MemorySearchResults,
  MemoryWriteResult,
  SessionSearchResults,
} from './MemorySearchResults';
import type { MemoryCaptureView, MemorySearchHit } from './memorySearchHits';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => `[${key}]` }) }));

const render = (hits: MemorySearchHit[]): string =>
  renderToStaticMarkup(createElement(MemorySearchResults, { hits }));

const hit = (over: Partial<MemorySearchHit> = {}): MemorySearchHit => ({
  id: 'm1',
  title: 'RTK 采用官方 prebuilt',
  content: '随应用分发，默认开启',
  unitType: 'decision',
  space: 'project',
  relevance: 0.6112,
  ...over,
});

describe('MemorySearchResults', () => {
  it('每条命中展示标题、类型、空间、原始相关度与正文，默认折叠', () => {
    const html = render([
      hit(),
      hit({ id: 'm2', title: '全局偏好', space: 'global', relevance: -0.05 }),
    ]);

    expect(html).toContain('RTK 采用官方 prebuilt');
    expect(html).toContain('随应用分发，默认开启');
    expect(html).toContain('decision');
    expect(html).toContain('[Project]');
    expect(html).toContain('[Global]');
    expect(html).toContain('0.61');
    expect(html).toContain('-0.05');
    expect(html).toContain('[Semantic similarity]');
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('line-clamp-2');
    expect(html).not.toContain('spaceId');
  });

  it('可选元数据缺失时不渲染空徽标；没有原始相关度就不显示数字', () => {
    const html = render([hit({ unitType: null, space: null, relevance: null })]);

    expect(html).not.toContain('[Project]');
    expect(html).not.toContain('[Global]');
    expect(html).not.toContain('decision');
    expect(html).not.toContain('tabular-nums');
  });

  it('空结果显示无匹配提示，而不是空白卡片', () => {
    expect(render([])).toContain('[No results]');
  });
});

describe('MemoryCaptureResult', () => {
  const renderCapture = (view: MemoryCaptureView): string =>
    renderToStaticMarkup(createElement(MemoryCaptureResult, { view }));

  it('写入成功：这一条默认展开，不用再点一次', () => {
    const html = renderCapture({
      written: true,
      deduplicated: false,
      memory: hit({ relevance: null }),
    });

    expect(html).toContain('RTK 采用官方 prebuilt');
    expect(html).toContain('随应用分发，默认开启');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('line-clamp-2');
    expect(html).not.toContain('already exist');
  });

  it('内容与已有记忆完全相同时注明没有重复写入', () => {
    const html = renderCapture({ written: true, deduplicated: true, memory: hit() });

    expect(html).toContain('[Identical memory already exists, nothing new was written]');
  });

  it('未写入：说明原因，并列出挡住它的相似记忆（默认折叠）', () => {
    const html = renderCapture({ written: false, candidates: [hit(), hit({ id: 'm2' })] });

    expect(html).toContain('[Similar memories already exist, nothing was written]');
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(html).not.toContain('aria-expanded="true"');
  });
});

describe('Memory v2 result components', () => {
  it('MemoryReadResult 渲染专题标题、路径、关键词与正文，以及未找到状态', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryReadResult, {
        view: {
          found: true,
          id: 'proj:p1/decisions/v2.md',
          path: 'decisions/v2.md',
          title: 'Memory v2 决策',
          abstract: 'Markdown + FTS5',
          content: '## 方案\n\n采用本地 **Markdown** 目录与 `FTS5`。',
          category: 'decisions',
          space: 'project',
          keywords: ['Markdown', 'FTS5'],
          source: 'user_stated',
          updatedAt: null,
          truncated: true,
          totalChars: 12000,
        },
      })
    );
    expect(html).toContain('Memory v2 决策');
    expect(html).toContain('decisions/v2.md');
    expect(html).toContain('#FTS5');
    expect(html).toContain('[Truncated]');
    // 原文字数提示走 i18n，中文界面不出现硬编码英文 "chars"
    expect(html).toContain('title="[{{count}} chars]"');
    expect(html).not.toContain('12000 chars');
    expect(html).toContain('<h2');
    expect(html).toContain('方案');
    expect(html).toContain('<strong>Markdown</strong>');
    expect(html).toContain('<code');
    expect(html).not.toContain('## 方案');

    const missing = renderToStaticMarkup(
      createElement(MemoryReadResult, { view: { found: false, path: 'decisions/missing.md' } })
    );
    expect(missing).toContain('[Memory not found]');
    expect(missing).toContain('decisions/missing.md');
  });

  it('MemoryWriteResult 区分新增、覆写与 Tombstone 删除', () => {
    const created = renderToStaticMarkup(
      createElement(MemoryWriteResult, {
        view: {
          status: 'created',
          id: 'global/profile.md',
          path: 'profile.md',
          title: '沟通偏好',
          content: '简洁中文回复。',
          category: 'profile',
          space: 'global',
        },
      })
    );
    expect(created).toContain('[Created memory]');
    expect(created).toContain('简洁中文回复。');

    const deleted = renderToStaticMarkup(
      createElement(MemoryWriteResult, {
        view: {
          status: 'deleted',
          path: 'preferences/old.md',
          space: 'global',
          snapshotInvalidated: true,
        },
      })
    );
    expect(deleted).toContain('[Forgotten (tombstone written)]');
    expect(deleted).toContain('preferences/old.md');
  });

  it('SessionSearchResults 渲染 L2 原始历史片段与空态', () => {
    const html = renderToStaticMarkup(
      createElement(SessionSearchResults, {
        hits: [
          {
            sessionId: 'sess-abcdef123456',
            projectId: 'p1',
            role: 'user',
            snippet: '上次打包报错详情',
            timestamp: '2026-11-29T10:00:00.000Z',
          },
        ],
      })
    );
    expect(html).toContain('[User]');
    expect(html).toContain('sess-abcdef1');
    expect(html).toContain('上次打包报错详情');
    expect(renderToStaticMarkup(createElement(SessionSearchResults, { hits: [] }))).toContain(
      '[No results]'
    );
  });
});
