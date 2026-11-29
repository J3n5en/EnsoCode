import { describe, expect, it, vi } from 'vitest';
import {
  deliverPluginNotification,
  pluginHostCapabilities,
  pluginHostEnv,
  pluginViewOnOpen,
  wakePluginSession,
} from './index';

describe('pluginViewOnOpen', () => {
  const target = { sessionId: 's1', view: { viewId: 'inbox', title: '旧标题' } };
  const manifest = (permissions: string[], views: { id: string; title: string }[]) =>
    ({ permissions, contributes: { views } }) as unknown as Parameters<typeof pluginViewOnOpen>[0];

  it('点开时插件已停用、没了 ui.view、或页面已从清单删掉：只切会话不开页面', () => {
    expect(pluginViewOnOpen(null, target)).toBeNull();
    expect(pluginViewOnOpen(undefined, target)).toBeNull();
    expect(pluginViewOnOpen(manifest([], [{ id: 'inbox', title: 'x' }]), target)).toBeNull();
    expect(
      pluginViewOnOpen(manifest(['ui.view'], [{ id: 'other', title: 'x' }]), target)
    ).toBeNull();
    expect(pluginViewOnOpen(manifest(['ui.view'], []), { sessionId: 's1' })).toBeNull();
  });

  it('页面还在时按当前清单打开（标题取当前清单）', () => {
    expect(
      pluginViewOnOpen(manifest(['ui.view'], [{ id: 'inbox', title: '收件箱' }]), target)
    ).toEqual({ viewId: 'inbox', title: '收件箱' });
  });
});

describe('deliverPluginNotification', () => {
  const outlets = (desktopSupported = true) => {
    const desktop = vi.fn(
      (_input: { title: string; body: string; tag?: string; onClick?: () => void }) =>
        desktopSupported
    );
    const phone = vi.fn();
    const open = vi.fn(async () => {});
    return { desktop, phone, open };
  };

  it('key 成为桌面与手机共用的 tag，点开交给目标；手机的跳转目标只放 openSessionId', () => {
    const out = outlets();
    const target = { sessionId: 's1', view: { viewId: 'inbox', title: '收件箱' } };
    expect(
      deliverPluginNotification(
        { pluginId: 'a.b', title: 't', body: 'b', key: 'build', open: target, phone: true },
        out
      )
    ).toBe(true);
    expect(out.desktop).toHaveBeenCalledWith(
      expect.objectContaining({ title: 't', body: 'b', tag: 'plugin:a.b:build' })
    );
    expect(out.phone).toHaveBeenCalledWith({
      title: 't',
      body: 'b',
      sessionId: '',
      pending: false,
      tag: 'plugin:a.b:build',
      openSessionId: 's1',
    });
    out.desktop.mock.calls[0]?.[0].onClick?.();
    expect(out.open).toHaveBeenCalledWith('a.b', target);
  });

  it('点开时目标会话已删、页面打不开：错误被吞掉只记日志，不抛出', async () => {
    const out = outlets();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    out.open.mockRejectedValueOnce(new Error('会话不在本窗口'));
    deliverPluginNotification(
      { pluginId: 'a.b', title: 't', body: '', open: { sessionId: 'gone' }, phone: false },
      out
    );
    expect(() => out.desktop.mock.calls[0]?.[0].onClick?.()).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
  });

  it('手机载荷的 sessionId 恒为空：旧 SW 拿它当 tag，插件通知绝不和会话审批通知同组', () => {
    const out = outlets();
    const cases = [
      { key: 's1', open: { sessionId: 's1' } },
      { open: { sessionId: 's1::cw-a', view: { viewId: 'v', title: 'v' } } },
      { key: 'x' },
      {},
    ];
    for (const extra of cases)
      deliverPluginNotification(
        { pluginId: 'a.b', title: 't', body: '', phone: true, ...extra },
        out
      );
    for (const [payload] of out.phone.mock.calls) {
      expect(payload.sessionId).toBe('');
      expect(payload.tag).toMatch(/^plugin:a\.b:/);
    }
    expect(out.phone.mock.calls.map(([p]) => p.openSessionId)).toEqual([
      's1',
      's1::cw-a',
      undefined,
      undefined,
    ]);
  });

  it('没有 key 时桌面不分组，手机每条单独一个 tag，不顶掉会话通知', () => {
    const out = outlets();
    const input = { pluginId: 'a.b', title: 't', body: '', phone: true };
    deliverPluginNotification(input, out);
    deliverPluginNotification(input, out);
    expect(out.desktop.mock.calls[0]?.[0]).toEqual({ title: 't', body: '' });
    const tags = out.phone.mock.calls.map(([payload]) => payload.tag as string);
    expect(new Set(tags).size).toBe(2);
    expect(tags.every((tag) => tag.startsWith('plugin:a.b:'))).toBe(true);
    expect(out.phone.mock.calls[0]?.[0]).toMatchObject({ sessionId: '' });
  });

  it('用户关掉推手机时只发桌面；没有桌面通知时有推送通道也算送达', () => {
    const off = outlets();
    deliverPluginNotification({ pluginId: 'a.b', title: 't', body: '', phone: false }, off);
    expect(off.phone).not.toHaveBeenCalled();

    const server = outlets(false);
    const input = { pluginId: 'a.b', title: 't', body: '', phone: true };
    expect(deliverPluginNotification(input, server)).toBe(true);
    expect(deliverPluginNotification(input, { ...server, phone: null })).toBe(false);
    expect(deliverPluginNotification({ ...input, phone: false }, server)).toBe(false);
  });
});

