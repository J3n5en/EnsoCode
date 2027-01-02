import type { ExtensionPluginSummary } from '@shared/extensionPlugins/types';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsContent } from './SettingsContent';

const harness = vi.hoisted(() => ({
  page: (name: string) => () => <div data-page={name}>{name}</div>,
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => false }));
vi.mock('@/hooks/useSettingsCatalog', () => ({ useSettingsCatalog: () => [] }));
vi.mock('@/stores/settings', () => {
  const state = { disabledBuiltinTools: [], botModeEnabled: false, secretaryEnabled: false };
  const useSettingsStore = (select: (s: typeof state) => unknown) => select(state);
  useSettingsStore.persist = { hasHydrated: () => true, onFinishHydration: () => () => {} };
  return { useSettingsStore };
});
// 沙箱 iframe 的握手不在这里测：只看设置页把哪个插件页面、用什么标题挂上
vi.mock('@/plugins/PluginView', () => ({
  PluginFrame: ({ pluginId, entry, title }: { pluginId: string; entry: string; title: string }) => (
    <iframe title={title} data-plugin-id={pluginId} data-entry={entry} />
  ),
}));
vi.mock('@/plugins/PluginIcon', () => ({ PluginIcon: () => <span /> }));
vi.mock('./PluginsSettings', () => ({
  EnsoPluginsSettings: harness.page('plugins'),
  ExtensionPluginConfigForm: ({ pluginId }: { pluginId: string }) => (
    <div data-config-form={pluginId} />
  ),
}));
vi.mock('./AgentTypesSettings', () => ({ AgentTypesSettings: harness.page('agents') }));
vi.mock('./AppearanceSettings', () => ({ AppearanceSettings: harness.page('appearance') }));
vi.mock('./BotSettings', () => ({ BotSettings: harness.page('bots') }));
vi.mock('./BotTemplatesSettings', () => ({ BotTemplatesSettings: harness.page('botTemplates') }));
vi.mock('./BuiltinToolsSettings', () => ({ BuiltinToolsSettings: harness.page('tools') }));
vi.mock('./ContactsSettings', () => ({ ContactsSettings: harness.page('contacts') }));
vi.mock('./ConversationSettings', () => ({ ConversationSettings: harness.page('conversation') }));
vi.mock('./RuntimeSettings', () => ({ RuntimeSettings: harness.page('runtime') }));
vi.mock('./TerminalSettings', () => ({ TerminalSettings: harness.page('terminal') }));
vi.mock('./DevicesSettings', () => ({ DevicesSettings: harness.page('phone') }));
vi.mock('./ExperimentalSettings', () => ({ ExperimentalSettings: harness.page('experimental') }));
vi.mock('./GeneralSettings', () => ({ GeneralSettings: harness.page('general') }));
vi.mock('./InstructionsSettings', () => ({ InstructionsSettings: harness.page('instructions') }));
vi.mock('./KeybindingsSettings', () => ({ KeybindingsSettings: harness.page('shortcuts') }));
vi.mock('./LogsSettings', () => ({ LogsSettings: harness.page('logs') }));
vi.mock('./McpSettings', () => ({ McpSettings: harness.page('mcp') }));
vi.mock('../memory/MemoryNotebook', () => ({ MemoryNotebook: harness.page('memoryNotebook') }));
vi.mock('./MemorySettings', () => ({ MemorySettings: harness.page('memory') }));
vi.mock('./PresetsSettings', () => ({ PresetsSettings: harness.page('presets') }));
vi.mock('./PrivacySettings', () => ({ PrivacySettings: harness.page('privacy') }));
vi.mock('./ProvidersSettings', () => ({ ProvidersSettings: harness.page('providers') }));
vi.mock('./RemindersSettings', () => ({ RemindersSettings: harness.page('reminders') }));
vi.mock('./ResourcesSettings', () => ({ ResourcesSettings: harness.page('resources') }));
vi.mock('./SecretarySettings', () => ({ SecretarySettings: harness.page('secretary') }));
vi.mock('./SkillsSettings', () => ({ SkillsSettings: harness.page('skills') }));
vi.mock('./SshSettings', () => ({ SshSettings: harness.page('ssh') }));
vi.mock('./UsageSettings', () => ({ UsageSettings: harness.page('usage') }));
vi.mock('./WorkflowsSettings', () => ({ WorkflowsSettings: harness.page('workflows') }));

const noop = () => {};

