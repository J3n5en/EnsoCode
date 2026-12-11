import { pluginInstallSettingsLink } from '@shared/extensionPlugins/pluginProtocol';
import { translate } from '@shared/i18n';
import { MotionGlobalConfig } from 'framer-motion';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takePendingDraft } from '@/plugins/draftBridge';
import { EnsoPluginsSettings as PluginsSettings } from './PluginsSettings';
import { PLUGIN_CREATE_PROMPT_KEY } from './pluginCreate';

const harness = vi.hoisted(() => ({
  logs: vi.fn(),
  artifacts: vi.fn(),
  list: vi.fn(),
  readme: vi.fn(async () => ({ ok: true as const, markdown: '# Mission Guide' })),
  marketList: vi.fn(async () => ({
    ok: true as const,
    stale: false,
    chinaMirror: false,
    plugins: [] as unknown[],
  })),
  setDevWatch: vi.fn(async () => ({ ok: true })),
  setPhonePush: vi.fn(async () => ({ ok: true })),
  configGet: vi.fn(async () => ({ ok: true as const, fields: [] as unknown[] })),
  marketStage: vi.fn(),
  restage: vi.fn(),
  commit: vi.fn(),
  discard: vi.fn(),
  setEnabled: vi.fn(async () => ({ ok: true })),
  addToast: vi.fn(),
  pluginLoggingEnabled: true,
  setPluginLoggingEnabled: vi.fn(),
  openSettings: vi.fn(),
  projects: [] as { id: string }[],
  activeId: null as string | null,
  activeProjectId: undefined as string | undefined,
  newConversation: vi.fn(async () => 'new-plugin-conversation' as string | null),
  closeSettings: vi.fn(),
  showCode: vi.fn(),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.addToast }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: Object.assign(
    (select: (state: unknown) => unknown) =>
      select({
        pluginAutoUpdate: true,
        setPluginAutoUpdate: vi.fn(),
        pluginLoggingEnabled: harness.pluginLoggingEnabled,
        setPluginLoggingEnabled: harness.setPluginLoggingEnabled,
        projects: harness.projects,
      }),
    {
      getState: () => ({
        projects: harness.projects,
      }),
    }
  ),
}));
vi.mock('@/stores/sessions', () => {
  const snapshot = () => ({
    activeId: harness.activeId,
    conversations:
      harness.activeId && harness.activeProjectId
        ? { [harness.activeId]: { projectId: harness.activeProjectId } }
        : {},
    newConversation: harness.newConversation,
  });
  return {
    useSessionsStore: Object.assign(
      (select: (state: ReturnType<typeof snapshot>) => unknown) => select(snapshot()),
      { getState: snapshot }
    ),
  };
});
vi.mock('@/stores/appView', () => ({
  openSettings: (...args: unknown[]) => harness.openSettings(...args),
  closeSettings: () => harness.closeSettings(),
}));
vi.mock('@/stores/bots/mode', () => ({
  showLocalCodeView: () => harness.showCode(),
}));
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
  // linkedom 读不回 textarea 的 value，挂到 data-value 上断言
  Textarea: ({ value, ...props }: ComponentProps<'textarea'>) => (
    <textarea {...props} data-value={value} />
  ),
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
vi.mock('./PluginMarket', () => ({
  usePluginMarket: ({
    installedKey,
    initialQuery = '',
  }: {
    installedKey: string;
    initialQuery?: string;
  }) => ({ installedKey, query: initialQuery }),
  MarketMasterPane: ({ market }: { market: { installedKey: string; query: string } }) => (
    <div data-market-master="" data-query={market.query} data-installed={market.installedKey} />
  ),
  MarketInspectorPane: ({
    market,
    disabled,
    onInstall,
  }: {
    market: { installedKey: string; query: string };
    disabled: boolean;
    onInstall: (id: string) => void;
  }) => (
    <div data-market-inspector="" data-query={market.query} data-installed={market.installedKey}>
      <button
        type="button"
        aria-label="market-install"
        disabled={disabled}
        onClick={() => onInstall('market.a')}
      />
    </div>
  ),
  PluginMarket: () => null,
}));
vi.mock('./PluginReadmeDialog', () => ({
  PluginReadmeBody: ({ pluginId, from }: { pluginId: string; from: string }) => (
    <div data-readme-body={pluginId} data-readme-from={from}>
      readme:{pluginId}
    </div>
  ),
}));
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
  build: 'b1',
  installedAt: 1,
  description: 'Coordinates background operations',
  state: 'enabled' as const,
  permissions: ['agent.tool', 'agent.observe'],
  tools: [],
  commands: [],
  views: [],
  fileViewers: [],
  statusItems: [],
  triggers: [],
  presets: [],
  hasRenderer: false,
  events: [
    { event: 'tool_call', mode: 'intercept' },
    { event: 'tool_result', mode: 'observe' },
  ],
  schedules: [{ id: 'observer', intervalSeconds: 60 }],
  resident: true,
  running: true,
  configurable: true,
  crossSessionInject: false,
  themes: [],
};

