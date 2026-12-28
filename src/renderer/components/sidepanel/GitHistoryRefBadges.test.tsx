import type { GitGraphReference, GitGraphRefs, GitHistoryRef } from '@shared/types/git';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GitHistoryRefBadges } from './GitHistoryRefBadges';

vi.mock('@/i18n', async () => {
  const { translate } = await import('@shared/i18n');
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) => translate('en', key, params),
    }),
  };
});

const render = (props: {
  refs?: GitHistoryRef[];
  references?: GitGraphReference[];
  graphRefs?: GitGraphRefs;
  rowWidth?: number;
}) => renderToStaticMarkup(createElement(GitHistoryRefBadges, props));

const classOf = (html: string, kind: string) =>
  new RegExp(`<span[^>]*data-git-ref="${kind}"[^>]*class="([^"]*)"`).exec(html)?.[1] ?? '';
const badgeLabels = (html: string) =>
  [...html.matchAll(/<span[^>]*role="img"[^>]*aria-label="([^"]*)"/g)].map((match) => match[1]);

describe('GitHistoryRefBadges', () => {
  it('没有 ref 不渲染任何东西', () => {
    expect(render({ refs: [] })).toBe('');
  });

  it('单个 ref 显示名字和图标，整组 title / aria-label 给出全量列表', () => {
    const html = render({ refs: [{ kind: 'local', name: 'main' }] });
    expect(html).toContain('>main<');
    expect(html).toContain('data-git-ref="local"');
    expect(html).toContain('lucide-git-branch');
    expect(html).toContain('title="Refs: main"');
    expect(html).toContain('aria-label="Refs: main"');
  });

  it('HEAD 只显示单个分支名徽标', () => {
    const html = render({ refs: [{ kind: 'head', name: 'main' }] });
    expect(badgeLabels(html)).toEqual(['main']);
    expect(html).toContain('data-git-ref="head"');
    expect(html).toContain('lucide-target');
    expect(html).not.toContain('>HEAD<');
  });

  it('四类引用都有图标，按角色 current / remote / base / tag 排序并区分蓝紫橙琥珀配色', () => {
    const graphRefs: GitGraphRefs = {
      current: { id: 'refs/heads/feature', name: 'feature', revision: 'h' },
      remote: { id: 'refs/remotes/origin/main', name: 'origin/main', revision: 'r' },
      base: { id: 'refs/heads/main', name: 'main', revision: 'b' },
    };
    const references: GitGraphReference[] = [
      { id: 'refs/tags/v1.0.0', name: 'v1.0.0', revision: 'h', kind: 'tag' },
      { id: 'refs/heads/main', name: 'main', revision: 'h', kind: 'local' },
      { id: 'refs/remotes/origin/main', name: 'origin/main', revision: 'h', kind: 'remote' },
      { id: 'refs/heads/feature', name: 'feature', revision: 'h', kind: 'head' },
    ];
    const html = render({ references, graphRefs, rowWidth: 800 });
    expect(badgeLabels(html)).toEqual(['feature', 'origin/main', 'main']);
    expect(html).toContain('title="Refs: feature, origin/main, main, v1.0.0"');
    expect(html).toContain('lucide-target');
    expect(html).toContain('lucide-cloud');

    const current = classOf(html, 'head');
    expect(current).toContain('bg-blue-500');
    expect(current).toContain('dark:bg-blue-500/20');
    const remote = classOf(html, 'remote');
    expect(remote).toContain('bg-violet-700');
    expect(remote).toContain('dark:bg-violet-500/20');
    const base = classOf(html, 'local');
    expect(base).toContain('bg-[#EA5C00]');
    expect(base).toContain('dark:bg-orange-500/20');

    const tagHtml = render({
      references: [{ id: 'refs/tags/v1.0.0', name: 'v1.0.0', revision: 'h', kind: 'tag' }],
      graphRefs,
    });
    const tag = classOf(tagHtml, 'tag');
    expect(tag).toContain('bg-amber-500');
    expect(tag).toContain('dark:bg-amber-500/20');
    expect(tagHtml).toContain('lucide-tag');
    expect(badgeLabels(tagHtml)).toEqual(['v1.0.0']);
  });

  it('同色同 kind 的其余引用折叠成一个计数徽标', () => {
    const graphRefs: GitGraphRefs = {
      current: { id: 'refs/heads/main', name: 'main', revision: 'h' },
      remote: null,
      base: null,
    };
    const references: GitGraphReference[] = [
      { id: 'refs/heads/main', name: 'main', revision: 'h', kind: 'head' },
      { id: 'refs/heads/a', name: 'a', revision: 'h', kind: 'local' },
      { id: 'refs/heads/b', name: 'b', revision: 'h', kind: 'local' },
      { id: 'refs/tags/v1', name: 'v1', revision: 'h', kind: 'tag' },
    ];
    const html = render({ references, graphRefs });
    expect(html.match(/data-git-ref="local"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-label="a, b"[^>]*data-git-ref="local"/);
    expect(badgeLabels(html)).toEqual(['main', 'a, b', 'v1']);
    expect(html).toContain('>2<');
  });

  it('超过 3 个折叠成 +N，+N 和整组都带全量 ref 列表', () => {
    const refs: GitHistoryRef[] = [
      { kind: 'head', name: 'HEAD' },
      { kind: 'local', name: 'main' },
      { kind: 'tag', name: 'v1.2.3' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'tag', name: 'v2.0.0' },
    ];
    const html = render({ refs });
    expect(html.match(/data-git-ref="/g)).toHaveLength(3);
    expect(html).toContain('>+2<');
    const all = 'HEAD, origin/main, main, v1.2.3, v2.0.0';
    expect(html.match(new RegExp(`title="2 more refs: ${all}"`, 'g'))).toHaveLength(1);
    expect(html.match(new RegExp(`aria-label="2 more refs: ${all}"`, 'g'))).toHaveLength(1);
    expect(html.match(new RegExp(`title="Refs: ${all}"`, 'g'))).toHaveLength(1);
    expect(html.match(new RegExp(`aria-label="Refs: ${all}"`, 'g'))).toHaveLength(1);
  });

  it('长分支名可截断，定高 h-4、不换行；窄行保留 +N', () => {
    const longName = 'feature/very-long-branch-name-that-should-be-truncated';
    const html = render({ refs: [{ kind: 'local', name: longName }] });
    const local = classOf(html, 'local');
    expect(local).toContain('h-4');
    expect(local).toContain('max-w-24');
    expect(local).toContain('truncate');
    expect(local).toContain('whitespace-nowrap');
    expect(html).toContain(longName);

    const narrow = render({
      refs: [
        { kind: 'head', name: 'main' },
        { kind: 'local', name: 'feat' },
        { kind: 'remote', name: 'origin/main' },
      ],
      rowWidth: 280,
    });
    expect(narrow.match(/data-git-ref="/g)).toHaveLength(1);
    expect(narrow).toContain('>+2<');
  });

  it('窄行折叠成 +N 时仍显示 tag 名字', () => {
    const narrow = render({
      refs: [
        { kind: 'head', name: 'main' },
        { kind: 'local', name: 'feat' },
        { kind: 'remote', name: 'origin/main' },
        { kind: 'tag', name: 'v1.2.3' },
      ],
      rowWidth: 280,
    });
    expect(narrow).toContain('data-git-ref="tag"');
    expect(narrow).toContain('>v1.2.3<');
    expect(narrow).toContain('>+3<');
  });

  it('浅色和深色快照', () => {
    const refs: GitHistoryRef[] = [
      { kind: 'head', name: 'HEAD' },
      { kind: 'local', name: 'main' },
      { kind: 'tag', name: 'v1.2.3' },
      { kind: 'remote', name: 'origin/main' },
    ];
    const tree = (wrapperClass: string) =>
      createElement(
        'div',
        { className: wrapperClass },
        createElement(GitHistoryRefBadges, { refs })
      );
    expect(renderToStaticMarkup(tree('bg-background text-foreground'))).toMatchSnapshot();
    expect(renderToStaticMarkup(tree('dark bg-background text-foreground'))).toMatchSnapshot();
  });
});
