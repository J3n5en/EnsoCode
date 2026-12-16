import type { GitHistoryRef } from '@shared/types/git';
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

const render = (refs: GitHistoryRef[]) =>
  renderToStaticMarkup(createElement(GitHistoryRefBadges, { refs }));

const classOf = (html: string, kind: string) =>
  new RegExp(`<span[^>]*data-git-ref="${kind}"[^>]*class="([^"]*)"`).exec(html)?.[1] ?? '';

describe('GitHistoryRefBadges', () => {
  it('没有 ref 不渲染任何东西', () => {
    expect(render([])).toBe('');
  });

  it('单个 ref 显示名字，整组 title / aria-label 给出全量列表', () => {
    const html = render([{ kind: 'local', name: 'main' }]);
    expect(html).toContain('>main<');
    expect(html).toContain('data-git-ref="local"');
    expect(html).toContain('title="Refs: main"');
    expect(html).toContain('aria-label="Refs: main"');
  });

  it('超过 3 个折叠成 +N，+N 和整组都带全量 ref 列表', () => {
    const refs: GitHistoryRef[] = [
      { kind: 'head', name: 'HEAD' },
      { kind: 'local', name: 'main' },
      { kind: 'tag', name: 'v1.2.3' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'tag', name: 'v2.0.0' },
    ];
    const html = render(refs);
    expect(html.match(/data-git-ref="/g)).toHaveLength(3);
    expect(html).toContain('>+2<');
    const all = 'HEAD, main, v1.2.3, origin/main, v2.0.0';
    expect(html.match(new RegExp(`title="2 more refs: ${all}"`, 'g'))).toHaveLength(1);
    expect(html.match(new RegExp(`aria-label="2 more refs: ${all}"`, 'g'))).toHaveLength(1);
    expect(html.match(new RegExp(`title="Refs: ${all}"`, 'g'))).toHaveLength(1);
    expect(html.match(new RegExp(`aria-label="Refs: ${all}"`, 'g'))).toHaveLength(1);
  });

  it('四类各有配色：HEAD 描边胶囊，本地蓝、远端青、tag 琥珀，深浅主题都有变体', () => {
    const head = classOf(render([{ kind: 'head', name: 'HEAD' }]), 'head');
    expect(head).toContain('rounded-full');
    expect(head).toContain('border');
    expect(head).toContain('text-foreground');

    const local = classOf(render([{ kind: 'local', name: 'main' }]), 'local');
    expect(local).toContain('bg-blue-100');
    expect(local).toContain('text-blue-800');
    expect(local).toContain('dark:bg-blue-500/20');
    expect(local).toContain('dark:text-blue-200');

    const remote = classOf(render([{ kind: 'remote', name: 'origin/main' }]), 'remote');
    expect(remote).toContain('bg-cyan-100');
    expect(remote).toContain('text-cyan-800');
    expect(remote).toContain('dark:bg-cyan-500/20');
    expect(remote).toContain('dark:text-cyan-200');

    const tag = classOf(render([{ kind: 'tag', name: 'v1.2.3' }]), 'tag');
    expect(tag).toContain('bg-amber-100');
    expect(tag).toContain('text-amber-800');
    expect(tag).toContain('dark:bg-amber-500/20');
    expect(tag).toContain('dark:text-amber-200');
  });

  it('长分支名可截断，定高 h-4、不换行', () => {
    const longName = 'feature/very-long-branch-name-that-should-be-truncated';
    const html = render([{ kind: 'local', name: longName }]);
    const local = classOf(html, 'local');
    expect(local).toContain('h-4');
    expect(local).toContain('max-w-24');
    expect(local).toContain('truncate');
    expect(local).toContain('whitespace-nowrap');
    expect(html).toContain(longName);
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