let root: Root;
let container: HTMLElement;

const stagedPreview = {
  token: 'tok-1',
  id: 'market.a',
  name: 'Market A',
  version: '1.0.0',
  description: '',
  permissions: ['agent.tool'],
  fsRead: [],
  fsWrite: [],
  netDomains: [],
  env: [],
  interop: [],
  resident: false,
  styles: false,
  hasRenderer: false,
  events: [],
  schedules: [],
  tools: [],
  mcpServers: [],
  mcpTools: [],
  viewEmbeds: [],
  warnings: [],
  expands: true,
};

const render = async () => {
  await act(async () => root.render(<PluginsSettings />));
};

const byLabel = (label: string) => {
  const found = [...container.querySelectorAll('button')].find(
    (element) => element.getAttribute('aria-label') === label
  );
  if (found) return found as HTMLElement;
  const row = [...container.querySelectorAll('[data-slot="settings-row"]')].find((element) =>
    [...element.querySelectorAll('label')].some((node) => node.textContent === label)
  );
  const button = row?.querySelector('button');
  expect(button, `button for label ${label}`).not.toBeUndefined();
  return button as HTMLElement;
};

const byText = (text: string) => {
  const found = [...container.querySelectorAll('button')].find((element) =>
    element.textContent?.startsWith(text)
  );
  expect(found, `button starting with ${text}`).not.toBeUndefined();
  return found as HTMLElement;
};

const tabByText = (text: string) => {
  const found = [...container.querySelectorAll('[role="tab"]')].find(
    (element) => element.textContent?.trim() === text
  );
  expect(found, `tab ${text}`).not.toBeUndefined();
  return found as HTMLElement;
};

const modeRadio = (prefix: string) => {
  const found = [...container.querySelectorAll('[role="radio"]')].find((element) =>
    element.textContent?.startsWith(prefix)
  );
  expect(found, `mode radio ${prefix}`).not.toBeUndefined();
  return found as HTMLElement;
};

beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('CSS', { escape: (s: string) => s });
  Object.assign(dom.window, {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    electronAPI: {
      extensionPlugins: {
        list: harness.list,
        registryNotice: async () => null,
        onChanged: () => () => {},
        logs: harness.logs,
        artifactsList: harness.artifacts,
        readme: harness.readme,
        marketList: harness.marketList,
        configGet: harness.configGet,
        setDevWatch: harness.setDevWatch,
        setPhonePush: harness.setPhonePush,
        marketStage: harness.marketStage,
        restage: harness.restage,
        commit: harness.commit,
        discard: harness.discard,
        setEnabled: harness.setEnabled,
      },
    },
  });
  harness.list.mockResolvedValue([plugin]);
  harness.logs.mockResolvedValue({ ok: true, text: 'plugin log line' });
  harness.artifacts.mockResolvedValue({ ok: true, artifacts: [] });
  harness.configGet.mockReset();
  harness.configGet.mockResolvedValue({ ok: true, fields: [] });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  MotionGlobalConfig.skipAnimations = true;
  vi.clearAllMocks();
  harness.list.mockResolvedValue([plugin]);
  await render();
});

