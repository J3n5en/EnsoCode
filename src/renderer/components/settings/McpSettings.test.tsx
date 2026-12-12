import type { AssetOccupancyRow, McpServerEntry } from '@shared/types';
import { MotionGlobalConfig } from 'framer-motion';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpServerStatus } from '@/stores/mcpStatus';
import { McpSettings } from './McpSettings';
import { SettingsLeaveGuardProvider } from './settingsLeaveGuard';

const fsServer: McpServerEntry = {
  id: 'mcp-1',
  name: 'Filesystem',
  description: 'Access workspace files',
  enabled: true,
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem'],
  source: 'user',
};

const linearServer: McpServerEntry = {
  id: 'mcp-2',
  name: 'Linear',
  enabled: true,
  transport: 'http',
  url: 'https://mcp.linear.app/sse',
  loadMode: 'deferred',
  source: 'Cursor',
};

const harness = vi.hoisted(() => ({
  servers: [] as McpServerEntry[],
  statuses: {} as Record<string, McpServerStatus>,
  authorized: {} as Record<string, boolean>,
  pending: {} as Record<string, true>,
  occupancyRows: {} as Record<string, AssetOccupancyRow>,
  removeMcpServer: vi.fn(),
  updateMcpServer: vi.fn(),
  setMcpServersEnabled: vi.fn(),
  setMcpServersLoadMode: vi.fn(),
  authorize: vi.fn(async (_id: string) => {}),
  revoke: vi.fn(async (_id: string) => {}),
  /** 编辑器替身：切模式是否放行、切过哪些模式、挂载过几次 */
  switchOk: true,
  switchCalls: [] as string[],
  editorMounts: 0,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params
        ? Object.entries(params).reduce(
            (text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)),
            key
          )
        : key,
  }),
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({
      mcpServers: harness.servers,
      updateMcpServer: harness.updateMcpServer,
      setMcpServersEnabled: harness.setMcpServersEnabled,
      setMcpServersLoadMode: harness.setMcpServersLoadMode,
      removeMcpServer: harness.removeMcpServer,
    }),
}));

vi.mock('@/stores/mcpStatus', () => {
  const getState = () => ({
    statuses: harness.statuses,
    authorized: harness.authorized,
    pending: harness.pending,
    authorize: harness.authorize,
    revoke: harness.revoke,
    bind: () => () => {},
  });
  return {
    useMcpStatusStore: Object.assign(
      (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState }
    ),
  };
});

