import type { ExtensionPluginSummary } from '@shared/extensionPlugins/types';
import { describe, expect, it } from 'vitest';
import { pluginSettingsPages } from './settingsPages';

const plugin = (over: Partial<ExtensionPluginSummary>): ExtensionPluginSummary =>
  ({
    id: 'acme.board',
    name: 'Acme Board',
    build: 'b1',
    state: 'enabled',
    configurable: false,
    ...over,
  }) as ExtensionPluginSummary;

describe('pluginSettingsPages', () => {
  it('只列已启用且声明了设置页的插件，保持插件顺序', () => {
    const page = { title: 'Board', entry: 'page.html' };
    expect(
      pluginSettingsPages([
        plugin({ id: 'a.off', state: 'disabled', settingsPage: page }),
        plugin({ id: 'a.crashed', state: 'crashed', settingsPage: page }),
        plugin({ id: 'a.none' }),
        plugin({
          id: 'b.on',
          name: 'B',
          configurable: true,
          settingsPage: { title: 'B 设置', icon: 'gear.svg', entry: 'b.html' },
        }),
        plugin({ id: 'a.on', settingsPage: page }),
      ])
    ).toEqual([
      {
        pluginId: 'b.on',
        pluginName: 'B',
        build: 'b1',
        title: 'B 设置',
        icon: 'gear.svg',
        entry: 'b.html',
        configurable: true,
      },
      {
        pluginId: 'a.on',
        pluginName: 'Acme Board',
        build: 'b1',
        title: 'Board',
        entry: 'page.html',
        configurable: false,
      },
    ]);
  });

  it('卸载后不在列表里，入口随之消失', () => {
    expect(pluginSettingsPages([])).toEqual([]);
  });
});
