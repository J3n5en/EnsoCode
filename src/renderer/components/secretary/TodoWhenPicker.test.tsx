import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'zh' }),
}));

const { buildWhenPayload, TodoWhenPicker, whenDraftError } = await import('./TodoWhenPicker');
type Draft = Parameters<typeof buildWhenPayload>[0];

const NOW = 1_700_000_000_000;
const event = (over: Partial<Draft>): Draft => ({
  mode: 'event',
  eventKind: 'pr_merged',
  target: '',
  repo: '',
  ...over,
});

describe('buildWhenPayload 事件模式', () => {
  it('#123 配上仓库输入框：生成 PR 事件', () => {
    expect(buildWhenPayload(event({ target: '#123', repo: 'a/b' }), NOW)).toEqual({
      waitFor: {
        text: 'PR #123 合并后 · a/b',
        event: { kind: 'pr_merged', repo: 'a/b', pr: 123 },
        since: NOW,
      },
    });
  });

  it('PR 链接与 owner/repo#n 自带仓库，覆盖仓库输入框', () => {
    expect(
      buildWhenPayload(
        event({ eventKind: 'ci_passed', target: 'https://github.com/o/r/pull/9', repo: 'x/y' }),
        NOW
      ).waitFor?.event
    ).toEqual({ kind: 'ci_passed', repo: 'o/r', pr: 9 });
    expect(buildWhenPayload(event({ target: ' o/r#12 ' }), NOW).waitFor?.event).toEqual({
      kind: 'pr_merged',
      repo: 'o/r',
      pr: 12,
    });
  });

  it('解析不了或缺仓库：不悄悄存成纯文字等待，只保留截止时间', () => {
    expect(buildWhenPayload(event({ target: '下周那个 PR' }), NOW)).toEqual({});
    expect(buildWhenPayload(event({ target: '#123' }), NOW)).toEqual({});
    expect(buildWhenPayload(event({ target: '#123', repo: 'not a slug' }), NOW)).toEqual({});
    expect(buildWhenPayload(event({ eventKind: 'release', target: 'v1', repo: '' }), NOW)).toEqual(
      {}
    );
    expect(buildWhenPayload(event({ target: 'x', dueAt: NOW + 1 }), NOW)).toEqual({
      dueAt: NOW + 1,
    });
  });
});

describe('whenDraftError', () => {
  it('非事件模式与未填目标不报错', () => {
    expect(whenDraftError({ ...event({}), mode: 'time' })).toBeNull();
    expect(whenDraftError({ ...event({ target: 'zzz' }), mode: 'none' })).toBeNull();
    expect(whenDraftError(event({}))).toBeNull();
    expect(whenDraftError(event({ eventKind: 'release' }))).toBeNull();
    expect(whenDraftError(event({ eventKind: 'session_end', target: '' }))).toBeNull();
  });

  it('PR / CI：认不出、缺仓库、仓库格式错都给错误', () => {
    expect(whenDraftError(event({ target: '那个 PR' }))).toBeTruthy();
    expect(whenDraftError(event({ target: '#123' }))).toBeTruthy();
    expect(
      whenDraftError(event({ eventKind: 'ci_passed', target: '12', repo: 'a b' }))
    ).toBeTruthy();
    expect(whenDraftError(event({ target: '#123', repo: 'a/b' }))).toBeNull();
    expect(whenDraftError(event({ target: 'https://github.com/o/r/pull/9' }))).toBeNull();
  });

  it('发版：填了 tag 却没仓库、仓库格式错都给错误', () => {
    expect(whenDraftError(event({ eventKind: 'release', target: 'v1' }))).toBeTruthy();
    expect(whenDraftError(event({ eventKind: 'release', repo: 'nope' }))).toBeTruthy();
    expect(whenDraftError(event({ eventKind: 'release', repo: 'a/b' }))).toBeNull();
  });
});

describe('TodoWhenPicker', () => {
  const html = (draft: Draft) =>
    renderToStaticMarkup(createElement(TodoWhenPicker, { draft, onChange: () => {} }));

  it('PR 合并 / CI 通过也给仓库输入框', () => {
    expect(html(event({}))).toContain('data-enso="secretary-todo-event-repo"');
    expect(html(event({ eventKind: 'ci_passed' }))).toContain(
      'data-enso="secretary-todo-event-repo"'
    );
    expect(html(event({ eventKind: 'session_end' }))).not.toContain(
      'data-enso="secretary-todo-event-repo"'
    );
  });

  it('事件解析不了时行内提示错误', () => {
    expect(html(event({ target: '那个 PR' }))).toContain('data-enso="secretary-todo-when-error"');
    expect(html(event({ target: '#1', repo: 'a/b' }))).not.toContain(
      'data-enso="secretary-todo-when-error"'
    );
  });
});
