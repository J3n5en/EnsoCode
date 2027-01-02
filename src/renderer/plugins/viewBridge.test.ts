import { describe, expect, it, vi } from 'vitest';
import {
  createViewBridge,
  decodeUtf8Base64,
  getPluginViews,
  hostUserActivation,
  pluginViewsReady,
  readViewThemeTokens,
  resetPluginViews,
  sameViewThemeSnapshot,
  setPluginViews,
  shouldDeliverViewEvent,
  viewEventPush,
  viewFileEdit,
  viewFilePush,
  viewOwnerSubmit,
  viewSessionKind,
  viewSessionPush,
  viewStoragePatch,
  viewThemeNotice,
  viewThemePush,
} from './viewBridge';

describe('侧栏页面桥', () => {
  it('转发 call 并带回结果', async () => {
    const call = vi.fn(async () => ({ n: 1 }));
    const handle = createViewBridge(call);
    await expect(handle({ id: 3, method: 'stats', args: { a: 1 } })).resolves.toEqual({
      id: 3,
      ok: true,
      value: { n: 1 },
    });
    expect(call).toHaveBeenCalledWith('stats', { a: 1 }, false);
  });

  it('只有宿主核验到用户激活时才把这次调用标成手势', async () => {
    const call = vi.fn(async (_method: string, _args: unknown, _gesture: boolean) => null);
    let active = false;
    const handle = createViewBridge(call, () => active);
    await handle({ id: 1, method: 'send', args: null });
    active = true;
    await handle({ id: 2, method: 'send', args: null });
    expect(call.mock.calls.map((args) => args[2])).toEqual([false, true]);
  });

  it('宿主页面没有 userActivation 时不算手势', () => {
    vi.stubGlobal('navigator', {});
    expect(hostUserActivation()).toBe(false);
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
    expect(hostUserActivation()).toBe(true);
    vi.unstubAllGlobals();
  });

  describe('submitAsOwner 请求', () => {
    const base = { type: 'enso-owner-submit', id: 7, summary: ' 发周报 ', payload: { a: 1 } };

    it('合法请求带回给确认条显示的 JSON', () => {
      expect(viewOwnerSubmit({ ...base, formId: 'weekly' })).toEqual({
        id: 7,
        formId: 'weekly',
        summary: '发周报',
        payload: { a: 1 },
        payloadJson: '{"a":1}',
      });
      expect(viewOwnerSubmit({ ...base, payload: undefined })).toMatchObject({
        payload: null,
        payloadJson: 'null',
      });
    });

    it('不是提交消息、没有 id 时返回 null，交给别的分支', () => {
      expect(viewOwnerSubmit({ id: 1, method: 'send' })).toBeNull();
      expect(viewOwnerSubmit({ ...base, id: undefined })).toBeNull();
      expect(viewOwnerSubmit(null)).toBeNull();
    });

    it('空摘要、超长摘要、超大或不能序列化的 payload 直接拒绝，不弹确认条', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      for (const bad of [
        { ...base, summary: '   ' },
        { ...base, summary: 'x'.repeat(201) },
        { ...base, formId: 3 },
        { ...base, payload: 'x'.repeat(32 * 1024) },
        { ...base, payload: circular },
        { ...base, payload: 1n },
      ])
        expect(viewOwnerSubmit(bad)).toMatchObject({ id: 7, error: expect.any(String) });
      expect(viewOwnerSubmit({ ...base, payload: 'x'.repeat(32 * 1024 - 2) })).toMatchObject({
        summary: '发周报',
      });
    });
  });

  it('调用失败时回错误文本', async () => {
    const handle = createViewBridge(async () => {
      throw new Error('boom');
    });
    await expect(handle({ id: 'x', method: 'm', args: null })).resolves.toEqual({
      id: 'x',
      ok: false,
      error: 'boom',
    });
  });

  it('坏消息直接丢弃', async () => {
    const call = vi.fn();
    const handle = createViewBridge(call);
    for (const bad of [null, 'x', { id: 1 }, { id: {}, method: 'm' }, { id: 1, method: '' }])
      await expect(handle(bad)).resolves.toBeNull();
    await expect(handle({ id: 1, method: 'x'.repeat(200) })).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('base64 按 UTF-8 解码', () => {
    expect(decodeUtf8Base64(btoa(String.fromCharCode(...new TextEncoder().encode('你好'))))).toBe(
      '你好'
    );
  });

  it('只把侧栏存储补丁从端口消息里拆出来', () => {
    expect(viewStoragePatch({ type: 'enso-storage', patch: { a: '1', b: null } })).toEqual({
      a: '1',
      b: null,
    });
    expect(viewStoragePatch({ type: 'enso-storage', patch: { a: 1 } })).toBeNull();
    expect(viewStoragePatch({ id: 1, method: 'stats', args: {} })).toBeNull();
  });

  it('主题推送只接受 light 和 dark，并支持附带背景图状态与安全令牌', () => {
    expect(viewThemePush('dark')).toEqual({ type: 'enso-theme', theme: 'dark' });
    expect(
      viewThemePush('dark', {
        backgroundImage: true,
        tokens: { '--background': '#1e1e20', '--color-background': 'transparent' },
      })
    ).toEqual({
      type: 'enso-theme',
      theme: 'dark',
      backgroundImage: true,
      tokens: { '--background': '#1e1e20', '--color-background': 'transparent' },
    });
    expect(viewThemeNotice(viewThemePush('light'))).toBe('light');
    expect(viewThemeNotice({ type: 'enso-theme', theme: 'blue' })).toBeNull();
    expect(viewThemeNotice({ id: 1, ok: true, value: null })).toBeNull();
  });

  it('readViewThemeTokens 只读取白名单变量并过滤不安全值', () => {
    const map: Record<string, string> = {
      '--background': ' #1e1e20 ',
      '--card': 'oklch(0.2 0 0)',
      '--border': 'red; } body { display:none',
      '--color-background': 'oklch(from var(--background) l c h / var(--bg-panel-alpha, 0))',
      '--unknown-token': '#fff',
    };
    expect(readViewThemeTokens((name) => map[name] ?? '')).toEqual({
      '--background': '#1e1e20',
      '--card': 'oklch(0.2 0 0)',
      '--color-background': 'oklch(from var(--background) l c h / var(--bg-panel-alpha, 0))',
    });
  });

  it('sameViewThemeSnapshot 准确区分主题、背景图和令牌变化', () => {
    const base = {
      theme: 'dark' as const,
      backgroundImage: true,
      tokens: { '--background': '#1e1e20', '--card': '#26262a' },
    };
    expect(sameViewThemeSnapshot(null, base)).toBe(false);
    expect(sameViewThemeSnapshot(base, { ...base, tokens: { ...base.tokens } })).toBe(true);
    expect(sameViewThemeSnapshot(base, { ...base, backgroundImage: false })).toBe(false);
    expect(
      sameViewThemeSnapshot(base, { ...base, tokens: { ...base.tokens, '--card': '#333' } })
    ).toBe(false);
  });

  it('侧栏事件原样带上名字和数据', () => {
    expect(viewEventPush('snapshot', { n: 1 })).toEqual({
      type: 'enso-view-event',
      name: 'snapshot',
      data: { n: 1 },
    });
  });

  it('侧栏事件路由：无 sessionId 照常广播，带 sessionId 时仅投递给匹配会话并拦截其他会话与空白草稿', () => {
    expect(shouldDeliverViewEvent({ pluginId: 'a.b', name: 'snapshot' }, 'a.b', 's1')).toBe(true);
    expect(shouldDeliverViewEvent({ pluginId: 'a.b', name: 'snapshot' }, 'a.b', null)).toBe(true);
    expect(
      shouldDeliverViewEvent({ pluginId: 'a.b', name: 'snapshot', sessionId: 's1' }, 'a.b', 's1')
    ).toBe(true);
    expect(
      shouldDeliverViewEvent({ pluginId: 'a.b', name: 'snapshot', sessionId: 's1' }, 'a.b', 's2')
    ).toBe(false);
    expect(
      shouldDeliverViewEvent({ pluginId: 'a.b', name: 'snapshot', sessionId: 's1' }, 'a.b', null)
    ).toBe(false);
    expect(
      shouldDeliverViewEvent(
        { pluginId: 'other.p', name: 'snapshot', sessionId: 's1' },
        'a.b',
        's1'
      )
    ).toBe(false);
    expect(
      shouldDeliverViewEvent({ pluginId: 'a.b', name: 123, sessionId: 's1' }, 'a.b', 's1')
    ).toBe(false);
  });

  it('文件查看器：推送当前文件，只收字符串编辑', () => {
    expect(viewFilePush('a.csv', 'x,y')).toEqual({ type: 'enso-file', rel: 'a.csv', text: 'x,y' });
    expect(viewFileEdit({ type: 'enso-file-edit', text: 'a,b' })).toBe('a,b');
    expect(viewFileEdit({ type: 'enso-file-edit', text: 1 })).toBeNull();
    expect(viewFileEdit({ type: 'enso-storage', patch: {} })).toBeNull();
    expect(viewFileEdit(null)).toBeNull();
  });
});

describe('会话类型', () => {
  const projects = [{ id: 'sp', kind: 'secretary' }, { id: 'p1', kind: 'normal' }, { id: 'p2' }];

  it('看会话所在项目：秘书项目是 secretary，其余是 normal', () => {
    expect(viewSessionKind(projects, 'sp')).toBe('secretary');
    expect(viewSessionKind(projects, 'p1')).toBe('normal');
    expect(viewSessionKind(projects, 'p2')).toBe('normal');
    expect(viewSessionKind(projects, 'missing')).toBe('normal');
    expect(viewSessionKind(projects, null)).toBe('normal');
  });

  it('推给页面的会话带 kind；没有会话时 kind 为 null', () => {
    expect(viewSessionPush('s1', 'sp', 'secretary')).toEqual({
      type: 'enso-view-session',
      sessionId: 's1',
      projectId: 'sp',
      kind: 'secretary',
    });
    expect(viewSessionPush(null, null, 'secretary').kind).toBeNull();
  });
});

describe('插件视图就绪态', () => {
  it('resetPluginViews 清空视图并把就绪态重置为 false', () => {
    setPluginViews([
      {
        pluginId: 'com.example.notes',
        pluginName: 'Notes',
        id: 'board',
        title: 'Notes board',
        entry: 'views/board.html',
      },
    ]);
    expect(pluginViewsReady()).toBe(true);
    expect(getPluginViews()).toHaveLength(1);

    resetPluginViews();
    expect(pluginViewsReady()).toBe(false);
    expect(getPluginViews()).toEqual([]);
  });
});
