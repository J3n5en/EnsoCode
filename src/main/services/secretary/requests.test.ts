import { SECRETARY_TODO_DETAIL_MAX } from '@shared/secretary/tools';
import { describe, expect, it } from 'vitest';
import {
  parseAvatarRequest,
  parseDismissPendingRequest,
  parseQueuedStartRequest,
  parseTodoMutateRequest,
} from './requests';

const bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

describe('parseAvatarRequest', () => {
  it('秘书头像收 PNG / GIF87a / GIF89a 原字节，null 表示移除', () => {
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0);
    expect(parseAvatarRequest({ image: png })).toEqual({ image: png });
    for (const magic of ['GIF89a', 'GIF87a']) {
      const gif = bytes(`${magic}\x01\x00\x01\x00`);
      expect(parseAvatarRequest({ image: gif })?.image).toBe(gif);
    }
    expect(parseAvatarRequest({ image: null })).toEqual({ image: null });
  });

  it('坏输入、伪 GIF 与超过 2MB 的 GIF 一律拒绝', () => {
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    big.set(bytes('GIF89a'));
    for (const request of [
      null,
      [],
      { image: 'GIF89a' },
      { image: bytes('GIF88a\x01') },
      { image: bytes('<svg/>') },
      { image: new Uint8Array() },
      { image: big },
    ]) {
      expect(parseAvatarRequest(request)).toBeNull();
    }
  });
});

describe('parseDismissPendingRequest', () => {
  it('只收非空字符串 pendingId，坏输入一律拒绝', () => {
    expect(parseDismissPendingRequest({ pendingId: 'pend-1' })).toEqual({ pendingId: 'pend-1' });
    for (const request of [null, 'pend-1', [], {}, { pendingId: '' }, { pendingId: 1 }]) {
      expect(parseDismissPendingRequest(request)).toBeNull();
    }
  });
});

describe('parseQueuedStartRequest', () => {
  it('只带会话 id；带上排队期间的消息与图片', () => {
    expect(parseQueuedStartRequest({ conversationId: 'c1' })).toEqual({ conversationId: 'c1' });
    expect(
      parseQueuedStartRequest({
        conversationId: 'c1',
        followUp: { text: '顺便看下日志', images: [{ data: 'AAAA', mimeType: 'image/png' }] },
      })
    ).toEqual({
      conversationId: 'c1',
      followUp: { text: '顺便看下日志', images: [{ data: 'AAAA', mimeType: 'image/png' }] },
    });
  });

  it('空消息当作没带；坏形状整条拒绝', () => {
    expect(parseQueuedStartRequest({ conversationId: 'c1', followUp: { text: '  ' } })).toEqual({
      conversationId: 'c1',
    });
    expect(parseQueuedStartRequest({ conversationId: '' })).toBeNull();
    expect(parseQueuedStartRequest({ conversationId: 'c1', followUp: 'hi' })).toBeNull();
    expect(
      parseQueuedStartRequest({
        conversationId: 'c1',
        followUp: { text: 'x', images: [{ data: 'AAAA', mimeType: 'text/plain' }] },
      })
    ).toBeNull();
  });
});

describe('parseTodoMutateRequest', () => {
  it('add 支持可选 detail；update 支持修改与清空 detail', () => {
    expect(
      parseTodoMutateRequest({ action: 'add', text: ' 修标题 ', detail: ' 补充背景 ' })
    ).toEqual({
      action: 'add',
      text: '修标题',
      detail: '补充背景',
    });
    expect(parseTodoMutateRequest({ action: 'add', text: '短待办', detail: '   ' })).toEqual({
      action: 'add',
      text: '短待办',
    });
    expect(parseTodoMutateRequest({ action: 'update', todoId: 't1', detail: '详细说明' })).toEqual({
      action: 'update',
      todoId: 't1',
      detail: '详细说明',
    });
    expect(parseTodoMutateRequest({ action: 'update', todoId: 't1', detail: null })).toEqual({
      action: 'update',
      todoId: 't1',
      detail: null,
    });
    expect(parseTodoMutateRequest({ action: 'update', todoId: 't1', detail: '  ' })).toEqual({
      action: 'update',
      todoId: 't1',
      detail: null,
    });
    expect(parseTodoMutateRequest({ action: 'update', todoId: 't1' })).toBeNull();
  });

  it('detail 超过上限整条拒绝，恰好到上限的照收', () => {
    const max = 'x'.repeat(SECRETARY_TODO_DETAIL_MAX);
    expect(parseTodoMutateRequest({ action: 'add', text: '短待办', detail: max })).toEqual({
      action: 'add',
      text: '短待办',
      detail: max,
    });
    expect(parseTodoMutateRequest({ action: 'add', text: '短待办', detail: `${max}y` })).toBeNull();
    expect(
      parseTodoMutateRequest({ action: 'update', todoId: 't1', detail: `${max}y` })
    ).toBeNull();
    // 首尾空白不计入长度
    expect(
      parseTodoMutateRequest({ action: 'update', todoId: 't1', detail: `  ${max}  ` })
    ).toEqual({ action: 'update', todoId: 't1', detail: max });
  });

  it('带了事件但事件解析不了：整条拒绝，不悄悄退化成纯文字等待', () => {
    const badEvent = { text: '等 PR 合并', event: { kind: 'pr_merged', repo: 'a/b' } };
    expect(parseTodoMutateRequest({ action: 'add', text: '跟进', waitFor: badEvent })).toBeNull();
    expect(
      parseTodoMutateRequest({ action: 'update', todoId: 't1', waitFor: badEvent })
    ).toBeNull();
    expect(
      parseTodoMutateRequest({
        action: 'update',
        todoId: 't1',
        waitFor: { text: '等', event: { kind: 'pr_merged', repo: 'not a slug', pr: 3 } },
      })
    ).toBeNull();
    expect(
      parseTodoMutateRequest({
        action: 'add',
        text: '跟进',
        waitFor: { text: '', event: 'pr_merged' },
      })
    ).toBeNull();
  });

  it('事件合法或只给纯文字等待：照收', () => {
    expect(
      parseTodoMutateRequest({
        action: 'add',
        text: '跟进',
        waitFor: { text: '等合并', event: { kind: 'pr_merged', repo: 'a/b', pr: 7 }, since: 5 },
      })
    ).toEqual({
      action: 'add',
      text: '跟进',
      waitFor: { text: '等合并', event: { kind: 'pr_merged', repo: 'a/b', pr: 7 }, since: 5 },
    });
    expect(
      parseTodoMutateRequest({
        action: 'update',
        todoId: 't1',
        waitFor: { text: '等设计稿', since: 5 },
      })
    ).toEqual({ action: 'update', todoId: 't1', waitFor: { text: '等设计稿', since: 5 } });
    expect(parseTodoMutateRequest({ action: 'update', todoId: 't1', waitFor: null })).toEqual({
      action: 'update',
      todoId: 't1',
      waitFor: null,
    });
  });
});
