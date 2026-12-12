import { DEFAULT_MCP_CALL_TIMEOUT_MS, DEFAULT_MCP_CONNECT_TIMEOUT_MS } from '@shared/mcpTimeout';
import {
  budgetSizeLabel,
  budgetTone,
  DEFAULT_DIRECT_TOOL_BUDGET,
  suggestsOnDemand,
} from '@shared/mcpToolBudget';
import type { McpServerEntry, McpTransport } from '@shared/types';
import { formatTokens } from '@shared/usage/format';
import {
  ArrowLeft,
  HardDriveDownload,
  Loader2,
  Plug,
  Plus,
  ShieldCheck,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { type McpServerStatus, useMcpStatusStore } from '@/stores/mcpStatus';
import { useSettingsStore } from '@/stores/settings';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsPage,
  SettingsRow,
  SettingsSearch,
  SettingsSegmented,
  SettingsSwitch,
} from './kit';
import { LocalAssetImportDialog } from './LocalAssetImportDialog';
import { type McpEditorMode, type McpEditorModeControl, McpServerEditor } from './McpEditDialog';
import {
  canAuthorizeMcpServer,
  filterMcpServers,
  lookupMcpStatus,
  type McpFilterScope,
  type McpInspectorTab,
  type McpStatusTone,
  mcpScopeCounts,
  mcpStatusTone,
  resolveMcpInspectorView,
  resolveSelectedMcpId,
} from './mcpWorkspaceModel';
import { NewSessionBadge } from './NewSessionBadge';
import {
  enabledOccupancyTotal,
  OccupancyEnabledTotal,
  OccupancyMark,
  useOccupancyRows,
} from './OccupancyMark';
import { useConfirmLeave, useSettingsLeaveGuard } from './settingsLeaveGuard';

const FILTER_SCOPES: readonly McpFilterScope[] = ['all', 'ready', 'attention', 'deferred'];
const INSPECTOR_TABS: readonly McpInspectorTab[] = ['overview', 'config', 'json'];

const STATUS_DOT_CLASS: Record<McpStatusTone, string> = {
  ready: 'bg-emerald-500',
  connecting: 'bg-primary animate-pulse',
  unauthorized: 'bg-amber-500',
  error: 'bg-destructive',
  idle: 'bg-muted-foreground/35',
  disabled: 'bg-muted-foreground/35',
};

function transportWellLabel(transport: McpTransport): string {
  switch (transport) {
    case 'stdio':
      return 'CLI';
    case 'http':
      return 'HTTP';
    case 'sse':
      return 'SSE';
    default: {
      const _exhaustive: never = transport;
      return _exhaustive;
    }
  }
}

function serverEndpoint(server: McpServerEntry): string {
  return server.url ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ');
}

function McpTransportWell({
  transport,
  enabled,
  large = false,
}: {
  transport: McpTransport;
  enabled: boolean;
  large?: boolean;
}) {
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center bg-muted/60 font-mono font-medium tracking-tight ring-1 ring-foreground/[0.06] ring-inset',
        large ? 'size-11 rounded-xl text-[11px]' : 'size-8 rounded-lg text-[10px]',
        enabled ? 'text-foreground/85' : 'text-muted-foreground/70'
      )}
    >
      {transportWellLabel(transport)}
    </span>
  );
}

function McpStatusBadge({ status }: { status: McpServerStatus }) {
  const { t } = useI18n();
  if (status.state === 'connecting') {
    return (
      <Badge variant="outline" className="shrink-0 animate-pulse text-[11px] text-muted-foreground">
        {t('Connecting')}
      </Badge>
    );
  }
  if (status.state === 'ready') {
    return (
      <Badge variant="success" className="shrink-0 text-[11px]">
        {t('{{count}} tools', { count: status.toolCount ?? 0 })}
      </Badge>
    );
  }
  if (status.state === 'unauthorized') {
    return (
      <Badge variant="warning" className="shrink-0 text-[11px]">
        {t('Not authorized')}
      </Badge>
    );
  }
  if (status.state === 'idle') {
    return (
      <Badge variant="outline" className="shrink-0 text-[11px] text-muted-foreground">
        {t('Authorized, pending connection')}
      </Badge>
    );
  }
  return (
    <Badge variant="error" className="shrink-0 text-[11px]" title={status.error}>
      {t('Connection failed')}
    </Badge>
  );
}

function SummaryRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-2.5 text-[13px]">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right text-foreground/90">{children}</dd>
    </div>
  );
}

function McpServerListItem({
  server,
  status,
  active,
  checked,
  anySelected,
  onSelect,
  onToggleChecked,
}: {
  server: McpServerEntry;
  status?: McpServerStatus;
  active: boolean;
  checked: boolean;
  anySelected: boolean;
  onSelect: () => void;
  onToggleChecked: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  const tone = mcpStatusTone(server, status);
  const deferred = server.loadMode === 'deferred';

  const statusText = !server.enabled
    ? t('Disabled')
    : status?.state === 'ready'
      ? t('{{count}} tools', { count: status.toolCount ?? 0 })
      : status?.state === 'connecting'
        ? t('Connecting')
        : status?.state === 'unauthorized'
          ? t('Not authorized')
          : status?.state === 'error'
            ? t('Connection failed')
            : status?.state === 'idle'
              ? t('Authorized, pending connection')
              : null;

  return (
    <div
      role="button"
      tabIndex={0}
      data-settings-row={`mcp.${server.id}`}
      aria-label={server.name}
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        'group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
        active ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
      )}
    >
      <div className="relative shrink-0">
        <McpTransportWell transport={server.transport} enabled={server.enabled} />
        <Checkbox
          className={cn(
            '-top-1.5 -left-1.5 absolute transition-opacity duration-150',
            checked || anySelected
              ? 'opacity-100'
              : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100'
          )}
          checked={checked}
          aria-label={t('Select {{name}}', { name: server.name })}
          onClick={(event) => event.stopPropagation()}
          onCheckedChange={onToggleChecked}
        />
      </div>

      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate font-medium text-[13px] leading-4',
            !server.enabled && 'text-muted-foreground line-through',
            tone === 'error' && 'text-destructive'
          )}
        >
          {server.name}
        </span>
        <span className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-muted-foreground leading-4">
          <span className="shrink-0 font-mono">{server.transport}</span>
          {statusText && (
            <span
              className={cn(
                'truncate',
                tone === 'unauthorized' && 'text-amber-600 dark:text-amber-400',
                tone === 'error' && 'text-destructive'
              )}
            >
              · {statusText}
            </span>
          )}
          {deferred && <span className="shrink-0">· {t('On demand')}</span>}
        </span>
      </span>

      <span
        aria-hidden="true"
        className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT_CLASS[tone])}
      />
    </div>
  );
}

const editorMode = (tab: McpInspectorTab): McpEditorMode => (tab === 'json' ? 'json' : 'form');

