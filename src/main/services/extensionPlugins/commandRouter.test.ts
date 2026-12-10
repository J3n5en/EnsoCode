import type { ExtensionPluginManifest } from '@shared/extensionPlugins/manifest';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_COMMAND_ROUTE_PRIORITY, PluginCommandRouter } from './commandRouter';
import { DynamicContribs } from './dynamic';

function makeManifest(id: string): ExtensionPluginManifest {
  return {
    id,
    name: id,
    version: '1.0.0',
    description: 'test',
    permissions: [],
    resident: false,
    contributes: {
      agentTools: [],
      commands: [],
      views: [],
      fileViewers: [],
      statusItems: [],
      themes: [],
      triggers: [],
      configuration: [],
      presets: [],
      schedules: [],
      events: [],
      dynamic: { tools: 4, commands: 4 },
    },
  } as unknown as ExtensionPluginManifest;
}

function registrationError(register: () => void): unknown {
  try {
    register();
    return undefined;
  } catch (error) {
    return error;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

describe('PluginCommandRouter', () => {
  it('默认优先级为 0，同作用域同优先级重复注册直接显式报错，不依赖加载顺序覆盖', () => {
    const router = new PluginCommandRouter<string, string>();
    router.register({
      pluginId: 'acme.alpha',
      route: 'deploy',
      handler: () => 'alpha',
    });

    expect(router.resolve('deploy')?.priority).toBe(DEFAULT_COMMAND_ROUTE_PRIORITY);

    // 另一插件以隐式默认优先级 0 注册同一路由必须显式报冲突
    expect(() =>
      router.register({
        pluginId: 'acme.beta',
        route: 'deploy',
        handler: () => 'beta',
      })
    ).toThrowError(/ROUTE_PRIORITY_CONFLICT|路由冲突/);

    // 显式 priority: 0 同样报错，且原有处理器未被覆盖
    expect(() =>
      router.register({
        pluginId: 'acme.beta',
        route: 'deploy',
        priority: 0,
        handler: () => 'beta',
      })
    ).toThrowError(/路由冲突/);
    expect(router.resolve('deploy')?.pluginId).toBe('acme.alpha');
  });

  it('不同优先级不冲突，派发结果严格按最高优先级决定且与注册顺序无关', async () => {
    const router = new PluginCommandRouter<{ text: string }, string>();
    const low = vi.fn(() => 'low-result');
    const high = vi.fn(() => 'high-result');

    router.register({ pluginId: 'acme.low', route: 'format', priority: 0, handler: low });
    router.register({ pluginId: 'acme.high', route: 'format', priority: 10, handler: high });

    expect(await router.dispatch('format', { text: 'abc' })).toBe('high-result');
    expect(high).toHaveBeenCalledTimes(1);
    expect(low).not.toHaveBeenCalled();

    // 不同作用域互不冲突
    router.register({
      pluginId: 'acme.other',
      route: 'format',
      scope: 'session',
      priority: 10,
      handler: () => 'session-high',
    });
    expect(await router.dispatch('format', { text: 'abc' }, { scope: 'session' })).toBe(
      'session-high'
    );
  });

  it('高优先级 handler 抛错或拒收时绝不静默降级给低优先级 handler', async () => {
    const router = new PluginCommandRouter<string, { handled?: boolean; value?: string }>();
    const lowThrow = vi.fn(() => ({ value: 'fallback' }));
    const highThrow = vi.fn(async () => {
      throw new Error('permission denied');
    });

    router.register({ pluginId: 'acme.low', route: 'exec', priority: 1, handler: lowThrow });
    router.register({ pluginId: 'acme.high', route: 'exec', priority: 20, handler: highThrow });

    await expect(router.dispatch('exec', 'cmd')).rejects.toThrow('permission denied');
    expect(highThrow).toHaveBeenCalledTimes(1);
    expect(lowThrow).not.toHaveBeenCalled();

    // 高优先级返回 { handled: false } 拒收时同样报错，绝不降级
    const lowDecline = vi.fn(() => ({ value: 'fallback' }));
    const highDecline = vi.fn(() => ({ handled: false as const, reason: 'policy rejected' }));

    router.register({ pluginId: 'acme.low', route: 'review', priority: 0, handler: lowDecline });
    router.register({
      pluginId: 'acme.high',
      route: 'review',
      priority: 5,
      handler: highDecline,
    });

    await expect(router.dispatch('review', 'pr-1')).rejects.toThrow(/拒绝处理|policy rejected/);
    expect(highDecline).toHaveBeenCalledTimes(1);
    expect(lowDecline).not.toHaveBeenCalled();
  });

  it('注销后释放优先级槽位，且重复注销幂等', async () => {
    const router = new PluginCommandRouter<void, string>();
    const dispose = router.register({
      pluginId: 'acme.alpha',
      route: 'ping',
      priority: 5,
      handler: () => 'alpha',
    });

    dispose();
    dispose(); // 幂等

    router.register({
      pluginId: 'acme.beta',
      route: 'ping',
      priority: 5,
      handler: () => 'beta',
    });
    expect(await router.dispatch('ping', undefined)).toBe('beta');

    expect(router.clear('acme.beta')).toBe(true);
    await expect(router.dispatch('ping', undefined)).rejects.toThrow(/未找到路由处理器/);
  });
});

describe('DynamicContribs 命令优先级与冲突校验', () => {
  it('同作用域同优先级跨插件重复注册动态命令显式报错，不同优先级可共存并按最高优先级解析', () => {
    const dynamic = new DynamicContribs();
    const manifestA = makeManifest('acme.alpha');
    const manifestB = makeManifest('acme.beta');

    dynamic.register('acme.alpha', manifestA, {
      kind: 'command',
      name: 'sync',
      title: 'Sync A',
      scope: 'global',
    });

    // 默认 priority=0，同 scope 冲突显式报错
    expect(() =>
      dynamic.register('acme.beta', manifestB, {
        kind: 'command',
        name: 'sync',
        title: 'Sync B',
        scope: 'global',
      })
    ).toThrowError(/命令路由冲突/);

    // 显式更高优先级允许注册，并胜出
    dynamic.register('acme.beta', manifestB, {
      kind: 'command',
      name: 'sync',
      title: 'Sync B High',
      scope: 'global',
      priority: 10,
    });
    expect(dynamic.resolveCommand('sync', 'global')).toEqual({
      pluginId: 'acme.beta',
      id: 'sync',
      title: 'Sync B High',
      scope: 'global',
      priority: 10,
    });

    // 非法 priority 显式报错
    expect(() =>
      dynamic.register('acme.alpha', manifestA, {
        kind: 'command',
        name: 'other',
        title: 'Other',
        priority: 1.5,
      })
    ).toThrowError(/priority/);
  });

  it('其它插件把本插件 id 当作 scope 时不能挡住本插件自己的默认同名命令', () => {
    const dynamic = new DynamicContribs();
    const owner = makeManifest('acme.alpha');
    const other = makeManifest('acme.beta');
    const squat = {
      kind: 'command' as const,
      name: 'foo',
      title: 'Squat',
      scope: '  acme.alpha  ',
    };

    const squatError = registrationError(() => dynamic.register('acme.beta', other, squat));
    const ownerError = registrationError(() =>
      dynamic.register('acme.alpha', owner, {
        kind: 'command',
        name: 'foo',
        title: 'Own',
      })
    );

    expect({
      squat: errorCode(squatError),
      owner: errorCode(ownerError),
      resolved: dynamic.resolveCommand('foo', 'acme.alpha')?.pluginId ?? null,
      squatterKept: dynamic.commandsFor('acme.beta').length,
    }).toEqual({
      squat: 'INVALID_ARGS',
      owner: undefined,
      resolved: 'acme.alpha',
      squatterKept: 0,
    });
    expect(dynamic.commandsFor('acme.alpha')).toEqual([
      {
        pluginId: 'acme.alpha',
        id: 'foo',
        title: 'Own',
        scope: 'acme.alpha',
        priority: 0,
      },
    ]);
  });

  it('本插件先注册后，其它插件不能用更高优先级占用本插件 id 这个 scope', () => {
    const dynamic = new DynamicContribs();
    const owner = makeManifest('acme.alpha');
    const other = makeManifest('acme.beta');

    dynamic.register('acme.alpha', owner, {
      kind: 'command',
      name: 'foo',
      title: 'Own',
      scope: 'acme.alpha',
    });
    const squatError = registrationError(() =>
      dynamic.register('acme.beta', other, {
        kind: 'command',
        name: 'foo',
        title: 'Squat',
        scope: 'acme.alpha',
        priority: 10,
      })
    );

    expect(errorCode(squatError)).toBe('INVALID_ARGS');
    expect(dynamic.resolveCommand('foo', 'acme.alpha')).toEqual({
      pluginId: 'acme.alpha',
      id: 'foo',
      title: 'Own',
      scope: 'acme.alpha',
      priority: 0,
    });
    expect(dynamic.commandsFor('acme.beta')).toEqual([]);
  });

  it('同一插件重复注册同一命令返回 INVALID_ARGS，命令仍只有第一条', () => {
    const dynamic = new DynamicContribs();
    const manifest = makeManifest('acme.alpha');
    dynamic.register('acme.alpha', manifest, {
      kind: 'command',
      name: 'foo',
      title: 'Once',
      scope: 'global',
    });
    const again = registrationError(() =>
      dynamic.register('acme.alpha', manifest, {
        kind: 'command',
        name: 'foo',
        title: 'Twice',
        scope: 'global',
        priority: 0,
      })
    );

    expect({
      code: errorCode(again),
      commands: dynamic.commandsFor('acme.alpha'),
    }).toEqual({
      code: 'INVALID_ARGS',
      commands: [
        {
          pluginId: 'acme.alpha',
          id: 'foo',
          title: 'Once',
          scope: 'global',
          priority: 0,
        },
      ],
    });
    expect(dynamic.resolveCommand('foo', 'global')?.title).toBe('Once');
  });

  it('真正共享的 scope 里，别的插件同名同优先级仍然是 ROUTE_PRIORITY_CONFLICT', () => {
    const dynamic = new DynamicContribs();
    dynamic.register('acme.alpha', makeManifest('acme.alpha'), {
      kind: 'command',
      name: 'sync',
      title: 'Sync A',
      scope: 'global',
    });
    const conflict = registrationError(() =>
      dynamic.register('acme.beta', makeManifest('acme.beta'), {
        kind: 'command',
        name: 'sync',
        title: 'Sync B',
        scope: 'global',
      })
    );

    expect(errorCode(conflict)).toBe('ROUTE_PRIORITY_CONFLICT');
    expect(dynamic.resolveCommand('sync', 'global')?.pluginId).toBe('acme.alpha');
    expect(dynamic.commandsFor('acme.beta')).toEqual([]);
  });
});
