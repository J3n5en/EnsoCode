import type { ExtensionPluginManifest } from '@shared/extensionPlugins/manifest';
import { describe, expect, it } from 'vitest';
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

function errorCode(register: () => void): string | undefined {
  try {
    register();
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
}

describe('DynamicContribs 动态命令', () => {
  it('其它插件先注册同名命令（哪怕带上本插件 id 作 scope）也挡不住本插件自己的命令', () => {
    const dynamic = new DynamicContribs();
    const squat = errorCode(() =>
      dynamic.register('acme.beta', makeManifest('acme.beta'), {
        kind: 'command',
        name: 'foo',
        title: 'Squat',
        scope: 'acme.alpha',
      })
    );
    const owner = errorCode(() =>
      dynamic.register('acme.alpha', makeManifest('acme.alpha'), {
        kind: 'command',
        name: 'foo',
        title: 'Own',
      })
    );

    expect(squat).toBeUndefined();
    expect(owner).toBeUndefined();
    expect(dynamic.commandsFor('acme.alpha').map((command) => command.title)).toEqual(['Own']);
  });

  it('同一插件重复注册同一命令返回 INVALID_ARGS，只保留第一条', () => {
    const dynamic = new DynamicContribs();
    const manifest = makeManifest('acme.alpha');
    dynamic.register('acme.alpha', manifest, { kind: 'command', name: 'foo', title: 'Once' });

    const again = errorCode(() =>
      dynamic.register('acme.alpha', manifest, { kind: 'command', name: 'foo', title: 'Twice' })
    );

    expect(again).toBe('INVALID_ARGS');
    expect(dynamic.commandsFor('acme.alpha').map((command) => command.title)).toEqual(['Once']);
  });
});