export function McpSettings({ revealRowId = null }: { revealRowId?: string | null } = {}) {
  const { t } = useI18n();
  const mcpServers = useSettingsStore((state) => state.mcpServers);
  const updateMcpServer = useSettingsStore((state) => state.updateMcpServer);
  const setMcpServersEnabled = useSettingsStore((state) => state.setMcpServersEnabled);
  const setMcpServersLoadMode = useSettingsStore((state) => state.setMcpServersLoadMode);
  const removeMcpServer = useSettingsStore((state) => state.removeMcpServer);
  const statuses = useMcpStatusStore((state) => state.statuses);
  const authorizedMap = useMcpStatusStore((state) => state.authorized);
  const pending = useMcpStatusStore((state) => state.pending);
  const authorize = useMcpStatusStore((state) => state.authorize);
  const revoke = useMcpStatusStore((state) => state.revoke);
  React.useEffect(() => useMcpStatusStore.getState().bind(), []);

  const [importOpen, setImportOpen] = React.useState(false);
  const [authorizedHint, setAuthorizedHint] = React.useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = React.useState<McpServerEntry | null>(null);
  const [query, setQuery] = React.useState('');
  const [scope, setScope] = React.useState<McpFilterScope>('all');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<McpInspectorTab>('overview');
  const [creating, setCreating] = React.useState(false);
  const [mobileDetail, setMobileDetail] = React.useState(false);
  const [checkedIds, setCheckedIds] = React.useState<ReadonlySet<string>>(() => new Set());
  /** 编辑器（新建或连接配置 / JSON 源码）里有没有未保存的改动 */
  const [editorDirty, setEditorDirty] = React.useState(false);
  const leaveMessage = editorDirty
    ? t('Your edits to this MCP server have not been saved. Discard them?')
    : null;
  useSettingsLeaveGuard(leaveMessage);
  const { confirmLeave, leaveDialog } = useConfirmLeave();
  /** 换掉编辑器前，有未保存改动先确认 */
  const leaveEditor = React.useCallback(
    (action: () => void) => {
      confirmLeave(leaveMessage, () => {
        setEditorDirty(false);
        action();
      });
    },
    [confirmLeave, leaveMessage]
  );

  const runAuthorize = async (serverId: string) => {
    await authorize(serverId);
    setAuthorizedHint(useMcpStatusStore.getState().authorized[serverId] === true ? serverId : null);
  };

  const scopeCounts = React.useMemo(
    () => mcpScopeCounts(mcpServers, statuses),
    [mcpServers, statuses]
  );
  const visible = React.useMemo(
    () => filterMcpServers(mcpServers, statuses, { scope, query }),
    [mcpServers, statuses, scope, query]
  );

  const selectedBatchIds = React.useMemo(
    () => visible.filter((server) => checkedIds.has(server.id)).map((server) => server.id),
    [visible, checkedIds]
  );
  const anySelected = selectedBatchIds.length > 0;

  // mcp.load-mode 只挂在选中服务器的概览标签里；revealRowId 定位后仍保留，只对新值切一次
  const revealedRowId = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (revealRowId === revealedRowId.current) return;
    revealedRowId.current = revealRowId;
    if (revealRowId !== 'mcp.load-mode') return;
    leaveEditor(() => {
      setCreating(false);
      setTab('overview');
      setMobileDetail(true);
      if (visible.length === 0) {
        setQuery('');
        setScope('all');
      }
    });
  }, [revealRowId, visible.length, leaveEditor]);

  const toggleChecked = (id: string, checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const clearSelection = () => setCheckedIds(new Set());

  const enabledCount = mcpServers.filter((server) => server.enabled).length;
  const enabledIds = mcpServers.filter((server) => server.enabled).map((server) => server.id);
  const occupancy = useOccupancyRows(enabledIds, (ids) =>
    window.electronAPI.assets.mcpOccupancy(ids)
  );
  const directIds = mcpServers
    .filter((server) => server.enabled && server.loadMode !== 'deferred')
    .map((server) => server.id);
  const enabledTokens = enabledOccupancyTotal(directIds, occupancy.rows);
  const deferredEnabledIds = mcpServers
    .filter((server) => server.enabled && server.loadMode === 'deferred')
    .map((server) => server.id);
  const deferredSavedTokens = enabledOccupancyTotal(deferredEnabledIds, occupancy.rows);
  // 直连工具的总条数与序列化体积：会话装配时按同一套预算决定谁降级，这里提前看见
  const directToolCount = directIds.reduce(
    (sum, id) => sum + (occupancy.rows[id]?.toolCount ?? 0),
    0
  );
  const directBytes = directIds.reduce((sum, id) => sum + (occupancy.rows[id]?.bytes ?? 0), 0);
  const directToolTone = budgetTone(directToolCount, DEFAULT_DIRECT_TOOL_BUDGET.maxTools);
  const directByteTone = budgetTone(directBytes, DEFAULT_DIRECT_TOOL_BUDGET.maxBytes);
  const directTone =
    directToolTone === 'over' || directByteTone === 'over'
      ? 'over'
      : directToolTone === 'warn' || directByteTone === 'warn'
        ? 'warn'
        : 'ok';

  // 选中项因自身变化（停用、状态变了）掉出筛选时详情仍停在它上面；只有主动换筛选才回落
  const resolvedSelectedId =
    selectedId !== null && mcpServers.some((server) => server.id === selectedId)
      ? selectedId
      : resolveSelectedMcpId(visible, null);
  const selectedServer = mcpServers.find((server) => server.id === resolvedSelectedId) ?? null;
  const applyFilter = (next: { scope?: McpFilterScope; query?: string }) => {
    const nextScope = next.scope ?? scope;
    const nextQuery = next.query ?? query;
    setScope(nextScope);
    setQuery(nextQuery);
    // 正在编辑的服务器被筛掉时详情仍留在它上面，否则编辑器会被换掉
    setSelectedId(
      editorDirty
        ? resolvedSelectedId
        : resolveSelectedMcpId(
            filterMcpServers(mcpServers, statuses, { scope: nextScope, query: nextQuery }),
            resolvedSelectedId
          )
    );
  };
  const inspector = resolveMcpInspectorView({ creating, selectedServer, tab });
  const mobileShowDetail = mobileDetail || creating || mcpServers.length === 0;

  // 连接配置与 JSON 源码共用一个编辑器：两者互切经编辑器转换改动，JSON 不合法时留在原标签
  const editorControl = React.useRef<McpEditorModeControl>(null);
  const selectTab = (next: McpInspectorTab) => {
    if (next === tab) return;
    if (next === 'overview') {
      leaveEditor(() => setTab('overview'));
      return;
    }
    if (tab !== 'overview' && editorControl.current?.switchMode(editorMode(next)) === false) return;
    setTab(next);
  };

  const startCreate = () => {
    if (creating) {
      setMobileDetail(true);
      return;
    }
    leaveEditor(() => {
      setCreating(true);
      setMobileDetail(true);
    });
  };

  const selectServer = (id: string) => {
    const open = () => {
      setCreating(false);
      setSelectedId(id);
      setMobileDetail(true);
    };
    if (!creating && id === resolvedSelectedId) open();
    else leaveEditor(open);
  };

  const cancelCreate = () => {
    setCreating(false);
    setMobileDetail(false);
  };

  const scopeLabel = (item: McpFilterScope): string => {
    switch (item) {
      case 'all':
        return t('All');
      case 'ready':
        return t('Ready');
      case 'attention':
        return t('Needs attention');
      case 'deferred':
        return t('On demand');
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  const tabLabel = (item: McpInspectorTab): string => {
    switch (item) {
      case 'overview':
        return t('Overview');
      case 'config':
        return t('Connection config');
      case 'json':
        return t('JSON source');
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  const renderInspector = () => {
    switch (inspector.kind) {
      case 'create':
        return (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
              <SettingsButton size="xs" variant="ghost" onClick={() => leaveEditor(cancelCreate)}>
                <ArrowLeft className="size-3.5" />
                {t('Back to list')}
              </SettingsButton>
            </div>
            <div className="flex shrink-0 items-center justify-between gap-4 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
              <h2 className="font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                {t('Add MCP server')}
              </h2>
              <SettingsButton size="sm" variant="ghost" onClick={cancelCreate}>
                {t('Cancel')}
              </SettingsButton>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
              <div className="max-w-2xl">
                <McpServerEditor
                  key="create"
                  server="new"
                  onDirtyChange={setEditorDirty}
                  onCancel={cancelCreate}
                  onSaved={(createdId) => {
                    setCreating(false);
                    if (createdId) {
                      setScope('all');
                      setQuery('');
                      setSelectedId(createdId);
                      setTab('overview');
                    }
                  }}
                />
              </div>
            </div>
          </div>
        );

      case 'server': {
        const { server } = inspector;
        const status = lookupMcpStatus(server, statuses);
        const tone = mcpStatusTone(server, status);
        const authorizing = pending[server.id] === true;
        const isAuthorized = authorizedMap[server.id] === true;
        const showAuthorize = canAuthorizeMcpServer(server, isAuthorized, status);
        const deferred = server.loadMode === 'deferred';
        const endpoint = serverEndpoint(server);
        const connectTimeoutSec = server.connectTimeoutSec ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS / 1000;
        const callTimeoutSec = server.callTimeoutSec ?? DEFAULT_MCP_CALL_TIMEOUT_MS / 1000;

        return (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
              <SettingsButton size="xs" variant="ghost" onClick={() => setMobileDetail(false)}>
                <ArrowLeft className="size-3.5" />
                {t('Back to list')}
              </SettingsButton>
            </div>

            <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 flex-1 items-start gap-3.5">
                  <McpTransportWell transport={server.transport} enabled={server.enabled} large />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2
                        className={cn(
                          'truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]',
                          !server.enabled && 'text-muted-foreground',
                          tone === 'error' && 'text-destructive'
                        )}
                      >
                        {server.name}
                      </h2>
                      {status && <McpStatusBadge status={status} />}
                      <Badge variant="secondary" className="font-normal text-[11px]">
                        {server.source}
                      </Badge>
                    </div>
                    <p className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground">
                      {endpoint}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {showAuthorize && (
                    <SettingsButton
                      size="sm"
                      variant={status?.state === 'unauthorized' ? 'default' : 'outline'}
                      disabled={authorizing}
                      onClick={() => void runAuthorize(server.id)}
                    >
                      {authorizing ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <ShieldCheck className="size-3.5" />
                      )}
                      {authorizing ? t('Authorizing') : t('Authorize')}
                    </SettingsButton>
                  )}
                  {isAuthorized && (
                    <SettingsButton
                      size="sm"
                      variant="outline"
                      onClick={() => void revoke(server.id)}
                    >
                      <ShieldOff className="size-3.5" />
                      {t('Revoke authorization')}
                    </SettingsButton>
                  )}
                  <SettingsButton
                    size="icon"
                    variant="ghost"
                    aria-label={t('Delete')}
                    title={t('Delete')}
                    className="text-muted-foreground hover:text-destructive"
                    onClick={() => setPendingRemove(server)}
                  >
                    <Trash2 className="size-4" />
                  </SettingsButton>
                  <div className="mx-1 h-5 w-px bg-border/70" />
                  <SettingsSwitch
                    checked={server.enabled}
                    onCheckedChange={(enabled) => updateMcpServer(server.id, { enabled })}
                  />
                </div>
              </div>
            </div>

            <div
              role="tablist"
              aria-label={server.name}
              className="flex shrink-0 items-center gap-5 overflow-x-auto border-border/60 border-b px-7 max-sm:px-4"
            >
              {INSPECTOR_TABS.map((item) => {
                const active = inspector.tab === item;
                return (
                  <button
                    key={item}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => selectTab(item)}
                    className={cn(
                      '-mb-px shrink-0 border-b-2 py-2.5 text-[13px] transition-colors duration-150',
                      active
                        ? 'border-foreground font-medium text-foreground'
                        : 'border-transparent text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {tabLabel(item)}
                  </button>
                );
              })}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
              {inspector.tab === 'overview' && (
                <div className="max-w-3xl space-y-6">
                  {status?.state === 'unauthorized' && (
                    <div
                      data-settings-row="mcp.authorize"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/8 px-4 py-3 text-amber-700 dark:text-amber-400"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-[13px]">{t('Not authorized')}</p>
                        {status.error && (
                          <p className="mt-0.5 break-words text-[12px] opacity-85">
                            {status.error}
                          </p>
                        )}
                      </div>
                      <SettingsButton
                        size="xs"
                        variant="default"
                        disabled={authorizing}
                        onClick={() => void runAuthorize(server.id)}
                      >
                        {authorizing ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <ShieldCheck className="size-3.5" />
                        )}
                        {authorizing ? t('Authorizing') : t('Authorize')}
                      </SettingsButton>
                    </div>
                  )}

                  {status?.state === 'error' && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-destructive/8 px-4 py-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-[13px] text-destructive">
                          {t('Connection failed')}
                        </p>
                        {status.error && (
                          <p className="mt-0.5 select-text break-words font-mono text-[12px] text-destructive/90 leading-relaxed">
                            {status.error}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {showAuthorize && (
                          <SettingsButton
                            size="xs"
                            variant="outline"
                            disabled={authorizing}
                            onClick={() => void runAuthorize(server.id)}
                          >
                            {authorizing ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              <ShieldCheck className="size-3.5" />
                            )}
                            {authorizing ? t('Authorizing') : t('Authorize')}
                          </SettingsButton>
                        )}
                        <SettingsButton size="xs" onClick={() => setTab('config')}>
                          {t('Check config')}
                        </SettingsButton>
                      </div>
                    </div>
                  )}

                  {authorizedHint === server.id && (
                    <div className="rounded-xl bg-muted/35 px-4 py-3 text-[12px] text-muted-foreground">
                      {t(
                        'Authorized. Conversations that already include this server can use it on the next message.'
                      )}
                    </div>
                  )}

                  {server.description && (
                    <p className="text-[13px] text-foreground/90 leading-relaxed">
                      {server.description}
                    </p>
                  )}

                  {!deferred && suggestsOnDemand(occupancy.rows[server.id]?.toolCount) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-500/10 px-4 py-3 text-[12px] text-amber-700 dark:text-amber-300">
                      <span>
                        {t(
                          '{{count}} tools are declared in every request. On demand keeps them out of the tool budget and out of the prompt until they are needed.',
                          { count: occupancy.rows[server.id]?.toolCount ?? 0 }
                        )}
                      </span>
                      <SettingsButton
                        size="xs"
                        variant="outline"
                        onClick={() => updateMcpServer(server.id, { loadMode: 'deferred' })}
                      >
                        {t('Set on demand')}
                      </SettingsButton>
                    </div>
                  )}

                  <section className="space-y-2">
                    <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                      {t('Context loading')}
                    </h3>
                    <div className="rounded-xl bg-muted/25">
                      <SettingsRow
                        compact
                        rowId="mcp.load-mode"
                        label={t('Load mode')}
                        description={t(
                          'On demand: tool descriptions are not preloaded into context; the model connects through the mcp tool when needed. Suits servers with many or rarely used tools. Takes effect in new conversations.'
                        )}
                      >
                        <SettingsSegmented
                          aria-label={t('Load mode')}
                          value={deferred ? 'deferred' : 'direct'}
                          options={[
                            { value: 'direct', label: t('Always loaded') },
                            { value: 'deferred', label: t('On demand') },
                          ]}
                          onValueChange={(value) =>
                            updateMcpServer(server.id, {
                              loadMode: value === 'deferred' ? 'deferred' : 'direct',
                            })
                          }
                        />
                      </SettingsRow>
                    </div>
                  </section>

                  <section className="space-y-2.5">
                    <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                      {t('Connection summary')}
                    </h3>
                    <dl className="divide-y divide-border/40 rounded-xl bg-muted/25 px-4">
                      <SummaryRow label={t('Transport')}>
                        <span className="font-mono text-[12px]">{server.transport}</span>
                      </SummaryRow>
                      <SummaryRow label={server.transport === 'stdio' ? t('Command') : t('URL')}>
                        <span className="select-text break-all font-mono text-[12px]">
                          {endpoint}
                        </span>
                      </SummaryRow>
                      <SummaryRow label={t('Source')}>{server.source}</SummaryRow>
                      <SummaryRow label={t('Timeout')}>
                        <span className="font-mono text-[12px] tabular-nums">
                          {connectTimeoutSec}s / {callTimeoutSec}s
                        </span>
                      </SummaryRow>
                      <SummaryRow label={t('Context occupancy')}>
                        <span className="flex items-center gap-2">
                          <OccupancyMark
                            row={occupancy.rows[server.id]}
                            pending={
                              server.enabled && occupancy.pending && !occupancy.rows[server.id]
                            }
                          />
                          {occupancy.rows[server.id]?.toolCount ? (
                            <span className="text-[11px] text-muted-foreground tabular-nums">
                              {t('{{count}} tools', {
                                count: occupancy.rows[server.id]?.toolCount ?? 0,
                              })}
                              {occupancy.rows[server.id]?.bytes
                                ? ` · ${budgetSizeLabel(occupancy.rows[server.id]?.bytes ?? 0)}`
                                : ''}
                            </span>
                          ) : null}
                        </span>
                      </SummaryRow>
                    </dl>
                  </section>
                </div>
              )}

              {inspector.tab !== 'overview' && (
                <div className="max-w-2xl">
                  <McpServerEditor
                    key={server.id}
                    server={server}
                    initialMode={editorMode(inspector.tab)}
                    modeControl={editorControl}
                    onDirtyChange={setEditorDirty}
                  />
                </div>
              )}
            </div>
          </div>
        );
      }

      case 'empty':
        return (
          <div className="flex flex-1 items-center justify-center p-8">
            {mcpServers.length === 0 ? (
              <SettingsEmptyState
                icon={Plug}
                title={t('No MCP servers yet')}
                description={t(
                  'Import MCP servers from local apps or add one manually to get started'
                )}
                actions={
                  <>
                    <SettingsButton variant="default" onClick={startCreate}>
                      <Plus className="size-3.5" />
                      {t('Add MCP server')}
                    </SettingsButton>
                    <SettingsButton onClick={() => setImportOpen(true)}>
                      <HardDriveDownload className="size-3.5" />
                      {t('Import from local apps')}
                    </SettingsButton>
                  </>
                }
              />
            ) : (
              <SettingsEmptyState
                icon={Plug}
                title={
                  visible.length === 0 ? t('No results') : t('Select an MCP server to inspect')
                }
                actions={
                  (query.length > 0 || scope !== 'all') && (
                    <SettingsButton
                      variant="ghost"
                      onClick={() => applyFilter({ scope: 'all', query: '' })}
                    >
                      {t('Clear filter')}
                    </SettingsButton>
                  )
                }
              />
            )}
          </div>
        );

      default: {
        const _exhaustive: never = inspector;
        return _exhaustive;
      }
    }
  };

  return (
    <SettingsPage
      fullBleed
      rowId="mcp.root"
      title={t('MCP Servers')}
      badge={
        <>
          <NewSessionBadge />
          {mcpServers.length > 0 && (
            <span className="font-normal text-muted-foreground text-xs tabular-nums">
              {t('{{enabled}}/{{total}} enabled', {
                enabled: enabledCount,
                total: mcpServers.length,
              })}
              <OccupancyEnabledTotal tokens={enabledTokens} />
            </span>
          )}
        </>
      }
      description={t('Model Context Protocol servers available to this app')}
      actions={
        <>
          <SettingsButton onClick={() => setImportOpen(true)}>
            <HardDriveDownload className="size-3.5" />
            {t('Import from local apps')}
          </SettingsButton>
          <SettingsButton variant="default" onClick={startCreate}>
            <Plus className="size-3.5" />
            {t('Add MCP server')}
          </SettingsButton>
        </>
      }
    >
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[300px_minmax(0,1fr)] md:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
        <div
          className={cn(
            'flex min-h-0 flex-col bg-muted/20 md:border-border/60 md:border-r',
            mobileShowDetail && 'max-md:hidden'
          )}
        >
          {mcpServers.length > 0 && (
            <div className="shrink-0 space-y-2.5 border-border/50 border-b px-3 py-2.5">
              <SettingsSearch
                value={query}
                onValueChange={(value) => applyFilter({ query: value })}
                placeholder={t('Filter MCP servers...')}
              />
              <nav aria-label={t('MCP Servers')} className="flex flex-wrap items-center gap-1">
                {FILTER_SCOPES.map((item) => {
                  const isActive = scope === item;
                  const count = scopeCounts[item];
                  return (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={isActive}
                      onClick={() => applyFilter({ scope: item })}
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-5 transition-colors duration-150',
                        isActive
                          ? 'bg-accent font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                      )}
                    >
                      <span className="whitespace-nowrap">{scopeLabel(item)}</span>
                      <span
                        className={cn(
                          'text-[10px] tabular-nums opacity-65',
                          item === 'attention' &&
                            count > 0 &&
                            !isActive &&
                            'text-amber-600 opacity-100 dark:text-amber-400'
                        )}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
              </nav>
            </div>
          )}

          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
            {mcpServers.length === 0 ? null : visible.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-2.5 py-8 text-center">
                <p className="text-[12px] text-muted-foreground">{t('No results')}</p>
                {(query.length > 0 || scope !== 'all') && (
                  <SettingsButton
                    size="xs"
                    variant="ghost"
                    onClick={() => applyFilter({ scope: 'all', query: '' })}
                  >
                    {t('Clear filter')}
                  </SettingsButton>
                )}
              </div>
            ) : (
              visible.map((server) => (
                <McpServerListItem
                  key={server.id}
                  server={server}
                  status={lookupMcpStatus(server, statuses)}
                  active={!creating && resolvedSelectedId === server.id}
                  checked={checkedIds.has(server.id)}
                  anySelected={anySelected}
                  onSelect={() => selectServer(server.id)}
                  onToggleChecked={(checked) => toggleChecked(server.id, checked)}
                />
              ))
            )}
          </div>

          {mcpServers.length > 0 && (
            <div className="shrink-0 space-y-2 border-border/60 border-t px-3 py-2.5">
              {selectedBatchIds.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-medium text-[11px] text-foreground tabular-nums">
                    {t('{{count}} selected', { count: selectedBatchIds.length })}
                  </span>
                  <div className="flex items-center gap-1">
                    <SettingsButton
                      size="xs"
                      onClick={() => setMcpServersEnabled(selectedBatchIds, true)}
                    >
                      {t('Enable')}
                    </SettingsButton>
                    <SettingsButton
                      size="xs"
                      onClick={() => setMcpServersEnabled(selectedBatchIds, false)}
                    >
                      {t('Disable')}
                    </SettingsButton>
                    <SettingsButton
                      size="xs"
                      onClick={() => setMcpServersLoadMode(selectedBatchIds, 'deferred')}
                    >
                      {t('Set on demand')}
                    </SettingsButton>
                    <SettingsButton size="xs" variant="ghost" onClick={clearSelection}>
                      {t('Clear selection')}
                    </SettingsButton>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                <span
                  className={cn(
                    'truncate',
                    directTone === 'ok' && 'text-muted-foreground',
                    directTone === 'warn' && 'text-amber-600 dark:text-amber-400',
                    directTone === 'over' && 'font-medium text-destructive'
                  )}
                  title={t(
                    'Tools from servers set to Always loaded. They share the tool budget with built-in tools; over the budget, the largest servers load on demand in a new conversation.'
                  )}
                >
                  {t('{{tools}} direct tools · {{size}}', {
                    tools: directToolCount,
                    size: budgetSizeLabel(directBytes),
                  })}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {t('Budget {{tools}} / {{size}}', {
                    tools: DEFAULT_DIRECT_TOOL_BUDGET.maxTools,
                    size: budgetSizeLabel(DEFAULT_DIRECT_TOOL_BUDGET.maxBytes),
                  })}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                <span className="truncate">
                  {deferredEnabledIds.length > 0 && deferredSavedTokens > 0
                    ? t('On-demand saves {{tokens}}', {
                        tokens: formatTokens(deferredSavedTokens),
                      })
                    : t('{{enabled}}/{{total}} enabled', {
                        enabled: enabledCount,
                        total: mcpServers.length,
                      })}
                </span>
                {scopeCounts.deferred > 0 && (
                  <span className="shrink-0">
                    {t('{{count}} deferred', { count: scopeCounts.deferred })}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        <div
          className={cn(
            'flex min-h-0 flex-col overflow-hidden bg-background',
            !mobileShowDetail && 'max-md:hidden'
          )}
        >
          {renderInspector()}
        </div>
      </div>

      <LocalAssetImportDialog kind="mcp" open={importOpen} onOpenChange={setImportOpen} />
      {leaveDialog}
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={t('Delete MCP server?')}
        description={
          pendingRemove
            ? t('This permanently deletes the "{{name}}" MCP server configuration.', {
                name: pendingRemove.name,
              })
            : undefined
        }
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (!pendingRemove) return;
          const removedId = pendingRemove.id;
          removeMcpServer(removedId);
          setCheckedIds((prev) => {
            if (!prev.has(removedId)) return prev;
            const next = new Set(prev);
            next.delete(removedId);
            return next;
          });
          setAuthorizedHint((prev) => (prev === removedId ? null : prev));
        }}
      />
    </SettingsPage>
  );
}
