import {
  MARKET_CATEGORY_LABELS,
  type MarketCategory,
} from '@shared/extensionPlugins/marketCategories';
import type {
  ExtensionPluginMarketEntry,
  ExtensionPluginMarketList,
} from '@shared/extensionPlugins/types';
import { ArrowLeft, ExternalLink, Puzzle, RefreshCw } from 'lucide-react';
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { addToast } from '@/components/ui/toast';
import { type TFunction, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { pluginPermissionLabel } from '@/plugins/pluginMeta';
import { SettingsButton, SettingsSearch, SettingsSwitch } from './kit';
import { nextMarketLoadRequest, openMarketLoadRequest } from './marketLoad';
import { httpHomepage, PluginReadmeBody } from './PluginReadmeDialog';
import {
  type BatchInstallOutcome,
  type BatchInstallResult,
  createBatchInstaller,
  grantsOutsidePermissions,
  missingPermissions,
  removeFromSelection,
  summarizeBatchResults,
  togglePluginSelection,
} from './pluginBatchInstall';
import {
  filterMarketPlugins,
  type MarketSection,
  marketInstallAction,
  marketSections,
} from './pluginMarketFilter';
import { resolveSelectedId } from './pluginWorkspaceModel';

const SECTION_LABELS: Record<'all' | 'installed' | 'updates' | 'other', string> = {
  all: '全部',
  installed: '已安装',
  updates: '可更新',
  other: '其他',
};

export const marketSectionLabel = (section: MarketSection): string =>
  section in SECTION_LABELS
    ? SECTION_LABELS[section as keyof typeof SECTION_LABELS]
    : MARKET_CATEGORY_LABELS[section as MarketCategory];

type MarketApi = typeof window.electronAPI.extensionPlugins;

/** plugins 是确认时的快照：名字、版本与用户看过的权限都以它为准，重试也沿用 */
export type BatchState =
  | { phase: 'idle' }
  | { phase: 'confirm'; plugins: ExtensionPluginMarketEntry[] }
  | {
      phase: 'running';
      plugins: ExtensionPluginMarketEntry[];
      current: { index: number; total: number; id: string };
      results: BatchInstallResult[];
    }
  | { phase: 'done'; plugins: ExtensionPluginMarketEntry[]; results: BatchInstallResult[] };

type BatchCardStatus = 'installing' | BatchInstallResult;

const isBatchable = (plugin: ExtensionPluginMarketEntry) => {
  const action = marketInstallAction(plugin);
  return action === 'install' || action === 'update';
};

const nameOf = (plugins: readonly ExtensionPluginMarketEntry[], id: string) =>
  plugins.find((p) => p.id === id)?.name ?? id;

/** 批量里的单项：走单装同一条 stage → commit → 启用，权限以确认面板里列出的为限 */
async function installFromMarket(
  api: MarketApi,
  t: TFunction,
  id: string,
  confirmedPermissions: readonly string[]
): Promise<BatchInstallOutcome> {
  const staged = await api.marketStage(id);
  if (!staged.ok) return { ok: false, error: staged.error };
  const { preview } = staged;
  const outside = grantsOutsidePermissions(preview);
  const unlisted = [
    ...missingPermissions(confirmedPermissions, preview.permissions),
    ...(outside.env.length > 0
      ? [t('environment variables {{names}}', { names: outside.env.join(', ') })]
      : []),
    ...(outside.styles ? [t('theme CSS that can restyle any screen')] : []),
  ];
  if (unlisted.length > 0) {
    void api.discard(preview.token);
    return {
      ok: false,
      error: t('Asks for permissions the marketplace did not list: {{permissions}}', {
        permissions: unlisted.join(', '),
      }),
    };
  }
  const committed = await api.commit(preview.token);
  if (!committed.ok) return { ok: false, error: committed.error ?? t('Install failed') };
  // 与单装一致：更新保留原来的启用状态；扩大授权的更新只是暂存，等插件页授权
  if (preview.existingVersion !== undefined) return { ok: true, needsApproval: preview.expands };
  const enabled = await api.setEnabled(id, true);
  return enabled.ok
    ? { ok: true }
    : {
        ok: false,
        error: t('Installed, but could not turn it on: {{error}}', {
          error: enabled.error ?? '',
        }),
      };
}

export interface UsePluginMarketOptions {
  installedKey: string;
  initialQuery?: string;
}

export interface PluginMarketController {
  list: ExtensionPluginMarketList | null;
  loading: boolean;
  query: string;
  setQuery: (next: string) => void;
  sections: { id: MarketSection; count: number }[];
  activeSection: MarketSection;
  setSection: (section: MarketSection) => void;
  plugins: ExtensionPluginMarketEntry[];
  selectedId: string | null;
  selectedPlugin: ExtensionPluginMarketEntry | null;
  selectPlugin: (id: string) => void;
  selection: ReadonlySet<string>;
  chosen: ExtensionPluginMarketEntry[];
  toggleSelection: (id: string) => void;
  clearSelection: () => void;
  batch: BatchState;
  running: boolean;
  statuses: ReadonlyMap<string, BatchCardStatus>;
  startBatchConfirm: () => void;
  cancelBatchConfirm: () => void;
  confirmBatch: (snapshot: ExtensionPluginMarketEntry[]) => void;
  retryBatchFailures: () => void;
  closeBatchSummary: () => void;
  refresh: () => Promise<void>;
  setChinaMirror: (on: boolean) => Promise<void>;
}

export function usePluginMarket({
  installedKey,
  initialQuery = '',
}: UsePluginMarketOptions): PluginMarketController {
  const { t } = useI18n();
  const api = window.electronAPI.extensionPlugins;
  const [list, setList] = React.useState<ExtensionPluginMarketList | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [query, setQuery] = React.useState(initialQuery);
  const prevInitialQuery = React.useRef(initialQuery);
  React.useEffect(() => {
    if (prevInitialQuery.current !== initialQuery) {
      prevInitialQuery.current = initialQuery;
      setQuery(initialQuery);
    }
  }, [initialQuery]);
  const [section, setSection] = React.useState<MarketSection>('all');
  const [selected, setSelected] = React.useState<string | null>(null);
  const [loadRequest, setLoadRequest] = React.useState(() => openMarketLoadRequest(installedKey));
  const nextRequest = nextMarketLoadRequest(loadRequest, installedKey);
  if (nextRequest !== loadRequest) setLoadRequest(nextRequest);
  const [selection, setSelection] = React.useState<ReadonlySet<string>>(() => new Set());
  const [batch, setBatch] = React.useState<BatchState>({ phase: 'idle' });
  const confirmedPermissions = React.useRef(new Map<string, readonly string[]>());
  /** 失败文案要在安装那一刻取当前语言：编排器只建一次，不能捕获首次渲染的 t */
  const translate = React.useRef(t);
  translate.current = t;
  const [installBatch] = React.useState(() =>
    createBatchInstaller((id) =>
      installFromMarket(api, translate.current, id, confirmedPermissions.current.get(id) ?? [])
    )
  );

  const load = React.useCallback(
    async (refresh: boolean) => {
      setLoading(true);
      try {
        setList(await api.marketList(refresh));
      } catch (e) {
        setList({
          ok: false,
          error: e instanceof Error ? e.message : String(e),
          chinaMirror: false,
        });
      } finally {
        setLoading(false);
      }
    },
    [api]
  );

  React.useEffect(() => {
    void load(loadRequest.refresh);
  }, [load, loadRequest]);

  const setChinaMirror = React.useCallback(
    async (on: boolean) => {
      await api.setMarketChinaMirror(on);
      await load(true);
    },
    [api, load]
  );

  const all = list?.ok === true ? list.plugins : [];
  const sections = marketSections(all);
  const activeSection = sections.some((item) => item.id === section) ? section : 'all';
  const plugins = filterMarketPlugins(all, { query, section: activeSection });
  const selectedId = resolveSelectedId(plugins, selected);
  const selectedPlugin = selectedId ? (plugins.find((p) => p.id === selectedId) ?? null) : null;
  const chosen = [...selection].flatMap((id) => {
    const plugin = all.find((p) => p.id === id);
    return plugin && isBatchable(plugin) ? [plugin] : [];
  });
  const running = batch.phase === 'running';
  const statuses = new Map<string, BatchCardStatus>();
  if (batch.phase === 'running' || batch.phase === 'done') {
    for (const result of batch.results) statuses.set(result.id, result);
  }
  if (batch.phase === 'running' && !statuses.has(batch.current.id)) {
    statuses.set(batch.current.id, 'installing');
  }

  const runBatch = async (snapshot: ExtensionPluginMarketEntry[], ids: string[]) => {
    const results = await installBatch(ids, {
      onStart: (current) =>
        setBatch((prev) => ({
          phase: 'running',
          plugins: snapshot,
          current,
          results: prev.phase === 'running' ? prev.results : [],
        })),
      onResult: (result) =>
        setBatch((prev) =>
          prev.phase === 'running' ? { ...prev, results: [...prev.results, result] } : prev
        ),
    });
    if (!results) return;
    setBatch({ phase: 'done', plugins: snapshot, results });
    const succeeded = results.filter((r) => r.ok).map((r) => r.id);
    setSelection((prev) => removeFromSelection(prev, succeeded));
    const summary = summarizeBatchResults(results);
    const pending =
      summary.needsApproval > 0
        ? t('{{count}} update(s) wait for your approval in the plugin list', {
            count: summary.needsApproval,
          })
        : undefined;
    addToast(
      summary.failed === 0
        ? {
            type: 'success',
            title:
              summary.succeeded > 0
                ? t('{{count}} plugin(s) installed', { count: summary.succeeded })
                : pending,
            description: summary.succeeded > 0 ? pending : undefined,
          }
        : {
            type: 'warning',
            title: t('{{failed}} of {{total}} plugin(s) failed to install', {
              failed: summary.failed,
              total: summary.total,
            }),
            description: summary.failures.map((f) => nameOf(snapshot, f.id)).join(', '),
          }
    );
  };

  const confirmBatch = (snapshot: ExtensionPluginMarketEntry[]) => {
    confirmedPermissions.current = new Map(snapshot.map((p) => [p.id, p.permissions]));
    const ids = snapshot.map((p) => p.id);
    void runBatch(snapshot, ids);
  };

  return {
    list,
    loading,
    query,
    setQuery: (next: string) => setQuery(next),
    sections,
    activeSection,
    setSection: (next: MarketSection) => setSection(next),
    plugins,
    selectedId,
    selectedPlugin,
    selectPlugin: (id: string) => setSelected(id),
    selection,
    chosen,
    toggleSelection: (id: string) => setSelection((prev) => togglePluginSelection(prev, id)),
    clearSelection: () => setSelection(new Set()),
    batch,
    running,
    statuses,
    startBatchConfirm: () => setBatch({ phase: 'confirm', plugins: chosen }),
    cancelBatchConfirm: () => setBatch({ phase: 'idle' }),
    confirmBatch,
    retryBatchFailures: () => {
      if (batch.phase !== 'done') return;
      void runBatch(
        batch.plugins,
        summarizeBatchResults(batch.results).failures.map((f) => f.id)
      );
    },
    closeBatchSummary: () => setBatch({ phase: 'idle' }),
    refresh: () => load(true),
    setChinaMirror,
  };
}

export function MarketMasterPane({
  market,
  disabled,
  onSelectPlugin,
}: {
  market: PluginMarketController;
  disabled: boolean;
  onSelectPlugin?: (id: string) => void;
}) {
  const { t } = useI18n();
  const anySelected = market.chosen.length > 0;
  const interactionDisabled = disabled || market.running;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-2.5 border-border/50 border-b px-3 py-2.5">
        <SettingsSearch
          value={market.query}
          onValueChange={market.setQuery}
          placeholder={t('Search plugins')}
        />
        <nav aria-label="插件分类" className="flex flex-wrap items-center gap-1">
          {market.sections.map((item) => {
            const isActive = market.activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => market.setSection(item.id)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-5 transition-colors duration-150',
                  isActive
                    ? 'bg-accent font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                )}
              >
                <span className="whitespace-nowrap">{marketSectionLabel(item.id)}</span>
                <span className="text-[10px] tabular-nums opacity-65">{item.count}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
        {market.loading && market.list === null ? (
          <div className="flex items-center justify-center py-10 text-muted-foreground">
            <Spinner />
          </div>
        ) : market.list?.ok === true && market.plugins.length === 0 ? (
          <p className="px-2.5 py-8 text-center text-[12px] text-muted-foreground">
            {t('No matching plugins')}
          </p>
        ) : (
          market.plugins.map((plugin) => (
            <MarketListItem
              key={plugin.id}
              plugin={plugin}
              active={market.selectedId === plugin.id && market.batch.phase !== 'confirm'}
              disabled={interactionDisabled}
              selected={isBatchable(plugin) ? market.selection.has(plugin.id) : undefined}
              anySelected={anySelected}
              status={market.statuses.get(plugin.id)}
              onToggle={() => market.toggleSelection(plugin.id)}
              onOpen={() => {
                market.selectPlugin(plugin.id);
                onSelectPlugin?.(plugin.id);
              }}
            />
          ))
        )}
      </div>

      <div className="shrink-0 space-y-2 border-border/60 border-t px-3 py-2.5">
        {market.chosen.length > 0 && (
          <div className="flex items-center gap-1.5">
            <SettingsButton
              variant="default"
              className="flex-1 justify-center"
              disabled={disabled || market.batch.phase === 'confirm' || market.running}
              onClick={market.startBatchConfirm}
            >
              {t('Install selected ({{count}})', { count: market.chosen.length })}
            </SettingsButton>
            <SettingsButton
              variant="ghost"
              disabled={market.batch.phase === 'confirm' || market.running}
              onClick={market.clearSelection}
            >
              {t('Clear selection')}
            </SettingsButton>
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <label className="flex cursor-pointer select-none items-center gap-2 text-[12px] text-muted-foreground">
            <SettingsSwitch
              checked={market.list?.chinaMirror ?? false}
              disabled={market.loading}
              onCheckedChange={(on) => void market.setChinaMirror(on)}
            />
            <span>{t('China mirror')}</span>
          </label>
          <SettingsButton
            size="xs"
            variant="ghost"
            disabled={market.loading}
            onClick={() => void market.refresh()}
          >
            {market.loading ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
            {t('Refresh')}
          </SettingsButton>
        </div>
      </div>
    </div>
  );
}

export function MarketInspectorPane({
  market,
  disabled,
  onInstall,
  onMobileBack,
}: {
  market: PluginMarketController;
  disabled: boolean;
  onInstall: (id: string) => void;
  onMobileBack?: () => void;
}) {
  const { t } = useI18n();
  const interactionDisabled = disabled || market.running;

  const { batch } = market;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {market.list?.ok === false && (
        <div className="shrink-0 border-destructive/20 border-b bg-destructive/6 px-7 py-2.5 text-[12px] text-destructive max-sm:px-4">
          {market.list.error}
        </div>
      )}
      {market.list?.ok === true && market.list.stale && (
        <div className="shrink-0 border-border/50 border-b bg-muted/30 px-7 py-2 text-[12px] text-muted-foreground max-sm:px-4">
          {t('Could not reach the marketplace; showing the last saved list.')}
        </div>
      )}
      {batch.phase === 'running' && (
        <div className="shrink-0 space-y-1.5 border-border/60 border-b bg-muted/25 px-7 py-3 max-sm:px-4">
          <p className="text-[12px] text-muted-foreground tabular-nums">
            {t('Installing {{index}}/{{total}} · {{name}}', {
              index: batch.current.index + 1,
              total: batch.current.total,
              name: nameOf(batch.plugins, batch.current.id),
            })}
          </p>
          <Progress value={batch.results.length} max={batch.current.total} />
        </div>
      )}
      {batch.phase === 'done' && (
        <div className="shrink-0 border-border/60 border-b bg-muted/25 px-7 py-3 max-sm:px-4">
          <BatchSummary
            plugins={batch.plugins}
            results={batch.results}
            disabled={disabled}
            onClose={market.closeBatchSummary}
            onRetry={market.retryBatchFailures}
          />
        </div>
      )}

      {batch.phase === 'confirm' ? (
        <BatchConfirm
          plugins={batch.plugins}
          disabled={disabled}
          onCancel={market.cancelBatchConfirm}
          onConfirm={() => market.confirmBatch(batch.plugins)}
        />
      ) : market.selectedPlugin ? (
        <MarketDetail
          key={market.selectedPlugin.id}
          plugin={market.selectedPlugin}
          disabled={interactionDisabled}
          onMobileBack={onMobileBack}
          onInstall={onInstall}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
          {market.loading && market.list === null ? (
            <Spinner />
          ) : (
            <>
              <div className="flex size-10 items-center justify-center rounded-full bg-muted/70">
                <Puzzle className="size-4.5" />
              </div>
              <p className="text-[13px]">
                {market.list?.ok === true && market.plugins.length === 0
                  ? t('No matching plugins')
                  : t('Select a plugin to inspect')}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function PluginMarket({
  disabled,
  installedKey,
  onInstall,
  initialQuery = '',
}: {
  initialQuery?: string;
  disabled: boolean;
  installedKey: string;
  onInstall: (id: string) => void;
}) {
  const market = usePluginMarket({ installedKey, initialQuery });
  return (
    <div
      data-market=""
      data-installed={installedKey}
      className="flex h-[min(72vh,720px)] min-h-0 flex-col overflow-hidden sm:flex-row"
    >
      <div className="flex min-h-0 shrink-0 flex-col border-border/60 bg-muted/20 sm:w-[280px] sm:border-r">
        <MarketMasterPane market={market} disabled={disabled} />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <MarketInspectorPane market={market} disabled={disabled} onInstall={onInstall} />
      </div>
    </div>
  );
}

/** 确认按钮出现后稍等才可点，与单装的权限确认一致：防止连点越过权限清单 */
const CONFIRM_ARM_MS = 1000;

function BatchConfirm({
  plugins,
  disabled,
  onCancel,
  onConfirm,
}: {
  plugins: ExtensionPluginMarketEntry[];
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    const timer = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <p className="font-medium text-[11px] text-muted-foreground uppercase tracking-wider">
          {t('Install preview')}
        </p>
        <h2 className="mt-1 font-semibold text-[17px] leading-6 tracking-[-0.015em]">
          {t('Install {{count}} plugin(s)', { count: plugins.length })}
        </h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-4">
          {plugins.some((p) => p.installedVersion !== undefined) && (
            <p className="rounded-xl bg-amber-500/8 px-4 py-3 text-[12px] text-amber-700 dark:text-amber-400">
              {t(
                'Updates that ask for more permissions wait for your approval in the plugin list.'
              )}
            </p>
          )}
          <ul className="divide-y divide-border/50">
            {plugins.map((plugin) => (
              <li key={plugin.id} className="space-y-1.5 py-3.5 first:pt-0">
                <p className="text-[13px]">
                  <span className="font-medium">{plugin.name}</span>{' '}
                  <span className="font-mono text-[12px] text-muted-foreground tabular-nums">
                    {plugin.latest}
                  </span>
                  {plugin.installedVersion && (
                    <span className="ml-2 text-[12px] text-muted-foreground">
                      {t('updating from {{version}}', { version: plugin.installedVersion })}
                    </span>
                  )}
                </p>
                {plugin.permissions.length === 0 ? (
                  <p className="text-[12px] text-muted-foreground">{t('No special permissions')}</p>
                ) : (
                  <ul className="space-y-1 pt-0.5">
                    {plugin.permissions.map((perm) => (
                      <li key={perm} className="text-[12px]">
                        <span className="font-mono text-muted-foreground">{perm}</span>
                        <span className="ml-2">{pluginPermissionLabel(perm)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="flex shrink-0 justify-end gap-2 border-border/60 border-t px-7 py-3.5 max-sm:px-4">
        <SettingsButton variant="ghost" onClick={onCancel}>
          {t('Cancel')}
        </SettingsButton>
        <SettingsButton variant="default" disabled={disabled || !armed} onClick={onConfirm}>
          {t('Install')}
        </SettingsButton>
      </div>
    </div>
  );
}

function BatchSummary({
  plugins,
  results,
  disabled,
  onClose,
  onRetry,
}: {
  plugins: ExtensionPluginMarketEntry[];
  results: BatchInstallResult[];
  disabled: boolean;
  onClose: () => void;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const summary = summarizeBatchResults(results);
  return (
    <div className="max-w-3xl space-y-2 rounded-xl bg-muted/40 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-[13px] tabular-nums">
          {t('{{succeeded}}/{{total}} installed', {
            succeeded: summary.succeeded,
            total: summary.total,
          })}
          {summary.needsApproval > 0 && (
            <span className="ml-2 font-normal text-[12px] text-amber-700 dark:text-amber-400">
              {t('{{count}} update(s) wait for your approval in the plugin list', {
                count: summary.needsApproval,
              })}
            </span>
          )}
        </p>
        <div className="flex items-center gap-1.5">
          <SettingsButton size="xs" variant="ghost" onClick={onClose}>
            {t('Close')}
          </SettingsButton>
          {summary.failed > 0 && (
            <SettingsButton size="xs" variant="default" disabled={disabled} onClick={onRetry}>
              {t('Retry failed ({{count}})', { count: summary.failed })}
            </SettingsButton>
          )}
        </div>
      </div>
      {summary.failures.length > 0 && (
        <ul className="max-h-32 space-y-1 overflow-y-auto pt-1">
          {summary.failures.map((failure) => (
            <li key={failure.id} className="text-[12px]">
              <span className="font-medium">{nameOf(plugins, failure.id)}</span>
              <span className="ml-2 text-destructive">{failure.error ?? t('Install failed')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BatchStatusLabel({ status }: { status: BatchCardStatus }) {
  const { t } = useI18n();
  if (status === 'installing')
    return (
      <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
        <Spinner className="size-3" />
        {t('Installing…')}
      </span>
    );
  if (!status.ok)
    return <span className="shrink-0 text-[11px] text-destructive">{t('Failed')}</span>;
  if (status.needsApproval)
    return (
      <span className="shrink-0 text-[11px] text-amber-700 dark:text-amber-400">
        {t('Awaiting approval')}
      </span>
    );
  return <span className="shrink-0 text-[11px] text-muted-foreground">{t('Installed')}</span>;
}

function MarketListStatus({ plugin }: { plugin: ExtensionPluginMarketEntry }) {
  const { t } = useI18n();
  const action = marketInstallAction(plugin);
  if (action === 'installed')
    return <span className="shrink-0 text-[11px] text-muted-foreground/80">{t('Installed')}</span>;
  if (action === 'pending')
    return (
      <span className="shrink-0 font-medium text-[11px] text-amber-700 dark:text-amber-400">
        {t('Awaiting approval')}
      </span>
    );
  if (action === 'update')
    return <span className="shrink-0 font-medium text-[11px] text-primary">{t('Update')}</span>;
  return null;
}

function InstallAction({
  plugin,
  disabled,
  onInstall,
}: {
  plugin: ExtensionPluginMarketEntry;
  disabled: boolean;
  onInstall: (id: string) => void;
}) {
  const { t } = useI18n();
  const action = marketInstallAction(plugin);
  if (action === 'installed')
    return (
      <Badge variant="secondary" className="shrink-0 font-normal text-[11px]">
        {t('Installed')}
      </Badge>
    );
  if (action === 'pending')
    return (
      <Badge variant="warning" className="shrink-0 font-normal text-[11px]">
        {t('Awaiting approval')}
      </Badge>
    );
  return (
    <SettingsButton
      size="sm"
      variant="default"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onInstall(plugin.id);
      }}
    >
      {action === 'update' ? t('Update') : t('Install')}
    </SettingsButton>
  );
}

function TierBadge({ tier }: { tier: ExtensionPluginMarketEntry['tier'] }) {
  const { t } = useI18n();
  return (
    <Badge
      variant={tier === 'official' ? 'secondary' : 'outline'}
      className="font-normal text-[11px]"
    >
      {tier === 'official' ? t('Official') : t('Community')}
    </Badge>
  );
}

function MarketListItem({
  plugin,
  active,
  disabled,
  selected,
  anySelected,
  status,
  onToggle,
  onOpen,
}: {
  plugin: ExtensionPluginMarketEntry;
  active: boolean;
  disabled: boolean;
  /** undefined：既不能装也不能更新，不参与多选 */
  selected: boolean | undefined;
  anySelected: boolean;
  status: BatchCardStatus | undefined;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const failure = status && status !== 'installing' && !status.ok ? status.error : undefined;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={plugin.name}
      aria-current={active ? 'true' : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        'group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
        active ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
      )}
    >
      <div className="relative shrink-0">
        <MarketIcon src={plugin.icon} />
        {selected !== undefined && (!disabled || selected) && (
          <Checkbox
            className={cn(
              '-top-1.5 -left-1.5 absolute transition-opacity duration-150',
              selected || anySelected
                ? 'opacity-100'
                : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-0'
            )}
            checked={selected}
            disabled={disabled}
            aria-label={t('Select {{name}}', { name: plugin.name })}
            onClick={(event) => event.stopPropagation()}
            onCheckedChange={onToggle}
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-medium text-[13px] leading-4">{plugin.name}</span>
          {plugin.tier === 'official' && (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground leading-none">
              {t('Official')}
            </span>
          )}
        </div>
        <p
          className={cn(
            'mt-0.5 truncate text-[11px] leading-4 tabular-nums',
            failure ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {failure
            ? failure
            : `${plugin.latest}${plugin.category ? ` · ${MARKET_CATEGORY_LABELS[plugin.category]}` : ''}`}
        </p>
      </div>
      {status ? <BatchStatusLabel status={status} /> : <MarketListStatus plugin={plugin} />}
    </div>
  );
}

function MarketDetail({
  plugin,
  disabled,
  onMobileBack,
  onInstall,
}: {
  plugin: ExtensionPluginMarketEntry;
  disabled: boolean;
  onMobileBack?: () => void;
  onInstall: (id: string) => void;
}) {
  const { t } = useI18n();
  const homepage = httpHomepage(plugin.homepage);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {onMobileBack && (
        <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
          <SettingsButton size="xs" variant="ghost" onClick={onMobileBack}>
            <ArrowLeft className="size-3.5" />
            {t('Back to list')}
          </SettingsButton>
        </div>
      )}
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-5 max-sm:px-4">
        <div className="flex max-w-3xl flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <MarketIcon src={plugin.icon} large />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                  {plugin.name}
                </h2>
                <TierBadge tier={plugin.tier} />
                {plugin.category && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    {MARKET_CATEGORY_LABELS[plugin.category]}
                  </Badge>
                )}
              </div>
              <p className="font-mono text-[12px] text-muted-foreground tabular-nums">
                {plugin.id} · v{plugin.latest}
                {plugin.installedVersion ? ` · 已装 ${plugin.installedVersion}` : ''}
              </p>
              {plugin.description && (
                <p className="pt-0.5 text-[13px] text-foreground/85 leading-relaxed">
                  {plugin.description}
                </p>
              )}
              {homepage && (
                <a
                  href={homepage}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 pt-0.5 text-[12px] text-primary hover:underline"
                >
                  <ExternalLink className="size-3" />
                  {t('Homepage')}
                </a>
              )}
            </div>
          </div>
          <InstallAction plugin={plugin} disabled={disabled} onInstall={onInstall} />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-6 max-sm:px-4">
        <div className="max-w-3xl space-y-7">
          {plugin.screenshots && plugin.screenshots.length > 0 && (
            <div className="flex gap-3 overflow-x-auto pb-1">
              {plugin.screenshots.map((shot) => (
                <img
                  key={shot.url}
                  src={shot.url}
                  alt={shot.alt}
                  title={shot.alt}
                  loading="lazy"
                  className="h-48 shrink-0 rounded-lg bg-muted/40 object-cover"
                />
              ))}
            </div>
          )}

          <section className="space-y-2.5">
            <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
              {t('Permissions & capabilities')}
            </h3>
            {plugin.permissions.length === 0 ? (
              <p className="text-[12px] text-muted-foreground">{t('No special permissions')}</p>
            ) : (
              <ul className="divide-y divide-border/40 rounded-xl bg-muted/25 px-4">
                {plugin.permissions.map((perm) => (
                  <li
                    key={perm}
                    className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5 text-[13px]"
                  >
                    <span className="text-foreground/90">{pluginPermissionLabel(perm)}</span>
                    <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground/80">
                      {perm}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-2.5">
            <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
              {t('Usage guide')}
            </h3>
            <PluginReadmeBody
              pluginId={plugin.id}
              from="market"
              homepage={plugin.homepage}
              showLink={false}
            />
          </section>
        </div>
      </div>
    </div>
  );
}

function MarketIcon({ src, large }: { src?: string; large?: boolean }) {
  const [brokenSrc, setBrokenSrc] = React.useState<string | undefined>(undefined);
  const broken = src !== undefined && brokenSrc === src;
  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
        large ? 'size-12 rounded-xl' : 'size-8 rounded-lg'
      )}
    >
      {src && !broken ? (
        <img
          src={src}
          alt=""
          className={large ? 'size-7 object-contain' : 'size-4.5 object-contain'}
          onError={() => setBrokenSrc(src)}
        />
      ) : (
        <Puzzle className={cn(large ? 'size-5' : 'size-4', 'text-muted-foreground')} />
      )}
    </div>
  );
}