describe('wakePluginSession', () => {
  it('窗口能拉起会话就不走 Main 恢复', async () => {
    const resume = vi.fn(async () => ({ ok: true }));
    await wakePluginSession({ ensure: async () => null, resume });
    expect(resume).not.toHaveBeenCalled();
  });

  it('窗口里没有这个会话（如没打开的秘书）时回退到 Main 恢复', async () => {
    const resume = vi.fn(async () => ({ ok: true }));
    await wakePluginSession({
      ensure: () => Promise.reject(new Error('会话不在本窗口')),
      resume,
    });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('Main 也恢复不了就报 Main 的原因；没有回退时报窗口的原因', async () => {
    await expect(
      wakePluginSession({
        ensure: () => Promise.reject(new Error('会话不在本窗口')),
        resume: async () => ({ ok: false, error: 'unknown session' }),
      })
    ).rejects.toThrow('unknown session');
    await expect(
      wakePluginSession({ ensure: () => Promise.reject(new Error('会话不在本窗口')) })
    ).rejects.toThrow('会话不在本窗口');
    // 不归 Main 恢复的会话（普通会话）：仍报窗口的原因
    await expect(
      wakePluginSession({
        ensure: () => Promise.reject(new Error('会话不在本窗口')),
        resume: async () => null,
      })
    ).rejects.toThrow('会话不在本窗口');
  });
});

describe('pluginHostEnv', () => {
  it('只传白名单变量，包括代理设置', () => {
    const env = pluginHostEnv({
      PATH: '/bin',
      HTTP_PROXY: 'http://p:1',
      https_proxy: 'http://p:2',
      NO_PROXY: 'localhost',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
      OPENAI_API_KEY: 'sk-secret',
    });
    expect(env).toEqual({
      PATH: '/bin',
      HTTP_PROXY: 'http://p:1',
      https_proxy: 'http://p:2',
      NO_PROXY: 'localhost',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
    });
  });

  it('服务端不报告剪贴板和外链，即使平台函数存在', () => {
    expect(
      pluginHostCapabilities({
        host: 'server',
        hostVersion: '1.2.3',
        notify: false,
        clipboard: true,
        openExternal: true,
      })
    ).toEqual({
      host: 'server',
      hostVersion: '1.2.3',
      notify: false,
      mcp: true,
      clipboard: false,
      openExternal: false,
      composer: true,
    });
  });
});
