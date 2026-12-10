import type {
  ExtensionPluginInstallPreview,
  ExtensionPluginMarketEntry,
} from '@shared/extensionPlugins/types';
import { translate } from '@shared/i18n';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginMarket } from './PluginMarket';

const harness = vi.hoisted(() => ({
  marketList: vi.fn(),
  marketStage: vi.fn(),
  commit: vi.fn(),
  discard: vi.fn(),
  setEnabled: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.addToast }));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => <span>loading</span> }));
vi.mock('@/components/ui/progress', () => ({ Progress: () => <div /> }));
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/ui/input', () => ({
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
}));
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    onClick,
    ...props
  }: Omit<ComponentProps<'button'>, 'onClick'> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    onClick?: (event: React.MouseEvent) => void;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked === true}
      onClick={(event) => {
        onClick?.(event);
        onCheckedChange?.(checked !== true);
      }}
      {...props}
    />
  ),
}));
vi.mock('./kit', () => ({
  SettingsButton: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
  SettingsSearch: ({
    value,
    onValueChange,
    placeholder,
  }: {
    value: string;
    onValueChange: (next: string) => void;
    placeholder?: string;
  }) => (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(event) => onValueChange(event.target.value)}
    />
  ),
  SettingsSwitch: () => null,
}));
vi.mock('./PluginReadmeDialog', () => ({
  httpHomepage: () => null,
  PluginReadmeBody: () => null,
}));
vi.mock('@/plugins/pluginMeta', () => ({
  pluginPermissionLabel: (permission: string) => `label:${permission}`,
}));

const entry = (over: Partial<ExtensionPluginMarketEntry> = {}): ExtensionPluginMarketEntry => ({
  id: 'market.a',
  name: 'Market A',
  description: '',
  tier: 'community',
  tags: [],
  latest: '1.0.0',
  permissions: ['ui.view'],
  updateAvailable: false,
  ...over,
});

const preview = (
  over: Partial<ExtensionPluginInstallPreview> = {}
): ExtensionPluginInstallPreview => ({
  token: 'tok-a',
  id: 'market.a',
  name: 'Market A',
  version: '1.0.0',
  description: '',
  permissions: ['ui.view'],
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

let root: Root;
let container: HTMLElement;

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await act(async () => {});
};

const button = (text: string) => {
  const found = [...container.querySelectorAll('button')].find(
    (element) => element.textContent === text
  );
  expect(found).not.toBeUndefined();
  return found as HTMLElement;
};

/** 勾选、点「安装所选」、等确认键解锁后确认，跑完整批 */
const installSelected = async (name: string) => {
  const checkbox = container.querySelector(`[aria-label="选择 ${name}"]`) as HTMLElement | null;
  expect(checkbox).not.toBeNull();
  await act(async () => checkbox?.click());
  await act(async () => button('安装所选（1）').click());
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  await act(async () => button('安装').click());
  await flush();
};

const renderMarket = async (plugins: ExtensionPluginMarketEntry[]) => {
  harness.marketList.mockResolvedValue({ ok: true, stale: false, chinaMirror: false, plugins });
  await act(async () =>
    root.render(<PluginMarket disabled={false} installedKey="" onInstall={() => {}} />)
  );
  await flush();
};

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  Object.assign(dom.window, {
    electronAPI: {
      extensionPlugins: {
        marketList: harness.marketList,
        marketStage: harness.marketStage,
        commit: harness.commit,
        discard: harness.discard,
        setEnabled: harness.setEnabled,
        setMarketChinaMirror: vi.fn(),
      },
    },
  });
  harness.commit.mockResolvedValue({ ok: true });
  harness.discard.mockResolvedValue(undefined);
  harness.setEnabled.mockResolvedValue({ ok: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('插件市场批量安装：只授予确认面板展示过的能力', () => {
  it('权限与市场列出的一致、没有额外能力时，提交并启用', async () => {
    harness.marketStage.mockResolvedValue({ ok: true, preview: preview() });
    await renderMarket([entry()]);
    await installSelected('Market A');
    expect(harness.commit).toHaveBeenCalledWith('tok-a');
    expect(harness.setEnabled).toHaveBeenCalledWith('market.a', true);
  });

  it('新装的包透传了面板没展示的环境变量：丢弃暂存，不提交、不启用，并说明原因', async () => {
    harness.marketStage.mockResolvedValue({
      ok: true,
      preview: preview({ env: ['GITHUB_TOKEN'] }),
    });
    await renderMarket([entry()]);
    await installSelected('Market A');
    expect(harness.commit).not.toHaveBeenCalled();
    expect(harness.setEnabled).not.toHaveBeenCalled();
    expect(harness.discard).toHaveBeenCalledWith('tok-a');
    expect(container.textContent).toContain('GITHUB_TOKEN');
  });

  it('新装的包带了可改任意界面的主题 CSS：丢弃暂存，不提交、不启用', async () => {
    harness.marketStage.mockResolvedValue({ ok: true, preview: preview({ styles: true }) });
    await renderMarket([entry()]);
    await installSelected('Market A');
    expect(harness.commit).not.toHaveBeenCalled();
    expect(harness.setEnabled).not.toHaveBeenCalled();
    expect(harness.discard).toHaveBeenCalledWith('tok-a');
  });

  it('不扩大授权的更新沿用已同意的环境变量：照常提交，不改启用状态', async () => {
    harness.marketStage.mockResolvedValue({
      ok: true,
      preview: preview({ env: ['GITHUB_TOKEN'], existingVersion: '0.9.0', expands: false }),
    });
    await renderMarket([entry({ installedVersion: '0.9.0', updateAvailable: true })]);
    await installSelected('Market A');
    expect(harness.commit).toHaveBeenCalledWith('tok-a');
    expect(harness.setEnabled).not.toHaveBeenCalled();
    expect(harness.discard).not.toHaveBeenCalled();
  });
});
