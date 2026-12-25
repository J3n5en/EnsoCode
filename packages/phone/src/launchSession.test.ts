import { describe, expect, it } from 'vitest';
import {
  LAUNCH_SESSION_CACHE,
  LAUNCH_SESSION_URL,
  parseLaunchIntentFromSearch,
  parseSecretaryFromSearch,
  parseSecretaryId,
  parseSessionFromSearch,
  parseSessionId,
  parseShareId,
  parseShareIdFromSearch,
  takeStashedSessionId,
} from './launchSession';

describe('parseSessionId', () => {
  it('接受 uuid 与 coworker id', () => {
    expect(parseSessionId('s1')).toBe('s1');
    expect(parseSessionId('  abc-def  ')).toBe('abc-def');
    expect(parseSessionId('s1::cw-bob')).toBe('s1::cw-bob');
  });

  it('拒绝空值、过长和路径/查询注入', () => {
    expect(parseSessionId(null)).toBeNull();
    expect(parseSessionId(1)).toBeNull();
    expect(parseSessionId('')).toBeNull();
    expect(parseSessionId('   ')).toBeNull();
    expect(parseSessionId('a'.repeat(201))).toBeNull();
    expect(parseSessionId('../etc/passwd')).toBeNull();
    expect(parseSessionId('s1?x=1')).toBeNull();
    expect(parseSessionId('javascript:alert(1)')).toBeNull();
  });
});

describe('parseSessionFromSearch', () => {
  it('从 query 取出 session 并解码', () => {
    expect(parseSessionFromSearch('?session=s1')).toBe('s1');
    expect(parseSessionFromSearch('session=s1&foo=1')).toBe('s1');
    expect(parseSessionFromSearch('?foo=1&session=s1%3A%3Acw-bob')).toBe('s1::cw-bob');
  });

  it('缺省或脏 session 返回 null', () => {
    expect(parseSessionFromSearch('')).toBeNull();
    expect(parseSessionFromSearch('?foo=1')).toBeNull();
    expect(parseSessionFromSearch('?session=')).toBeNull();
    expect(parseSessionFromSearch('?session=../x')).toBeNull();
  });
});

describe('takeStashedSessionId', () => {
  it('读出后删除 stash；非法 id 丢弃', async () => {
    const store = new Map<string, string>();
    const open = async () => ({
      match: async (url: RequestInfo) => {
        const value = store.get(String(url));
        return value === undefined ? undefined : new Response(value);
      },
      delete: async (url: RequestInfo) => store.delete(String(url)),
    });
    const cachesApi = { open };

    store.set(LAUNCH_SESSION_URL, 's1::cw-bob');
    expect(await takeStashedSessionId(cachesApi)).toBe('s1::cw-bob');
    expect(store.size).toBe(0);

    store.set(LAUNCH_SESSION_URL, '../nope');
    expect(await takeStashedSessionId(cachesApi)).toBeNull();
    expect(store.size).toBe(0);

    expect(await takeStashedSessionId(cachesApi)).toBeNull();
    expect(LAUNCH_SESSION_CACHE).toBe('enso-phone-launch');
  });
});

describe('parseSecretaryId & parseSecretaryFromSearch', () => {
  it('接受合法秘书 id 并拒绝路径/注入字符', () => {
    expect(parseSecretaryId('default')).toBe('default');
    expect(parseSecretaryId('  s-248c5247  ')).toBe('s-248c5247');
    expect(parseSecretaryId('')).toBeNull();
    expect(parseSecretaryId('../etc')).toBeNull();
    expect(parseSecretaryId('a'.repeat(65))).toBeNull();
    expect(parseSecretaryId('-leading-dash')).toBeNull();

    expect(parseSecretaryFromSearch('?secretary=default')).toBe('default');
    expect(parseSecretaryFromSearch('?foo=1&secretary=s-ops')).toBe('s-ops');
    expect(parseSecretaryFromSearch('?secretary=../bad')).toBeNull();
  });
});

describe('parseShareId & parseLaunchIntentFromSearch', () => {
  it('解析合法 shareId 与 intent query，拒绝非法/缺失参数', () => {
    expect(parseShareId('share-1_abc')).toBe('share-1_abc');
    expect(parseShareId('../bad')).toBeNull();
    expect(parseShareIdFromSearch('?share=sh-42')).toBe('sh-42');
    expect(parseShareIdFromSearch('?share=../bad')).toBeNull();

    expect(parseLaunchIntentFromSearch('?intent=open-secretary&secretary=s-ops')).toEqual({
      kind: 'open-secretary',
      secretaryId: 's-ops',
    });
    expect(parseLaunchIntentFromSearch('?intent=new-chat')).toEqual({ kind: 'new-chat' });
    expect(parseLaunchIntentFromSearch('?intent=open-approvals')).toEqual({
      kind: 'open-approvals',
    });
    expect(parseLaunchIntentFromSearch('?intent=send-message&text=hello+world')).toEqual({
      kind: 'send-message',
      text: 'hello world',
    });
    expect(parseLaunchIntentFromSearch('?intent=send-message')).toBeNull();
    expect(parseLaunchIntentFromSearch('?intent=unknown')).toBeNull();
  });
});
