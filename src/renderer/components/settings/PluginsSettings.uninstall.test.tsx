// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnsoPluginsSettings as PluginsSettings } from './PluginsSettings';

const harness = vi.hoisted(() => ({
  uninstall: vi.fn(async (_id: string): Promise<{ ok: boolean; error?: string }> => ({ ok: true })),
  approvePending: vi.fn(
    async (_id: string): Promise<{ ok: boolean; error?: string }> => ({ ok: true })
  ),
  addToast: vi.fn(),
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
            params[name] === undefined ? match : String(params[name])
          )
        : key,
    locale: 'en',
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.addToast }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: Object.assign(
    (select: (state: unknown) => unknown) =>
      select({
        pluginAutoUpdate: true,
        setPluginAutoUpdate: vi.fn(),
        pluginLoggingEnabled: true,
        setPluginLoggingEnabled: vi.fn(),
        projects: [],
      }),
    { getState: () => ({ projects: [] }) }
  ),
}));
vi.mock('@/stores/sessions', () => {
  const snapshot = () => ({ activeId: null, conversations: {}, newConversation: vi.fn() });
  return {
    useSessionsStore: Object.assign(
      (select: (state: ReturnType<typeof snapshot>) => unknown) => select(snapshot()),
      { getState: snapshot }
    ),
  };
});
vi.mock('@/stores/appView', () => ({ openSettings: vi.fn(), closeSettings: vi.fn() }));
vi.mock('@/stores/bots/mode', () => ({ showLocalCodeView: vi.fn() }));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/ui/input', () => ({
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
}));
vi.mock('@/components/ui/textarea', () => ({
  Textarea: (props: ComponentProps<'textarea'>) => <textarea {...props} />,
}));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => <span>loading</span> }));
vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
  }) => (
    <button
      type="button"
      aria-pressed={checked === true}
      onClick={() => onCheckedChange?.(checked !== true)}
      {...props}
    />
  ),
}));
vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectPopup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? <div data-dialog="open">{children}</div> : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
  DialogPanel: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('./PluginMarket', () => ({ PluginMarket: () => null }));
vi.mock('@/plugins/artifactViews', () => ({ PluginArtifactList: () => <div>artifacts</div> }));
vi.mock('@/plugins/pluginMeta', () => ({
  pluginPermissionLabel: (permission: string) => `label:${permission}`,
}));
vi.mock('@/plugins/configValue', () => ({ coerceConfigValue: () => '' }));
vi.mock('./NewSessionBadge', () => ({ NewSessionBadge: () => null }));
vi.mock('./RegistryNoticeBanner', () => ({ RegistryNoticeBanner: () => null }));

const plugin = {
  id: 'local.missionops',
  name: 'Mission Ops',
  version: '0.1.0',
  installedAt: 1,
  state: 'enabled' as const,
  permissions: ['agent.tool'],
  events: [],
  schedules: [],
  resident: false,
  running: false,
  configurable: false,
  themes: [],
};

const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const dialog = () => document.querySelector('[role="alertdialog"]');
const dialogButton = (text: string) => {
  const found = [...(dialog()?.querySelectorAll('button') ?? [])].find(
    (node) => node.textContent?.trim() === text
  );
  expect(found).not.toBeUndefined();
  return found as HTMLButtonElement;
};
const openConfirm = async () => {
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Uninstall"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger?.click());
  await settle(100);
};