afterEach(async () => {
  MotionGlobalConfig.skipAnimations = false;
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('ExtensionPluginsSection', () => {
  it('默认选中第一个已安装插件并在右侧详情展示权限、事件与运行控制，点选另一插件切换详情', async () => {
    const second = {
      ...plugin,
      id: 'local.second',
      name: 'Second Tool',
      installedAt: 2,
      permissions: ['ui.view'],
      events: [],
      schedules: [],
      resident: false,
      running: false,
      crossSessionInject: undefined,
    };
    harness.list.mockResolvedValue([plugin, second]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    expect(container.textContent).toContain('Mission Ops');
    expect(container.textContent).toContain('agent.tool');
    expect(container.textContent).toContain('事件 tool_call · 拦截');
    expect(container.textContent).toContain('允许向任意运行中的会话发送消息');

    const secondItem = container.querySelector('[data-plugin-id="local.second"]') as HTMLElement;
    await act(async () => secondItem.click());
    expect(container.textContent).toContain('ui.view');
    expect(container.textContent).not.toContain('事件 tool_call · 拦截');
  });

  it('只带主题 CSS 的插件不再声称无特殊权限', async () => {
    harness.list.mockResolvedValue([
      { ...plugin, permissions: [], themes: [{ id: 'lab', name: 'Lab', css: 'x.css' }] },
    ]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    expect(container.textContent).toContain('修改界面样式');
    expect(container.textContent).not.toContain('无特殊权限');
  });

  it('带界面模块的插件标为受信任界面代码', async () => {
    harness.list.mockResolvedValue([{ ...plugin, permissions: [], hasRenderer: true }]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    expect(container.textContent).toContain('受信任界面');
    expect(container.textContent).toContain('界面代码');
    expect(container.textContent).toContain('界面代码：运行在主界面里');
    expect(container.textContent).not.toContain('无特殊权限');
  });

  it('待授权更新新增界面模块时单独列出', async () => {
    harness.list.mockResolvedValue([
      { ...plugin, pendingVersion: '2.0.0', pendingPermissions: [], pendingRenderer: true },
    ]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    expect(container.textContent).toContain('待同意');
    expect(container.textContent).toContain('新增界面代码');
  });

  it('目录来源的插件可开开发模式，开着时标出并可切换', async () => {
    harness.list.mockResolvedValue([{ ...plugin, source: { kind: 'dir' }, devWatch: true }]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    expect(container.textContent).toContain('开发模式');
    await act(async () => byLabel('开发模式：目录改动后自动重装').click());
    expect(harness.setDevWatch).toHaveBeenCalledWith('local.missionops', false);
  });

  it('申请了通知的插件可单独关掉推手机，没申请的不显示开关', async () => {
    harness.list.mockResolvedValue([{ ...plugin, phonePush: true }]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    await act(async () => byLabel('通知推到手机').click());
    expect(harness.setPhonePush).toHaveBeenCalledWith('local.missionops', false);

    harness.list.mockResolvedValue([plugin]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.textContent).not.toContain('通知推到手机');
  });

  it('日志、配置、产出与使用说明都在右侧详情标签页就地展示，不开弹窗', async () => {
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();

    await act(async () => tabByText('Plugin logs').click());
    expect(harness.logs).toHaveBeenCalledWith('local.missionops');
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(container.textContent).toContain('plugin log line');

    await act(async () => tabByText('Configure').click());
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(container.textContent).toContain('Save');

    await act(async () => tabByText('产出文件').click());
    expect(harness.artifacts).toHaveBeenCalledWith('local.missionops');
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();

    await act(async () => tabByText('Usage guide').click());
    expect(container.querySelector('[data-readme-body="local.missionops"]')).not.toBeNull();
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
  });

  it('有设置页的插件在顶栏提供配置入口打开设置页，不显示内嵌配置标签；停用后入口消失', async () => {
    const open = vi.fn();
    const settingsPage = { title: 'Ops', entry: 'page.html' };
    harness.list.mockResolvedValue([{ ...plugin, configurable: true, settingsPage }]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<PluginsSettings onOpenSettingsPage={open} />));

    const tabLabels = [...container.querySelectorAll('[role="tab"]')].map((el) => el.textContent);
    expect(tabLabels).not.toContain('Configure');
    await act(async () => byLabel('Configure').click());
    expect(open).toHaveBeenCalledWith('local.missionops');
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();

    harness.list.mockResolvedValue([
      { ...plugin, state: 'disabled', configurable: false, settingsPage },
    ]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<PluginsSettings onOpenSettingsPage={open} />));
    const gear = [...container.querySelectorAll('button')].find(
      (element) => element.getAttribute('aria-label') === 'Configure'
    );
    expect(gear).toBeUndefined();
  });

  it('multiline 的字符串配置用多行框，普通字符串仍是单行', async () => {
    harness.configGet.mockResolvedValue({
      ok: true,
      fields: [
        {
          key: 'name',
          title: 'Name',
          description: '',
          secret: false,
          type: 'string',
          set: false,
        },
        {
          key: 'prompt',
          title: 'Prompt',
          description: '',
          secret: false,
          type: 'string',
          multiline: true,
          set: true,
          value: 'line1\nline2',
        },
      ],
    });

    await act(async () => tabByText('Configure').click());
    expect(container.querySelector('input[type="text"]')).not.toBeNull();
    expect(container.querySelector('textarea')?.getAttribute('data-value')).toBe('line1\nline2');
  });

  it('插件日志开关只在设置 → 日志页，插件页不再重复', async () => {
    await render();
    expect(container.textContent).not.toContain('Record plugin logs');
  });

  it('focusPluginId 深链切回已安装模式并选中目标插件的概览页', async () => {
    const second = { ...plugin, id: 'local.second', name: 'Second Tool', installedAt: 2 };
    harness.list.mockResolvedValue([plugin, second]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    await act(async () => modeRadio('Marketplace').click());
    expect(container.querySelector('[data-market-inspector]')).not.toBeNull();

    const scrolled: string[] = [];
    const proto = Object.getPrototypeOf(container) as { scrollIntoView?: unknown };
    const prevScroll = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute('data-plugin-id') ?? '');
    };
    const consumed = vi.fn();
    try {
      await act(async () =>
        root.render(
          <PluginsSettings focusPluginId="local.second" onFocusPluginConsumed={consumed} />
        )
      );
    } finally {
      proto.scrollIntoView = prevScroll;
    }
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(scrolled).toContain('local.second');
    expect(container.querySelector('[data-market-inspector]')).toBeNull();
    expect(
      container.querySelector('[data-plugin-id="local.second"]')?.getAttribute('aria-current')
    ).toBe('true');
  });

  it('requestedMarketQuery 深链直接切到市场模式并预填搜索词', async () => {
    const consumed = vi.fn();
    await act(async () =>
      root.render(
        <PluginsSettings
          requestedMarketQuery="telegram"
          onRequestedMarketQueryConsumed={consumed}
        />
      )
    );
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-market-master]')?.getAttribute('data-query')).toBe(
      'telegram'
    );
  });

  it.each(['plugins.installed', 'plugins.update-plugins-automatically'])(
    '设置搜索命中 %s 时从市场模式切回已安装，让目标行挂出来',
    async (rowId) => {
      await act(async () => modeRadio('Marketplace').click());
      expect(container.querySelector(`[data-settings-row="${rowId}"]`)).toBeNull();

      await act(async () => root.render(<PluginsSettings revealRowId={rowId} />));

      expect(container.querySelector('[data-market-inspector]')).toBeNull();
      expect(container.querySelector(`[data-settings-row="${rowId}"]`)).not.toBeNull();

      // 定位用的行 id 会一直留着，用户之后仍能切回市场
      await act(async () => modeRadio('Marketplace').click());
      expect(container.querySelector('[data-market-inspector]')).not.toBeNull();
    }
  );

  it('其他行的搜索命中不打断市场模式', async () => {
    await act(async () => modeRadio('Marketplace').click());
    await act(async () => root.render(<PluginsSettings revealRowId="plugins.installUrl" />));
    expect(container.querySelector('[data-market-inspector]')).not.toBeNull();
  });
});

describe('ExtensionPluginLogs', () => {
  const LOG = [
    '2026-11-06T12:29:34.080Z [info] started at /Users/me/plugin',
    '2026-11-06T12:48:54.789Z [warn] 已丢弃 3 行',
    '2026-11-06T13:15:49.129Z [error] renderer.call 失败： Error: 请先登录 Telegram',
    '    at Object.invoke (file:///Users/me/vendor/gramjs.mjs:2161:47198)',
    '',
  ].join('\n');

  const openLogs = async (text: string) => {
    harness.logs.mockResolvedValue({ ok: true, text });
    await act(async () => tabByText('Plugin logs').click());
  };
  const lines = () => [...container.querySelectorAll('[data-log-level]')];

  it('复制按钮把完整日志原文写入剪贴板', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await openLogs(LOG);
    await act(async () => byLabel('Copy').click());
    expect(writeText).toHaveBeenCalledWith(LOG);
  });

  it('空日志显示暂无日志，复制按钮禁用', async () => {
    await openLogs('');
    expect(container.textContent).toContain('No logs yet');
    expect(byLabel('Copy').hasAttribute('disabled')).toBe(true);
  });

  it('按行渲染：error 行与其续行带错误样式，warn 行带警告样式，info 行都没有', async () => {
    await openLogs(LOG);
    const rendered = lines();
    expect(rendered.map((line) => line.getAttribute('data-log-level'))).toEqual([
      'info',
      'warn',
      'error',
      'error',
    ]);
    expect(rendered[0]?.className).not.toMatch(/color-(warning|destructive)/);
    expect(rendered[1]?.className).toContain('color-warning');
    expect(rendered[2]?.className).toContain('color-destructive');
    expect(rendered[3]?.className).toBe(rendered[2]?.className);
  });

  it('行首时间戳单独渲染', async () => {
    await openLogs(LOG);
    const stamp = lines()[2]?.querySelector('[data-log-time]');
    expect(stamp?.textContent).toBe('2026-11-06T13:15:49.129Z');
    expect(lines()[3]?.querySelector('[data-log-time]')).toBeNull();
  });

  it('超大日志退回纯文本并提示', async () => {
    const big = Array.from(
      { length: 5001 },
      (_, i) => `2026-11-06T12:00:00.000Z [info] line-${i}`
    ).join('\n');
    await openLogs(big);
    expect(lines()).toHaveLength(0);
    expect(container.textContent).toContain('Log too large, showing plain text');
    expect(container.querySelector('pre')?.textContent).toBe(big);
  });

  it('开关关闭时日志面板显示未开启提示并提供开启入口', async () => {
    harness.pluginLoggingEnabled = false;
    harness.openSettings.mockClear();
    harness.setPluginLoggingEnabled.mockClear();
    await openLogs('');
    expect(container.textContent).toContain('Plugin logging is off');
    const enableBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Enable plugin logging')
    );
    expect(enableBtn).toBeDefined();
    await act(async () => (enableBtn as HTMLButtonElement).click());
    expect(harness.openSettings).toHaveBeenCalledWith({ category: 'logs', rowId: 'logs.root' });
    expect(harness.setPluginLoggingEnabled).not.toHaveBeenCalled();
    harness.pluginLoggingEnabled = true;
  });

  it('开关关闭时仍显示内存里的最近日志，并说明只在内存、重启丢失', async () => {
    harness.pluginLoggingEnabled = false;
    await openLogs(LOG);
    expect(container.textContent).toContain('Plugin logging is off');
    expect(container.textContent).toContain('Only recent logs are kept in memory');
    expect(lines()).toHaveLength(4);
    harness.pluginLoggingEnabled = true;
  });

  it('切到日志文件读文件末尾；开关关闭且文件为空时不显示空白日志区', async () => {
    harness.pluginLoggingEnabled = false;
    await openLogs(LOG);
    expect(harness.logs).toHaveBeenLastCalledWith('local.missionops');
    harness.logs.mockResolvedValue({ ok: true, text: '' });
    const fileOption = [...container.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent === 'Log file'
    ) as HTMLElement;
    await act(async () => fileOption.click());
    expect(harness.logs).toHaveBeenLastCalledWith('local.missionops', { file: true });
    expect(fileOption.getAttribute('aria-checked')).toBe('true');
    expect(lines()).toHaveLength(0);
    expect(container.textContent).not.toContain('No logs yet');
    harness.pluginLoggingEnabled = true;
  });
});

describe('插件市场安装', () => {
  const previewPane = () =>
    container.querySelector('[data-plugin-install-preview]') as HTMLElement | null;
  const marketInspectorWrapper = () =>
    container.querySelector('[data-market-inspector]')?.parentElement ?? null;
  const previewButton = (text: string) => {
    const found = [...(previewPane()?.querySelectorAll('button') ?? [])].find(
      (element) => element.textContent === text
    );
    expect(found, `preview button ${text}`).not.toBeUndefined();
    return found as HTMLElement;
  };
  const openAndInstall = async () => {
    await act(async () => modeRadio('Marketplace').click());
    await act(async () => byLabel('market-install').click());
  };
  /** 确认按钮出现后要等一小会儿才可点，防止连点/按住回车误确认 */
  const armConfirm = () =>
    act(async () => {
      vi.advanceTimersByTime(1000);
    });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    harness.marketStage.mockResolvedValue({ ok: true, preview: stagedPreview });
    harness.commit.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('点安装后留在市场模式，权限审查就地展示在右侧详情而不开弹窗', async () => {
    await openAndInstall();
    expect(harness.marketStage).toHaveBeenCalledWith('market.a');
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(previewPane()).not.toBeNull();
    expect(previewPane()?.textContent).toContain('Market A');
    expect(previewPane()?.textContent).toContain('label:agent.tool');
    expect(marketInspectorWrapper()?.hasAttribute('hidden')).toBe(true);
  });

  it('暂存失败时错误内联显示，市场详情保持可见', async () => {
    harness.marketStage.mockResolvedValue({ ok: false, error: '下载失败 boom' });
    await openAndInstall();
    expect(container.textContent).toContain('下载失败 boom');
    expect(previewPane()).toBeNull();
    expect(marketInspectorWrapper()?.hasAttribute('hidden')).toBe(false);
  });

  it('确认安装后回到市场详情并刷新已装状态，可接着装下一个', async () => {
    await openAndInstall();
    harness.list.mockResolvedValue([
      plugin,
      { ...plugin, id: 'market.a', name: 'Market A', version: '1.0.0' },
    ]);
    await armConfirm();
    await act(async () => previewButton('Install').click());
    expect(harness.commit).toHaveBeenCalledWith('tok-1');
    expect(harness.setEnabled).toHaveBeenCalledWith('market.a', true);
    expect(previewPane()).toBeNull();
    expect(marketInspectorWrapper()?.hasAttribute('hidden')).toBe(false);
    expect(
      container.querySelector('[data-market-inspector]')?.getAttribute('data-installed')
    ).toContain('market.a@1.0.0');
    expect(byLabel('market-install').hasAttribute('disabled')).toBe(false);
  });

  it('提交失败时错误内联显示，市场详情恢复可见', async () => {
    harness.commit.mockResolvedValue({ ok: false, error: '试载失败' });
    await openAndInstall();
    await armConfirm();
    await act(async () => previewButton('Install').click());
    expect(container.textContent).toContain('试载失败');
    expect(previewPane()).toBeNull();
    expect(marketInspectorWrapper()?.hasAttribute('hidden')).toBe(false);
  });

  it('确认按钮刚出现时点不动，连点或按住回车不会直接装上；取消随时可点', async () => {
    await openAndInstall();
    const install = previewButton('Install');
    expect(install.hasAttribute('disabled')).toBe(true);
    await act(async () => install.click());
    expect(harness.commit).not.toHaveBeenCalled();
    expect(previewButton('Cancel').hasAttribute('disabled')).toBe(false);
    await armConfirm();
    await act(async () => previewButton('Install').click());
    expect(harness.commit).toHaveBeenCalledWith('tok-1');
  });

  it('升级确认里标出新增的权限，并说明扩大授权要再允许一次', async () => {
    harness.marketStage.mockResolvedValue({
      ok: true,
      preview: {
        ...stagedPreview,
        version: '2.0.0',
        existingVersion: '1.0.0',
        expands: true,
        permissions: ['agent.tool', 'session.readAll'],
        addedPermissions: ['session.readAll'],
      },
    });
    await openAndInstall();
    const items = [...(previewPane()?.querySelectorAll('li') ?? [])];
    const line = (permission: string) =>
      items.find((item) => item.textContent?.includes(permission))?.textContent;
    expect(line('session.readAll')).toContain('Added');
    expect(line('agent.tool')).not.toContain('Added');
    expect(previewPane()?.textContent).toContain('This update asks for more than');
  });

  it('安装确认里列出要嵌入的外部页面 origin 与 ui.embed 权限', async () => {
    harness.marketStage.mockResolvedValue({
      ok: true,
      preview: {
        ...stagedPreview,
        permissions: ['ui.view', 'ui.embed'],
        viewEmbeds: ['http://127.0.0.1:6080'],
      },
    });
    await openAndInstall();
    expect(previewPane()?.textContent).toContain('label:ui.embed');
    expect(previewPane()?.textContent).toContain('http://127.0.0.1:6080');
  });

  it('安装确认列出 sessionOpen 声明的工具、MCP 与环境变量名', async () => {
    harness.marketStage.mockResolvedValue({
      ok: true,
      preview: {
        ...stagedPreview,
        sessionOpen: { tools: ['board_post'], mcpServers: ['board'], env: ['BOARD_ID'] },
      },
    });
    await openAndInstall();
    const text = previewPane()?.textContent ?? '';
    expect(text).toContain('会话打开时按会话追加');
    for (const name of ['board_post', 'board', 'BOARD_ID']) expect(text).toContain(name);
  });

  it('扩大授权的升级确认后进入待授权，市场按待授权状态刷新', async () => {
    harness.marketStage.mockResolvedValue({
      ok: true,
      preview: { ...stagedPreview, version: '2.0.0', existingVersion: '1.0.0', expands: true },
    });
    await openAndInstall();
    harness.list.mockResolvedValue([
      plugin,
      { ...plugin, id: 'market.a', version: '1.0.0', pendingVersion: '2.0.0' },
    ]);
    await armConfirm();
    await act(async () => previewButton('Install').click());
    expect(harness.setEnabled).not.toHaveBeenCalled();
    // 还没装上新版：不报「已安装」，由 Main 的待授权通知提示去允许
    expect(harness.addToast).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-market-inspector]')?.getAttribute('data-installed')
    ).toContain('market.a@1.0.0>2.0.0');
  });

  it('取消确认丢弃暂存并回到市场详情', async () => {
    await openAndInstall();
    await act(async () => previewButton('Cancel').click());
    expect(harness.discard).toHaveBeenCalledWith('tok-1');
    expect(previewPane()).toBeNull();
    expect(marketInspectorWrapper()?.hasAttribute('hidden')).toBe(false);
  });

  it('有未确认的市场暂存时切回已安装模式会丢弃它', async () => {
    await openAndInstall();
    await act(async () => modeRadio('Installed').click());
    expect(harness.discard).toHaveBeenCalledWith('tok-1');
    expect(previewPane()).toBeNull();
    expect(container.querySelector('[data-market-inspector]')).toBeNull();
  });

  it('市场暂存途中切回已安装模式，晚到的结果被丢弃而不显示确认面板', async () => {
    let resolve: (value: unknown) => void = () => {};
    harness.marketStage.mockReturnValue(new Promise((r) => (resolve = r)));
    await openAndInstall();
    expect(byLabel('market-install').hasAttribute('disabled')).toBe(true);
    await act(async () => modeRadio('Installed').click());
    await act(async () => resolve({ ok: true, preview: stagedPreview }));
    expect(harness.discard).toHaveBeenCalledWith('tok-1');
    expect(previewPane()).toBeNull();
  });

  it('从已装列表重装就地展示权限审查面板，不弹多余对话框', async () => {
    harness.list.mockResolvedValue([{ ...plugin, source: { kind: 'dir' } }]);
    harness.restage.mockResolvedValue({ ok: true, preview: { ...stagedPreview, id: plugin.id } });
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    await act(async () => byLabel('Reinstall from source').click());
    expect(harness.restage).toHaveBeenCalledWith('local.missionops');
    expect(container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(previewPane()?.textContent).toContain('Market A');
  });
});

