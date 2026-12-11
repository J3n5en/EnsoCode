import type { SettingsDeepLink } from '@shared/settingsDeepLink';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeSettings, openSettings, useAppViewStore } from '@/stores/appView';
import { SettingsContent } from './SettingsContent';
import { useSettingsLeaveGuard } from './settingsLeaveGuard';

const harness = vi.hoisted(() => ({
  page: (name: string) => () => <div data-page={name}>{name}</div>,
  dirty: false,
}));

/** 模拟一个有内联编辑器的设置页：dirty 时登记离开提示 */
function DirtyPresetsPage() {
  useSettingsLeaveGuard(harness.dirty ? 'Preset edits not saved' : null);
  return <div data-page="presets">presets</div>;
}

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
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description?: string;
    confirmLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <p data-confirm-description="">{description}</p>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));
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
vi.mock('./PresetsSettings', () => ({ PresetsSettings: DirtyPresetsPage }));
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

let root: Root;
let container: HTMLElement;

const nav = () => container.querySelector('[data-enso="settings-nav"]') as HTMLElement;
const navButton = (label: string) =>
  [...nav().querySelectorAll('button')].find((el) => el.textContent?.trim() === label) as
    | HTMLElement
    | undefined;
const page = () => container.querySelector('[data-page]')?.getAttribute('data-page');
const dialog = () => container.querySelector('[data-confirm-dialog]');
const render = (link: SettingsDeepLink | null = null, linkSeq = 0) =>
  act(async () =>
    root.render(
      <SettingsContent
        link={link}
        linkSeq={linkSeq}
        embedded={{
          initialCategory: 'presets',
          onCategoryChange: noop,
          mobileDetail: true,
          onMobileDetailChange: noop,
          onBack: closeSettings,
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
  harness.dirty = false;
  Object.assign(dom.window, {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    electronAPI: {
      sshConnections: { list: async () => [] },
      extensionPlugins: { list: async () => [], onChanged: () => () => {} },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('设置分类导航的离开守卫', () => {
  it('当前页没有未保存改动时直接切分类', async () => {
    await render();
    await act(async () => navButton('MCP Servers')?.click());
    expect(dialog()).toBeNull();
    expect(page()).toBe('mcp');
  });

  it('有未保存改动时切分类先确认：取消留在原页，确认才切走', async () => {
    harness.dirty = true;
    await render();
    await act(async () => navButton('MCP Servers')?.click());
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Unsaved changes');
    expect(dialog()?.querySelector('[data-confirm-description]')?.textContent).toBe(
      'Preset edits not saved'
    );
    expect(dialog()?.querySelector('[data-confirm-accept]')?.textContent).toBe('Discard changes');
    expect(page()).toBe('presets');

    await act(async () =>
      (container.querySelector('[data-confirm-cancel]') as HTMLElement).click()
    );
    expect(dialog()).toBeNull();
    expect(page()).toBe('presets');

    await act(async () => navButton('MCP Servers')?.click());
    await act(async () =>
      (container.querySelector('[data-confirm-accept]') as HTMLElement).click()
    );
    expect(page()).toBe('mcp');
  });

  it('点当前所在的分类不弹确认', async () => {
    harness.dirty = true;
    await render();
    await act(async () => navButton('Presets')?.click());
    expect(dialog()).toBeNull();
    expect(page()).toBe('presets');
  });

  it('深链跳到别的分类同样先确认', async () => {
    harness.dirty = true;
    await render();
    await render({ category: 'mcp', rowId: 'mcp.root' } as SettingsDeepLink, 1);
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Unsaved changes');
    expect(page()).toBe('presets');
    await act(async () =>
      (container.querySelector('[data-confirm-accept]') as HTMLElement).click()
    );
    expect(page()).toBe('mcp');
  });

  const settingsOpen = () => useAppViewStore.getState().settings !== null;

  it('有未保存改动时点返回关闭设置先确认：取消留在设置，确认才关', async () => {
    harness.dirty = true;
    openSettings();
    await render();
    await act(async () =>
      (container.querySelector('[data-enso="settings-back"]') as HTMLElement).click()
    );
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Unsaved changes');
    expect(settingsOpen()).toBe(true);

    await act(async () =>
      (container.querySelector('[data-confirm-cancel]') as HTMLElement).click()
    );
    expect(settingsOpen()).toBe(true);
    expect(page()).toBe('presets');

    await act(async () => closeSettings());
    await act(async () =>
      (container.querySelector('[data-confirm-accept]') as HTMLElement).click()
    );
    expect(settingsOpen()).toBe(false);
  });

  it('没有未保存改动时直接关闭设置', async () => {
    openSettings();
    await render();
    await act(async () => closeSettings());
    expect(dialog()).toBeNull();
    expect(settingsOpen()).toBe(false);
  });
});