const plugin = (over: Partial<ExtensionPluginSummary>): ExtensionPluginSummary =>
  ({
    id: 'acme.board',
    name: 'Acme Board',
    build: 'b1',
    state: 'enabled',
    configurable: true,
    settingsPage: { title: 'Board settings', entry: 'settings.html' },
    ...over,
  }) as ExtensionPluginSummary;

let root: Root;
let container: HTMLElement;
let plugins: ExtensionPluginSummary[];
let changed: (() => void) | null;

const nav = () => container.querySelector('[data-enso="settings-nav"]') as HTMLElement;
const entry = () => nav().querySelector('[data-enso="settings-plugin-page"]') as HTMLElement | null;
const navButton = (label: string) =>
  [...nav().querySelectorAll('button')].find((el) => el.textContent?.trim() === label) as
    | HTMLElement
    | undefined;
const render = () =>
  act(async () =>
    root.render(
      <SettingsContent
        link={null}
        linkSeq={0}
        embedded={{
          initialCategory: 'general',
          onCategoryChange: noop,
          mobileDetail: true,
          onMobileDetailChange: noop,
          onBack: noop,
          navWidth: 260,
        }}
      />
    )
  );

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('CSS', { escape: (s: string) => s });
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  plugins = [plugin({})];
  changed = null;
  Object.assign(dom.window, {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    electronAPI: {
      sshConnections: { list: async () => [] },
      extensionPlugins: {
        list: async () => plugins,
        onChanged: (cb: () => void) => {
          changed = cb;
          return () => {
            changed = null;
          };
        },
      },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('插件设置页', () => {
  it('已启用插件的设置页挂在「Enso 插件」下，点开是配置表单加插件页面', async () => {
    await render();
    const current = () => [...nav().querySelectorAll('[aria-current="page"]')];
    expect(current()).toEqual([navButton('General')]);
    expect(entry()?.textContent).toBe('Board settings');
    expect(entry()?.getAttribute('data-plugin-id')).toBe('acme.board');
    await act(async () => entry()?.click());
    expect(current()).toEqual([entry()]);
    const content = container.querySelector('[data-enso="settings-content"]') as HTMLElement;
    expect(content.querySelector('h1')?.textContent).toBe('Board settings');
    expect(content.textContent).toContain('Acme Board');
    expect(content.querySelector('[data-config-form="acme.board"]')).toBeTruthy();
    const frame = content.querySelector('[data-enso="plugin-settings-page-view"] iframe');
    expect(frame?.getAttribute('title')).toBe('Board settings');
    expect(frame?.getAttribute('data-entry')).toBe('settings.html');
    expect(content.querySelector('[data-page="plugins"]')).toBeNull();
  });

  it('没有配置项时只有插件页面', async () => {
    plugins = [plugin({ configurable: false })];
    await render();
    await act(async () => entry()?.click());
    expect(container.querySelector('[data-config-form]')).toBeNull();
    expect(container.querySelector('iframe[title="Board settings"]')).toBeTruthy();
  });

  it('停用的插件没有入口', async () => {
    plugins = [plugin({ state: 'disabled' })];
    await render();
    expect(entry()).toBeNull();
  });

  it('插件被停用后入口消失，内容回到插件列表，重新启用也不跳回去', async () => {
    await render();
    await act(async () => entry()?.click());
    expect(container.querySelector('iframe')).toBeTruthy();
    plugins = [plugin({ state: 'disabled' })];
    await act(async () => changed?.());
    expect(entry()).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-page="plugins"]')).toBeTruthy();
    plugins = [plugin({})];
    await act(async () => changed?.());
    expect(entry()).toBeTruthy();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-page="plugins"]')).toBeTruthy();
  });

  it('点别的分类或「Enso 插件」本身离开设置页', async () => {
    await render();
    await act(async () => entry()?.click());
    await act(async () => navButton('Enso plugins')?.click());
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-page="plugins"]')).toBeTruthy();
  });

  it('插件换版后打开中的页面重建，列表只是刷新时不重建', async () => {
    await render();
    await act(async () => entry()?.click());
    const before = container.querySelector('iframe');
    const form = container.querySelector('[data-config-form]');
    await act(async () => changed?.());
    expect(container.querySelector('iframe')).toBe(before);
    plugins = [plugin({ build: 'b2' })];
    await act(async () => changed?.());
    const after = container.querySelector('iframe');
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    expect(container.querySelector('[data-config-form]')).not.toBe(form);
  });
});