describe('已安装插件排序', () => {
  const installed = [
    { ...plugin, id: 'p.beta', name: 'Beta', installedAt: 3, state: 'disabled' as const },
    { ...plugin, id: 'p.charlie', name: 'Charlie', installedAt: 2, state: 'crashed' as const },
    { ...plugin, id: 'p.alpha', name: 'Alpha', installedAt: 1, state: 'enabled' as const },
  ];

  const memoryStorage = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));
    return {
      getItem: vi.fn((key: string) => data.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        data.set(key, value);
      }),
    };
  };

  const shownOrder = () =>
    [...container.querySelectorAll('[data-plugin-id]')].map((row) =>
      row.getAttribute('data-plugin-id')
    );

  const remount = async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
  };

  beforeEach(() => {
    harness.list.mockResolvedValue(installed);
  });

  it('默认按安装先后显示，和升级前 Main 返回的顺序一致', async () => {
    vi.stubGlobal('localStorage', memoryStorage());
    await remount();
    expect(shownOrder()).toEqual(['p.alpha', 'p.charlie', 'p.beta']);
  });

  it('换到安装时间时最新在前，点方向按钮反转', async () => {
    vi.stubGlobal('localStorage', memoryStorage());
    await remount();

    await act(async () => byText('Name').click());
    expect(shownOrder()).toEqual(['p.alpha', 'p.beta', 'p.charlie']);

    await act(async () => byText('Install time').click());
    expect(shownOrder()).toEqual(['p.beta', 'p.charlie', 'p.alpha']);

    await act(async () => byLabel('Descending').click());
    expect(shownOrder()).toEqual(['p.alpha', 'p.charlie', 'p.beta']);
    expect(byLabel('Ascending')).toBeTruthy();
  });

  it('选择写进 localStorage，重新打开设置页沿用', async () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    await remount();

    await act(async () => byText('Enabled state').click());
    await act(async () => byLabel('Ascending').click());
    const [storedKey, storedValue] = storage.setItem.mock.lastCall ?? [];
    expect(storedKey).toBe('enso-plugin-sort');
    expect(JSON.parse(storedValue ?? 'null')).toEqual({ key: 'state', direction: 'desc' });
    expect(shownOrder()).toEqual(['p.beta', 'p.charlie', 'p.alpha']);

    await remount();
    expect(shownOrder()).toEqual(['p.beta', 'p.charlie', 'p.alpha']);
  });
});