vi.mock('./LocalAssetImportDialog', () => ({ LocalAssetImportDialog: () => null }));
vi.mock('./McpEditDialog', async () => {
  const React = await import('react');
  type Mode = 'form' | 'json';
  return {
    McpEditDialog: () => null,
    McpServerEditor: ({
      server,
      initialMode,
      modeControl,
      onDirtyChange,
      onSaved,
      onCancel,
    }: {
      server: McpServerEntry | 'new';
      initialMode?: Mode;
      modeControl?: React.Ref<{ switchMode: (next: Mode) => boolean }>;
      onDirtyChange?: (dirty: boolean) => void;
      onSaved?: (serverId?: string) => void;
      onCancel?: () => void;
    }) => {
      const [mode, setMode] = React.useState<Mode>(initialMode ?? 'form');
      const [dirty, setDirty] = React.useState(false);
      React.useEffect(() => {
        harness.editorMounts += 1;
      }, []);
      React.useEffect(() => {
        onDirtyChange?.(dirty);
        return () => onDirtyChange?.(false);
      }, [dirty, onDirtyChange]);
      React.useImperativeHandle(modeControl, () => ({
        switchMode: (next: Mode) => {
          harness.switchCalls.push(next);
          if (harness.switchOk) setMode(next);
          return harness.switchOk;
        },
      }));
      return (
        <div
          data-mcp-editor=""
          data-server={server === 'new' ? 'new' : server.id}
          data-mode={modeControl ? mode : 'auto'}
        >
          <button
            type="button"
            data-editor-save=""
            onClick={() => onSaved?.(server === 'new' ? 'mcp-new' : server.id)}
          >
            Save
          </button>
          <button type="button" data-editor-edit="" onClick={() => setDirty(true)}>
            Edit
          </button>
          {onCancel && (
            <button type="button" data-editor-cancel="" onClick={onCancel}>
              Cancel
            </button>
          )}
        </div>
      );
    },
  };
});
vi.mock('./NewSessionBadge', () => ({ NewSessionBadge: () => null }));
vi.mock('./OccupancyMark', () => ({
  enabledOccupancyTotal: (ids: readonly string[], rows: Record<string, AssetOccupancyRow>) =>
    ids.reduce((sum, id) => sum + (rows[id]?.tokens ?? 0), 0),
  OccupancyEnabledTotal: ({ tokens }: { tokens: number }) =>
    tokens > 0 ? <span data-occupancy-total="">{tokens}</span> : null,
  OccupancyMark: ({ row }: { row?: AssetOccupancyRow }) => (
    <span data-occupancy-mark="">{row?.tokens ?? '—'}</span>
  ),
  useOccupancyRows: () => ({ rows: harness.occupancyRows, pending: false }),
}));
vi.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    onClick,
    'aria-label': ariaLabel,
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    'aria-label'?: string;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-label={ariaLabel}
      aria-checked={checked === true}
      onClick={(event) => {
        onClick?.(event);
        onCheckedChange?.(!checked);
      }}
    />
  ),
}));
vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
  }: {
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked === true}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    confirmLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <p>{title}</p>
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

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true;
  harness.servers = [fsServer];
  harness.statuses = {};
  harness.authorized = {};
  harness.pending = {};
  harness.occupancyRows = {};
  harness.removeMcpServer.mockReset();
  harness.updateMcpServer.mockReset();
  harness.setMcpServersEnabled.mockReset();
  harness.setMcpServersLoadMode.mockReset();
  harness.authorize.mockReset();
  harness.revoke.mockReset();
  harness.switchOk = true;
  harness.switchCalls = [];
  harness.editorMounts = 0;
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  MotionGlobalConfig.skipAnimations = false;
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('McpSettings', () => {
  it('requires confirmation before deleting the inspected MCP server', async () => {
    await act(async () => root.render(<McpSettings />));

    const deleteButton = container.querySelector(
      'button[aria-label="Delete"]'
    ) as HTMLButtonElement | null;
    expect(deleteButton).not.toBeNull();

    await act(async () => deleteButton?.click());
    expect(harness.removeMcpServer).not.toHaveBeenCalled();
    expect(container.querySelector('[data-confirm-dialog]')?.textContent).toContain(
      'Delete MCP server?'
    );

    const confirmAccept = container.querySelector('[data-confirm-accept]') as HTMLButtonElement;
    await act(async () => confirmAccept.click());
    expect(harness.removeMcpServer).toHaveBeenCalledWith('mcp-1');
  });

  it('switches inspected servers, tabs, and updates load mode', async () => {
    harness.servers = [fsServer, linearServer];
    await act(async () => root.render(<McpSettings />));

    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');
    const loadModeRow = container.querySelector('[data-settings-row="mcp.load-mode"]');
    expect(loadModeRow).not.toBeNull();

    const onDemandRadio = [...(loadModeRow?.querySelectorAll('button[role="radio"]') ?? [])].find(
      (btn) => btn.textContent?.trim() === 'On demand'
    ) as HTMLButtonElement | undefined;
    await act(async () => onDemandRadio?.click());
    expect(harness.updateMcpServer).toHaveBeenCalledWith('mcp-1', { loadMode: 'deferred' });

    const secondItem = container.querySelector(
      '[data-settings-row="mcp.mcp-2"]'
    ) as HTMLElement | null;
    await act(async () => secondItem?.click());
    expect(container.querySelector('h2')?.textContent).toBe('Linear');

    const tabs = [...container.querySelectorAll('button[role="tab"]')] as HTMLButtonElement[];
    const configTab = tabs.find((btn) => btn.textContent?.trim() === 'Connection config');
    await act(async () => configTab?.click());
    const configEditor = container.querySelector('[data-mcp-editor]');
    expect(configEditor?.getAttribute('data-server')).toBe('mcp-2');
    expect(configEditor?.getAttribute('data-mode')).toBe('form');

    const jsonTab = tabs.find((btn) => btn.textContent?.trim() === 'JSON source');
    await act(async () => jsonTab?.click());
    const jsonEditor = container.querySelector('[data-mcp-editor]');
    expect(jsonEditor?.getAttribute('data-server')).toBe('mcp-2');
    expect(jsonEditor?.getAttribute('data-mode')).toBe('json');
  });

  it('filters master list by scope pills and clears active filters', async () => {
    harness.servers = [fsServer, linearServer];
    harness.statuses = {
      'mcp-1': { state: 'ready', toolCount: 6 },
      'mcp-2': { state: 'error', error: 'Connection refused' },
    };
    await act(async () => root.render(<McpSettings />));

    const attentionPill = [...container.querySelectorAll('button[aria-pressed]')].find((btn) =>
      btn.textContent?.includes('Needs attention')
    ) as HTMLButtonElement | undefined;
    await act(async () => attentionPill?.click());

    expect(container.querySelector('[data-settings-row="mcp.mcp-1"]')).toBeNull();
    expect(container.querySelector('[data-settings-row="mcp.mcp-2"]')).not.toBeNull();

    const checkConfigBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Check config'
    ) as HTMLButtonElement | undefined;
    await act(async () => checkConfigBtn?.click());
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-mode')).toBe('form');

    harness.statuses = {};
    await act(async () => root.render(<McpSettings />));
    expect(container.textContent).toContain('No results');

    const clearFilterBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Clear filter'
    ) as HTMLButtonElement | undefined;
    await act(async () => clearFilterBtn?.click());
    expect(container.querySelector('[data-settings-row="mcp.mcp-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-row="mcp.mcp-2"]')).not.toBeNull();
  });

  it('opens inline create editor in the inspector without stacking dialogs and selects created server on save', async () => {
    await act(async () => root.render(<McpSettings />));

    const addBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Add MCP server'
    ) as HTMLButtonElement | undefined;
    await act(async () => addBtn?.click());

    const editor = container.querySelector('[data-mcp-editor]');
    expect(editor?.getAttribute('data-server')).toBe('new');
    expect(editor?.getAttribute('data-mode')).toBe('auto');

    const cancelBtn = container.querySelector('[data-editor-cancel]') as HTMLButtonElement;
    await act(async () => cancelBtn.click());
    expect(container.querySelector('[data-mcp-editor]')).toBeNull();
    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');

    await act(async () => addBtn?.click());
    harness.servers = [
      fsServer,
      { ...linearServer, id: 'mcp-new', name: 'New MCP', loadMode: 'direct' },
    ];
    const saveBtn = container.querySelector('[data-editor-save]') as HTMLButtonElement;
    await act(async () => saveBtn.click());
    expect(container.querySelector('[data-mcp-editor]')).toBeNull();
    expect(container.querySelector('h2')?.textContent).toBe('New MCP');
  });

  it('preserves OAuth authorize and revoke flow for non-stdio servers even on error status', async () => {
    harness.servers = [linearServer];
    harness.statuses = { 'mcp-2': { state: 'error', error: 'Discovery failed' } };
    harness.authorize.mockImplementation(async (id: string) => {
      harness.authorized[id] = true;
    });
    await act(async () => root.render(<McpSettings />));

    const authButtons = [...container.querySelectorAll('button')].filter(
      (btn) => btn.textContent?.trim() === 'Authorize'
    ) as HTMLButtonElement[];
    expect(authButtons.length).toBeGreaterThan(0);

    await act(async () => authButtons[0]?.click());
    expect(harness.authorize).toHaveBeenCalledWith('mcp-2');
    expect(container.textContent).toContain(
      'Authorized. Conversations that already include this server can use it on the next message.'
    );

    const revokeBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Revoke authorization'
    ) as HTMLButtonElement | undefined;
    await act(async () => revokeBtn?.click());
    expect(harness.revoke).toHaveBeenCalledWith('mcp-2');
  });

  it('supports batch enable/disable without changing inspected server and renders deferred token savings summary', async () => {
    harness.servers = [fsServer, linearServer];
    harness.occupancyRows = {
      'mcp-1': { id: 'mcp-1', tokens: 800 },
      'mcp-2': { id: 'mcp-2', tokens: 2400 },
    };
    await act(async () => root.render(<McpSettings />));

    expect(container.textContent).toContain('On-demand saves 2.4K');
    expect(container.textContent).toContain('1 deferred');
    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');

    const checkbox = container.querySelector(
      'button[role="checkbox"][aria-label="Select Linear"]'
    ) as HTMLButtonElement;
    await act(async () => {
      checkbox.click();
    });
    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');
    expect(container.textContent).toContain('1 selected');

    const disableBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Disable'
    ) as HTMLButtonElement | undefined;
    await act(async () => disableBtn?.click());
    expect(harness.setMcpServersEnabled).toHaveBeenCalledWith(['mcp-2'], false);

    const clearBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Clear selection'
    ) as HTMLButtonElement | undefined;
    await act(async () => clearBtn?.click());
    expect(container.textContent).not.toContain('1 selected');
  });

  it('shows the direct tool count and serialized size, turning yellow then red past the budget', async () => {
    harness.servers = [fsServer, { ...linearServer, loadMode: 'direct' }, linearServer];
    const direct = (toolCount: number, bytes: number) => ({
      'mcp-1': { id: 'mcp-1', tokens: 4_000, toolCount, bytes },
      'mcp-2': { id: 'mcp-2', tokens: 1_000, toolCount: 2, bytes: 2_000 },
    });

    harness.occupancyRows = direct(5, 20_000);
    await act(async () => root.render(<McpSettings />));
    expect(container.textContent).toContain('7 direct tools · 21.5 KB');
    expect(container.textContent).toContain('Budget 128 / 150 KB');
    const ok = [...container.querySelectorAll('span')].find(
      (node) => node.textContent?.trim() === '7 direct tools · 21.5 KB'
    );
    expect(ok?.className).toContain('text-muted-foreground');

    harness.occupancyRows = direct(100, 120 * 1024);
    await act(async () => root.render(<McpSettings />));
    const warn = [...container.querySelectorAll('span')].find((node) =>
      node.textContent?.startsWith('102 direct tools')
    );
    expect(warn?.className).toContain('text-amber-600');

    harness.occupancyRows = direct(120, 160 * 1024);
    await act(async () => root.render(<McpSettings />));
    const over = [...container.querySelectorAll('span')].find((node) =>
      node.textContent?.startsWith('122 direct tools')
    );
    expect(over?.className).toContain('text-destructive');
  });

  it('batch sets the selected servers to on demand', async () => {
    harness.servers = [fsServer, { ...linearServer, loadMode: 'direct' }];
    await act(async () => root.render(<McpSettings />));

    const checkbox = container.querySelector(
      'button[role="checkbox"][aria-label="Select Linear"]'
    ) as HTMLButtonElement;
    await act(async () => {
      checkbox.click();
    });
    const onDemand = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Set on demand'
    ) as HTMLButtonElement | undefined;
    expect(onDemand).not.toBeUndefined();
    await act(async () => onDemand?.click());
    expect(harness.setMcpServersLoadMode).toHaveBeenCalledWith(['mcp-2'], 'deferred');
  });

  it('warns on a large always-loaded server and offers the switch to on demand', async () => {
    harness.servers = [fsServer];
    harness.occupancyRows = {
      'mcp-1': { id: 'mcp-1', tokens: 40_000, toolCount: 115, bytes: 96_000 },
    };
    await act(async () => root.render(<McpSettings />));

    expect(container.textContent).toContain(
      '115 tools are declared in every request. On demand keeps them out of the tool budget and out of the prompt until they are needed.'
    );
    const switchButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Set on demand'
    ) as HTMLButtonElement | undefined;
    await act(async () => switchButton?.click());
    expect(harness.updateMcpServer).toHaveBeenCalledWith('mcp-1', { loadMode: 'deferred' });
  });

  it('stays quiet about a small server and one already on demand', async () => {
    harness.servers = [fsServer, linearServer];
    harness.occupancyRows = {
      'mcp-1': { id: 'mcp-1', tokens: 4_000, toolCount: 8, bytes: 9_000 },
      'mcp-2': { id: 'mcp-2', tokens: 40_000, toolCount: 115, bytes: 96_000 },
    };
    await act(async () => root.render(<McpSettings />));
    expect(container.textContent).not.toContain('tools are declared in every request');
  });

  it('renders empty state with add and import CTAs when no servers exist', async () => {
    harness.servers = [];
    await act(async () => root.render(<McpSettings />));

    expect(container.textContent).toContain('No MCP servers yet');
    expect(container.textContent).toContain('Add MCP server');
    expect(container.textContent).toContain('Import from local apps');
  });

  const clickButton = async (label: string) => {
    const btn = [...container.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === label
    ) as HTMLButtonElement | undefined;
    expect(btn, label).not.toBeUndefined();
    await act(async () => btn?.click());
  };
  const loadModeRow = () => container.querySelector('[data-settings-row="mcp.load-mode"]');

  it('设置搜索命中 mcp.load-mode 时从 JSON 标签切回概览，选中项不变', async () => {
    harness.servers = [fsServer, linearServer];
    await act(async () => root.render(<McpSettings />));
    await act(async () =>
      (container.querySelector('[data-settings-row="mcp.mcp-2"]') as HTMLElement).click()
    );
    await clickButton('JSON source');
    expect(loadModeRow()).toBeNull();

    await act(async () => root.render(<McpSettings revealRowId="mcp.load-mode" />));
    expect(loadModeRow()).not.toBeNull();
    expect(container.querySelector('h2')?.textContent).toBe('Linear');

    // 行 id 定位后仍保留，用户之后照样能切走
    await clickButton('JSON source');
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-mode')).toBe('json');
  });

  it('设置搜索命中 mcp.load-mode 时退出新建并清掉藏住全部服务器的筛选', async () => {
    harness.servers = [fsServer];
    await act(async () => root.render(<McpSettings />));
    const deferredPill = [...container.querySelectorAll('button[aria-pressed]')].find((btn) =>
      btn.textContent?.includes('On demand')
    ) as HTMLButtonElement;
    await act(async () => deferredPill.click());
    expect(container.textContent).toContain('No results');
    await clickButton('Add MCP server');
    expect(loadModeRow()).toBeNull();

    await act(async () => root.render(<McpSettings revealRowId="mcp.load-mode" />));
    expect(container.querySelector('[data-mcp-editor]')).toBeNull();
    expect(loadModeRow()).not.toBeNull();
    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');
  });

  it('其他行的搜索命中不打断当前标签', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('JSON source');
    await act(async () => root.render(<McpSettings revealRowId="mcp.root" />));
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-mode')).toBe('json');
  });

  const activeTab = () =>
    container.querySelector('button[role="tab"][aria-selected="true"]')?.textContent?.trim();

  it('连接配置与 JSON 源码共用一个编辑器，切标签经编辑器换模式而不是重挂', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('Connection config');
    await clickButton('JSON source');
    await clickButton('Connection config');

    expect(harness.switchCalls).toEqual(['json', 'form']);
    expect(harness.editorMounts).toBe(1);
    expect(activeTab()).toBe('Connection config');
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-mode')).toBe('form');
  });

  it('编辑器拒绝换模式（JSON 不合法）时停在原标签', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('JSON source');
    harness.switchOk = false;
    await clickButton('Connection config');

    expect(harness.switchCalls).toEqual(['form']);
    expect(activeTab()).toBe('JSON source');
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-mode')).toBe('json');
  });

  it('在「已就绪」筛选下关掉当前服务器，详情仍停在它上面', async () => {
    harness.servers = [fsServer, linearServer];
    harness.statuses = {
      'mcp-1': { state: 'ready', toolCount: 3 },
      'mcp-2': { state: 'ready', toolCount: 5 },
    };
    await act(async () => root.render(<McpSettings />));
    const readyPill = [...container.querySelectorAll('button[aria-pressed]')].find((btn) =>
      btn.textContent?.includes('Ready')
    ) as HTMLButtonElement;
    await act(async () => readyPill.click());
    await act(async () =>
      (container.querySelector('[data-settings-row="mcp.mcp-2"]') as HTMLElement).click()
    );
    expect(container.querySelector('h2')?.textContent).toBe('Linear');

    harness.servers = [fsServer, { ...linearServer, enabled: false }];
    await act(async () => root.render(<McpSettings />));

    expect(container.querySelector('[data-settings-row="mcp.mcp-2"]')).toBeNull();
    expect(container.querySelector('h2')?.textContent).toBe('Linear');
  });

  it('主动换筛选时，被筛掉的选中项仍回落到列表里的第一项', async () => {
    harness.servers = [fsServer, linearServer];
    harness.statuses = { 'mcp-1': { state: 'ready', toolCount: 3 } };
    await act(async () => root.render(<McpSettings />));
    await act(async () =>
      (container.querySelector('[data-settings-row="mcp.mcp-2"]') as HTMLElement).click()
    );
    const readyPill = [...container.querySelectorAll('button[aria-pressed]')].find((btn) =>
      btn.textContent?.includes('Ready')
    ) as HTMLButtonElement;
    await act(async () => readyPill.click());
    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');
  });

  const editInEditor = () =>
    act(async () => (container.querySelector('[data-editor-edit]') as HTMLElement).click());
  const confirmTitle = () => container.querySelector('[data-confirm-dialog] p')?.textContent;
  const accept = () =>
    act(async () => (container.querySelector('[data-confirm-accept]') as HTMLElement).click());
  const cancel = () =>
    act(async () => (container.querySelector('[data-confirm-cancel]') as HTMLElement).click());

  it('编辑器有未保存改动时切回概览先确认：取消留在原标签，确认才切走', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('Connection config');
    await editInEditor();
    await clickButton('Overview');
    expect(confirmTitle()).toBe('Unsaved changes');
    expect(container.querySelector('[data-mcp-editor]')).not.toBeNull();

    await cancel();
    expect(activeTab()).toBe('Connection config');
    expect(container.querySelector('[data-mcp-editor]')).not.toBeNull();

    await clickButton('Overview');
    await accept();
    expect(activeTab()).toBe('Overview');
    expect(container.querySelector('[data-mcp-editor]')).toBeNull();
  });

  it('没改动时切回概览不弹确认', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('Connection config');
    await clickButton('Overview');
    expect(confirmTitle()).toBeUndefined();
    expect(activeTab()).toBe('Overview');
  });

  it('编辑器有未保存改动时换服务器、新建都先确认', async () => {
    harness.servers = [fsServer, linearServer];
    await act(async () => root.render(<McpSettings />));
    await clickButton('JSON source');
    await editInEditor();

    await act(async () =>
      (container.querySelector('[data-settings-row="mcp.mcp-2"]') as HTMLElement).click()
    );
    expect(confirmTitle()).toBe('Unsaved changes');
    expect(container.querySelector('h2')?.textContent).toBe('Filesystem');
    await cancel();

    await clickButton('Add MCP server');
    expect(confirmTitle()).toBe('Unsaved changes');
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-server')).toBe('mcp-1');

    await accept();
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-server')).toBe('new');
  });

  it('新建表单有改动时点别的服务器也先确认', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('Add MCP server');
    await editInEditor();
    await act(async () =>
      (container.querySelector('[data-settings-row="mcp.mcp-1"]') as HTMLElement).click()
    );
    expect(confirmTitle()).toBe('Unsaved changes');
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-server')).toBe('new');
  });

  it('编辑器有未保存改动时换筛选把它筛掉，详情仍留在它上面', async () => {
    harness.servers = [fsServer, linearServer];
    await act(async () => root.render(<McpSettings />));
    await clickButton('Connection config');
    await editInEditor();
    const deferredPill = [...container.querySelectorAll('button[aria-pressed]')].find((btn) =>
      btn.textContent?.includes('On demand')
    ) as HTMLButtonElement;
    await act(async () => deferredPill.click());
    expect(container.querySelector('[data-mcp-editor]')?.getAttribute('data-server')).toBe('mcp-1');
  });

  it('编辑器有未保存改动时，设置搜索命中 mcp.load-mode 也先确认', async () => {
    await act(async () => root.render(<McpSettings />));
    await clickButton('Connection config');
    await editInEditor();
    await act(async () => root.render(<McpSettings revealRowId="mcp.load-mode" />));
    expect(confirmTitle()).toBe('Unsaved changes');
    expect(container.querySelector('[data-mcp-editor]')).not.toBeNull();
    await accept();
    expect(container.querySelector('[data-settings-row="mcp.load-mode"]')).not.toBeNull();
  });

  it('有未保存改动时向设置导航登记离开提示，改动没了就撤销', async () => {
    const register = vi.fn();
    await act(async () =>
      root.render(
        <SettingsLeaveGuardProvider value={register}>
          <McpSettings />
        </SettingsLeaveGuardProvider>
      )
    );
    await clickButton('Connection config');
    expect(register).toHaveBeenLastCalledWith(null);
    await editInEditor();
    expect(register).toHaveBeenLastCalledWith(
      'Your edits to this MCP server have not been saved. Discard them?'
    );
    await clickButton('Overview');
    await accept();
    expect(register).toHaveBeenLastCalledWith(null);
  });
});
