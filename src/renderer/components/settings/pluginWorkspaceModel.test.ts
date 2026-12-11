import type {
  ExtensionPluginInstallPreview,
  ExtensionPluginSummary,
} from '@shared/extensionPlugins/types';
import { describe, expect, it } from 'vitest';
import {
  availableInstalledTabs,
  countAttentionPlugins,
  filterInstalledPlugins,
  pluginStatusTone,
  resolveInspectorState,
  resolveInstalledTab,
  resolveSelectedId,
} from './pluginWorkspaceModel';

const makePlugin = (over: Partial<ExtensionPluginSummary> = {}): ExtensionPluginSummary => ({
  id: 'acme.demo',
  name: 'Acme Demo',
  version: '1.0.0',
  build: 'b1',
  installedAt: 1,
  description: 'A demo plugin',
  state: 'enabled',
  permissions: [],
  tools: [],
  commands: [],
  views: [],
  fileViewers: [],
  statusItems: [],
  themes: [],
  triggers: [],
  hasRenderer: false,
  configurable: false,
  presets: [],
  ...over,
});

const makePreview = (
  over: Partial<ExtensionPluginInstallPreview> = {}
): ExtensionPluginInstallPreview => ({
  token: 'tok-1',
  id: 'market.demo',
  name: 'Market Demo',
  version: '1.0.0',
  description: '',
  permissions: [],
  fsRead: [],
  fsWrite: [],
  netDomains: [],
  viewEmbeds: [],
  mcpServers: [],
  mcpTools: [],
  env: [],
  interop: [],
  resident: false,
  styles: false,
  events: [],
  schedules: [],
  tools: [],
  hasRenderer: false,
  warnings: [],
  expands: true,
  ...over,
});

describe('pluginStatusTone', () => {
  it('prioritizes crashed > pending > update > enabled > disabled', () => {
    expect(
      pluginStatusTone(
        makePlugin({ state: 'crashed', pendingVersion: '2.0.0', availableVersion: '2.1.0' })
      )
    ).toBe('crashed');
    expect(
      pluginStatusTone(
        makePlugin({ state: 'enabled', pendingVersion: '2.0.0', availableVersion: '2.1.0' })
      )
    ).toBe('pending');
    expect(pluginStatusTone(makePlugin({ state: 'disabled', availableVersion: '2.1.0' }))).toBe(
      'update'
    );
    expect(pluginStatusTone(makePlugin({ state: 'enabled' }))).toBe('enabled');
    expect(pluginStatusTone(makePlugin({ state: 'disabled' }))).toBe('disabled');
  });
});

describe('countAttentionPlugins', () => {
  it('counts each plugin needing attention once regardless of overlapping flags', () => {
    const plugins = [
      makePlugin({ id: 'ok', state: 'enabled' }),
      makePlugin({ id: 'off', state: 'disabled' }),
      makePlugin({ id: 'crash', state: 'crashed', availableVersion: '2.0.0' }),
      makePlugin({ id: 'pending', pendingVersion: '1.1.0' }),
      makePlugin({ id: 'update', availableVersion: '1.2.0' }),
    ];
    expect(countAttentionPlugins(plugins)).toBe(3);
    expect(countAttentionPlugins([])).toBe(0);
  });
});

describe('filterInstalledPlugins', () => {
  const plugins = [
    makePlugin({ id: 'enso.telegram', name: 'Telegram Bridge', description: 'Relay chats' }),
    makePlugin({ id: 'acme.board', name: 'Kanban Board', description: 'Track sprint tasks' }),
  ];

  it('returns all plugins when query is blank', () => {
    expect(filterInstalledPlugins(plugins, '   ').map((p) => p.id)).toEqual([
      'enso.telegram',
      'acme.board',
    ]);
  });

  it('matches id, name, or description case-insensitively', () => {
    expect(filterInstalledPlugins(plugins, 'TELEGRAM').map((p) => p.id)).toEqual(['enso.telegram']);
    expect(filterInstalledPlugins(plugins, 'kanban').map((p) => p.id)).toEqual(['acme.board']);
    expect(filterInstalledPlugins(plugins, 'sprint').map((p) => p.id)).toEqual(['acme.board']);
    expect(filterInstalledPlugins(plugins, 'no-such-plugin')).toEqual([]);
  });
});

describe('resolveSelectedId', () => {
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('prefers preferredId when present, then currentId, then first item', () => {
    expect(resolveSelectedId(items, 'b', 'c')).toBe('c');
    expect(resolveSelectedId(items, 'b', 'missing')).toBe('b');
    expect(resolveSelectedId(items, 'missing', null)).toBe('a');
    expect(resolveSelectedId(items, null)).toBe('a');
    expect(resolveSelectedId([], 'a', 'b')).toBeNull();
  });
});

describe('availableInstalledTabs & resolveInstalledTab', () => {
  it('includes config tab only when configurable without external settings page', () => {
    expect(availableInstalledTabs(makePlugin({ configurable: true }), false)).toEqual([
      'overview',
      'config',
      'logs',
      'artifacts',
      'guide',
    ]);
    expect(availableInstalledTabs(makePlugin({ configurable: true }), true)).toEqual([
      'overview',
      'logs',
      'artifacts',
      'guide',
    ]);
    expect(availableInstalledTabs(makePlugin({ configurable: false }), false)).toEqual([
      'overview',
      'logs',
      'artifacts',
      'guide',
    ]);
  });

  it('falls back to overview when current tab is unavailable', () => {
    const tabs = availableInstalledTabs(makePlugin({ configurable: false }), false);
    expect(resolveInstalledTab('logs', tabs)).toBe('logs');
    expect(resolveInstalledTab('config', tabs)).toBe('overview');
    expect(resolveInstalledTab('logs', [])).toBe('overview');
  });
});

describe('resolveInspectorState', () => {
  const p = makePlugin({ configurable: false });
  const preview = makePreview();

  it('prioritizes install-preview over both installed and market modes', () => {
    expect(
      resolveInspectorState({
        mode: 'market',
        preview,
        previewOrigin: 'market',
        selectedPlugin: p,
        tab: 'logs',
        hasExternalSettingsPage: false,
      })
    ).toEqual({ kind: 'install-preview', preview, origin: 'market' });
  });

  it('returns market state in market mode when no preview is active', () => {
    expect(
      resolveInspectorState({
        mode: 'market',
        preview: null,
        previewOrigin: 'market',
        selectedPlugin: p,
        tab: 'overview',
        hasExternalSettingsPage: false,
      })
    ).toEqual({ kind: 'market' });
  });

  it('resolves installed state with valid tab fallback and empty-installed when none selected', () => {
    expect(
      resolveInspectorState({
        mode: 'installed',
        preview: null,
        previewOrigin: 'installed',
        selectedPlugin: p,
        tab: 'config',
        hasExternalSettingsPage: false,
      })
    ).toEqual({ kind: 'installed', plugin: p, tab: 'overview' });

    expect(
      resolveInspectorState({
        mode: 'installed',
        preview: null,
        previewOrigin: 'installed',
        selectedPlugin: null,
        tab: 'overview',
        hasExternalSettingsPage: false,
      })
    ).toEqual({ kind: 'empty-installed' });
  });
});