describe('enso://install-plugin 深链', () => {
  it('高亮落在「从链接安装」那一行：链接已填入输入框并聚焦，不是页头，且提交按钮是该区最后一个按钮', async () => {
    const source = 'https://github.com/owner/repo';
    const link = pluginInstallSettingsLink(source);
    const stageFromUrl = vi.fn(async () => ({ ok: false as const, error: 'offline' }));
    Object.assign(window.electronAPI.extensionPlugins, { stageFromUrl });
    const focused: Element[] = [];
    const focus = vi.spyOn(window.HTMLElement.prototype, 'focus').mockImplementation(function (
      this: HTMLElement
    ) {
      focused.push(this);
    });
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<PluginsSettings requestedInstallUrl={source} />));
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));

    const row = container.querySelector(`[data-settings-row="${link.rowId}"]`);
    expect(row?.tagName).not.toBe('HEADER');
    const input = row?.querySelector('input');
    expect((input as HTMLInputElement | null | undefined)?.value).toBe(source);
    expect(focused).toContain(input);
    expect(stageFromUrl).toHaveBeenCalledWith(source);
    const buttons = [...(row?.querySelectorAll('button') ?? [])];
    expect(buttons.at(-1)?.textContent).toBe('Install from URL');
    focus.mockRestore();
  });
});