let root: Root;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.uninstall.mockReset();
  harness.uninstall.mockResolvedValue({ ok: true });
  harness.addToast.mockReset();
  (window as unknown as Record<string, unknown>).electronAPI = {
    extensionPlugins: {
      list: vi.fn(async () => [plugin]),
      registryNotice: vi.fn(async () => null),
      onChanged: () => () => {},
      uninstall: harness.uninstall,
      approvePending: harness.approvePending,
      setEnabled: vi.fn(async () => ({ ok: true })),
      setPhonePush: vi.fn(async () => ({ ok: true })),
      setDevWatch: vi.fn(async () => ({ ok: true })),
      configGet: vi.fn(async () => ({ ok: true, fields: [] })),
      logs: vi.fn(async () => ({ ok: true, text: '' })),
      artifactsList: vi.fn(async () => ({ ok: true, artifacts: [] })),
    },
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<PluginsSettings />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

describe('卸载插件二次确认', () => {
  it('点卸载按钮只弹确认框，不直接卸载；标题与说明带插件名，焦点默认落在取消', async () => {
    expect(dialog()).toBeNull();
    await openConfirm();
    expect(harness.uninstall).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    const title = dialog()?.querySelector('[data-slot="alert-dialog-title"]')?.textContent;
    const description = dialog()?.querySelector(
      '[data-slot="alert-dialog-description"]'
    )?.textContent;
    expect(title).toBe('Uninstall "Mission Ops"?');
    expect(description).toContain('"Mission Ops" no longer loads');
    expect(document.activeElement?.textContent).toBe('Cancel');
  });

  it('点取消关闭确认框，插件不被卸载', async () => {
    await openConfirm();
    await act(async () => dialogButton('Cancel').click());
    await settle(300);
    expect(dialog()).toBeNull();
    expect(harness.uninstall).toHaveBeenCalledTimes(0);
  });

  it('点确认框里的卸载才调用卸载命令，且只调用一次', async () => {
    await openConfirm();
    await act(async () => dialogButton('Uninstall').click());
    await settle(300);
    expect(harness.uninstall).toHaveBeenCalledTimes(1);
    expect(harness.uninstall).toHaveBeenCalledWith('local.missionops');
    expect(dialog()).toBeNull();
    expect(harness.addToast).not.toHaveBeenCalled();
  });

  it('按 Esc 关闭确认框，插件不被卸载', async () => {
    await openConfirm();
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
    await settle(300);
    expect(dialog()).toBeNull();
    expect(harness.uninstall).toHaveBeenCalledTimes(0);
  });

  it('点确认框外部不会卸载，确认框保持打开', async () => {
    await openConfirm();
    const backdrop = document.querySelector('[data-slot="alert-dialog-backdrop"]');
    expect(backdrop).not.toBeNull();
    const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    await act(async () => {
      backdrop?.dispatchEvent(new Pointer('pointerdown', { bubbles: true }));
      backdrop?.dispatchEvent(new Pointer('pointerup', { bubbles: true }));
      backdrop?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle(300);
    expect(harness.uninstall).toHaveBeenCalledTimes(0);
    expect(dialog()).not.toBeNull();
  });

  it('确认后卸载失败时弹错误提示', async () => {
    harness.uninstall.mockResolvedValue({ ok: false, error: 'busy' });
    await openConfirm();
    await act(async () => dialogButton('Uninstall').click());
    await settle(300);
    expect(harness.addToast).toHaveBeenCalledWith({ type: 'error', title: 'busy' });
  });
});

describe('同意待授权更新', () => {
  const allow = () =>
    [...document.querySelectorAll('button')].find(
      (node) => node.textContent?.trim() === 'Allow'
    ) as HTMLButtonElement;

  beforeEach(async () => {
    harness.approvePending.mockReset();
    vi.mocked(window.electronAPI.extensionPlugins.list).mockResolvedValue([
      { ...plugin, pendingVersion: '0.2.0', pendingPermissions: ['ui.notify'] },
    ] as never);
    await act(async () => root.render(<PluginsSettings key="pending" />));
  });

  it('新版加载失败时弹出原因，可以再次同意', async () => {
    harness.approvePending.mockResolvedValue({ ok: false, error: '插件加载失败：boom' });
    await act(async () => allow().click());
    expect(harness.addToast).toHaveBeenCalledWith({
      type: 'error',
      title: '插件加载失败：boom',
    });
    expect(allow().disabled).toBe(false);
  });

  it('试加载期间不能重复同意', async () => {
    let finish!: (result: { ok: boolean }) => void;
    harness.approvePending.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const button = allow();
    await act(async () => button.click());
    await act(async () => button.click());
    expect(harness.approvePending).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true }));
    expect(harness.addToast).not.toHaveBeenCalled();
  });
});