describe('新建插件', () => {
  afterEach(() => {
    harness.projects = [];
    harness.activeId = null;
    harness.activeProjectId = undefined;
    takePendingDraft('new-plugin-conversation');
  });

  it('没有项目时按钮不可用，点击也不会建会话', async () => {
    harness.projects = [];
    harness.activeId = null;
    harness.activeProjectId = undefined;
    await render();
    const button = byText('New plugin');
    expect(button.hasAttribute('disabled')).toBe(true);
    await act(async () => button.click());
    expect(harness.newConversation).not.toHaveBeenCalled();
    expect(harness.closeSettings).not.toHaveBeenCalled();
  });

  it('用当前会话的项目新建对话，输入框只收到开场白，不发送', async () => {
    harness.activeId = 'current';
    harness.activeProjectId = 'proj-active';
    harness.projects = [{ id: 'proj-fallback' }];
    await render();
    const button = byText('New plugin');
    expect(button.hasAttribute('disabled')).toBe(false);
    await act(async () => button.click());
    expect(harness.newConversation).toHaveBeenCalledTimes(1);
    expect(harness.newConversation).toHaveBeenCalledWith('proj-active');
    expect(takePendingDraft('new-plugin-conversation')).toBe(PLUGIN_CREATE_PROMPT_KEY);
    expect(harness.showCode).toHaveBeenCalledTimes(1);
    expect(harness.closeSettings).toHaveBeenCalledTimes(1);
  });

  it('没有当前会话时用设置里的第一个项目', async () => {
    harness.activeId = null;
    harness.activeProjectId = undefined;
    harness.projects = [{ id: 'proj-fallback' }];
    await render();
    await act(async () => byText('New plugin').click());
    expect(harness.newConversation).toHaveBeenCalledWith('proj-fallback');
    expect(takePendingDraft('new-plugin-conversation')).toBe('Create a new EnsoCode plugin that ');
  });

  it('创建失败时不预填，也不离开设置页', async () => {
    harness.activeId = 'current';
    harness.activeProjectId = 'proj-active';
    harness.newConversation.mockResolvedValueOnce(null);
    await render();
    await act(async () => byText('New plugin').click());
    expect(takePendingDraft('new-plugin-conversation')).toBeUndefined();
    expect(harness.closeSettings).not.toHaveBeenCalled();
    expect(harness.showCode).not.toHaveBeenCalled();
  });

  it('中文开场白与按钮文案', () => {
    expect(translate('zh', 'New plugin')).toBe('新建插件');
    expect(translate('en', 'New plugin')).toBe('New plugin');
    expect(translate('zh', PLUGIN_CREATE_PROMPT_KEY)).toBe('新建一个 EnsoCode 插件，用来');
    expect(translate('en', PLUGIN_CREATE_PROMPT_KEY)).toBe('Create a new EnsoCode plugin that ');
  });
});
