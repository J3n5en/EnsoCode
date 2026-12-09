import {
  MARKET_CATEGORY_LABELS,
  type MarketCategory,
} from '@shared/extensionPlugins/marketCategories';
import type {
  ExtensionPluginMarketEntry,
  ExtensionPluginMarketList,
} from '@shared/extensionPlugins/types';
import { ArrowLeft, ExternalLink, Puzzle } from 'lucide-react';
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { addToast } from '@/components/ui/toast';
import { type TFunction, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { pluginPermissionLabel } from '@/plugins/pluginMeta';
import { SettingsButton, SettingsSwitch } from './kit';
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
type BatchState =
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

const batchable = (plugin: ExtensionPluginMarketEntry) => {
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

export function PluginMarket({
  disabled,
  installedKey,
  onInstall,
  initialQuery = '',
}: {
  /** 打开时预填的搜索词；按 id、名称、描述与标签匹配 */
  initialQuery?: string;
  disabled: boolean;
  /** 已装插件版本变化时刷新安装状态 */
  installedKey: string;
  onInstall: (id: string) => void;
}) {
  const { t } = useI18n();
  const api = window.electronAPI.extensionPlugins;
  const [list, setList] = React.useState<ExtensionPluginMarketList | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [query, setQuery] = React.useState(initialQuery);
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

  const setMirror = async (on: boolean) => {
    await api.setMarketChinaMirror(on);
    await load(true);
  };

  const all = list?.ok === true ? list.plugins : [];
  const sections = marketSections(all);
  const active = sections.some((item) => item.id === section) ? section : 'all';
  const plugins = filterMarketPlugins(all, { query, section: active });
  const detail = selected ? all.find((p) => p.id === selected) : undefined;
  const chosen = [...selection].flatMap((id) => {
    const plugin = all.find((p) => p.id === id);
    return plugin && batchable(plugin) ? [plugin] : [];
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

  return (
    <div className="flex h-[min(72vh,720px)] min-h-0 flex-col gap-3 sm:flex-row sm:gap-4">
      <nav
        aria-label="插件分类"
        className="flex shrink-0 gap-1 overflow-x-auto pb-1 sm:block sm:w-36 sm:space-y-0.5 sm:overflow-y-auto sm:pb-0"
      >
        {sections.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={active === item.id}
            onClick={() => {
              setSection(item.id);
              setSelected(null);
            }}
            className={cn(
              'flex shrink-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent sm:w-full',
              active === item.id && 'bg-accent font-medium'
            )}
          >
            <span className="truncate whitespace-nowrap">{marketSectionLabel(item.id)}</span>
            <span className="text-muted-foreground text-xs tabular-nums">{item.count}</span>
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="min-w-40 flex-1"
            value={query}
            placeholder={t('Search plugins')}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(null);
            }}
          />
          <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground text-xs">
            <SettingsSwitch
              checked={list?.chinaMirror ?? false}
              disabled={loading}
              onCheckedChange={(on) => void setMirror(on)}
            />
            {t('China mirror')}
          </label>
          <SettingsButton variant="ghost" disabled={loading} onClick={() => void load(true)}>
            {loading ? <Spinner /> : t('Refresh')}
          </SettingsButton>
          {chosen.length > 0 && (
            <>
              <SettingsButton
                variant="default"
                disabled={disabled || batch.phase === 'confirm' || running}
                onClick={() => setBatch({ phase: 'confirm', plugins: chosen })}
              >
                {t('Install selected ({{count}})', { count: chosen.length })}
              </SettingsButton>
              <SettingsButton
                variant="ghost"
                disabled={batch.phase === 'confirm' || running}
                onClick={() => setSelection(new Set())}
              >
                {t('Clear selection')}
              </SettingsButton>
            </>
          )}
        </div>
        {list?.ok === false && <p className="text-destructive text-sm">{list.error}</p>}
        {list?.ok === true && list.stale && (
          <p className="text-muted-foreground text-xs">
            {t('Could not reach the marketplace; showing the last saved list.')}
          </p>
        )}
        {batch.phase === 'running' && (
          <div className="space-y-1.5">
            <p className="text-muted-foreground text-xs">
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
          <BatchSummary
            plugins={batch.plugins}
            results={batch.results}
            disabled={disabled}
            onClose={() => setBatch({ phase: 'idle' })}
            onRetry={() =>
              void runBatch(
                batch.plugins,
                summarizeBatchResults(batch.results).failures.map((f) => f.id)
              )
            }
          />
        )}
        {batch.phase === 'confirm' && (
          <BatchConfirm
            plugins={batch.plugins}
            disabled={disabled}
            onCancel={() => setBatch({ phase: 'idle' })}
            onConfirm={() => confirmBatch(batch.plugins)}
          />
        )}
        {/* 确认期间只隐藏不卸载，取消后回到原来的滚动位置 */}
        <div hidden={batch.phase === 'confirm'} className="min-h-0 flex-1 overflow-y-auto pr-1">
          {detail ? (
            <MarketDetail
              plugin={detail}
              disabled={disabled || running}
              onBack={() => setSelected(null)}
              onInstall={onInstall}
            />
          ) : list?.ok === true && plugins.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('No matching plugins')}</p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {plugins.map((p) => (
                <MarketCard
                  key={p.id}
                  plugin={p}
                  disabled={disabled || running}
                  selected={batchable(p) ? selection.has(p.id) : undefined}
                  status={statuses.get(p.id)}
                  onToggle={() => setSelection((prev) => togglePluginSelection(prev, p.id))}
                  onOpen={() => setSelected(p.id)}
                  onInstall={onInstall}
                />
              ))}
            </div>
          )}
        </div>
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
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <p className="font-medium text-base">
        {t('Install {{count}} plugin(s)', { count: plugins.length })}
      </p>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {plugins.some((p) => p.installedVersion !== undefined) && (
          <p className="rounded-md bg-amber-500/10 px-2 py-1.5 text-amber-700 text-xs dark:text-amber-400">
            {t('Updates that ask for more permissions wait for your approval in the plugin list.')}
          </p>
        )}
        <ul className="space-y-3">
          {plugins.map((plugin) => (
            <li key={plugin.id} className="space-y-1">
              <p className="text-sm">
                <span className="font-medium">{plugin.name}</span> {plugin.latest}
                {plugin.installedVersion && (
                  <span className="ml-2 text-muted-foreground text-xs">
                    {t('updating from {{version}}', { version: plugin.installedVersion })}
                  </span>
                )}
              </p>
              {plugin.permissions.length === 0 ? (
                <p className="text-muted-foreground text-xs">{t('No special permissions')}</p>
              ) : (
                <ul className="space-y-0.5">
                  {plugin.permissions.map((perm) => (
                    <li key={perm} className="text-xs">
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
      <div className="flex justify-end gap-2">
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
    <div className="space-y-2 rounded-lg bg-muted/30 p-3">
      <p className="text-sm">
        {t('{{succeeded}}/{{total}} installed', {
          succeeded: summary.succeeded,
          total: summary.total,
        })}
        {summary.needsApproval > 0 && (
          <span className="ml-2 text-amber-700 text-xs dark:text-amber-400">
            {t('{{count}} update(s) wait for your approval in the plugin list', {
              count: summary.needsApproval,
            })}
          </span>
        )}
      </p>
      {summary.failures.length > 0 && (
        <ul className="max-h-32 space-y-0.5 overflow-y-auto">
          {summary.failures.map((failure) => (
            <li key={failure.id} className="text-xs">
              <span className="font-medium">{nameOf(plugins, failure.id)}</span>
              <span className="ml-2 text-destructive">{failure.error ?? t('Install failed')}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end gap-2">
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
  );
}

function BatchStatusLabel({ status }: { status: BatchCardStatus }) {
  const { t } = useI18n();
  if (status === 'installing')
    return (
      <span className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
        <Spinner className="size-3" />
        {t('Installing…')}
      </span>
    );
  if (!status.ok) return <span className="shrink-0 text-destructive text-xs">{t('Failed')}</span>;
  if (status.needsApproval)
    return (
      <span className="shrink-0 text-amber-700 text-xs dark:text-amber-400">
        {t('Awaiting approval')}
      </span>
    );
  return <span className="shrink-0 text-muted-foreground text-xs">{t('Installed')}</span>;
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
    return <span className="shrink-0 text-muted-foreground text-xs">{t('Installed')}</span>;
  if (action === 'pending')
    return (
      <span className="shrink-0 text-amber-700 text-xs dark:text-amber-400">
        {t('Awaiting approval')}
      </span>
    );
  return (
    <SettingsButton
      size="xs"
      variant={action === 'update' ? 'default' : 'outline'}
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
    <Badge variant={tier === 'official' ? 'secondary' : 'outline'} className="text-[11px]">
      {tier === 'official' ? t('Official') : t('Community')}
    </Badge>
  );
}

function MarketCard({
  plugin,
  disabled,
  selected,
  status,
  onToggle,
  onOpen,
  onInstall,
}: {
  plugin: ExtensionPluginMarketEntry;
  disabled: boolean;
  /** undefined：既不能装也不能更新，不参与多选 */
  selected: boolean | undefined;
  status: BatchCardStatus | undefined;
  onToggle: () => void;
  onOpen: () => void;
  onInstall: (id: string) => void;
}) {
  const { t } = useI18n();
  const failure = status && status !== 'installing' && !status.ok ? status.error : undefined;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={plugin.name}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      className="flex cursor-pointer flex-col gap-2 rounded-lg bg-muted/30 p-3 text-left transition-colors hover:bg-accent/50"
    >
      <div className="flex items-start gap-3">
        <div className="relative shrink-0">
          <MarketIcon src={plugin.icon} />
          {selected !== undefined && (
            <Checkbox
              className="-top-1.5 -left-1.5 absolute"
              checked={selected}
              disabled={disabled}
              aria-label={t('Select {{name}}', { name: plugin.name })}
              onClick={(event) => event.stopPropagation()}
              onCheckedChange={onToggle}
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm">
            <span className="truncate font-medium">{plugin.name}</span>
            <TierBadge tier={plugin.tier} />
          </p>
          <p className="text-muted-foreground text-xs">
            {plugin.latest}
            {plugin.category ? ` · ${MARKET_CATEGORY_LABELS[plugin.category]}` : ''}
          </p>
        </div>
        {status ? (
          <BatchStatusLabel status={status} />
        ) : (
          <InstallAction plugin={plugin} disabled={disabled} onInstall={onInstall} />
        )}
      </div>
      {failure && <p className="line-clamp-2 text-destructive text-xs">{failure}</p>}
      {plugin.description && (
        <p className="line-clamp-2 text-muted-foreground text-xs">{plugin.description}</p>
      )}
    </div>
  );
}

function MarketDetail({
  plugin,
  disabled,
  onBack,
  onInstall,
}: {
  plugin: ExtensionPluginMarketEntry;
  disabled: boolean;
  onBack: () => void;
  onInstall: (id: string) => void;
}) {
  const { t } = useI18n();
  const homepage = httpHomepage(plugin.homepage);
  return (
    <div className="space-y-4">
      <SettingsButton size="xs" variant="ghost" onClick={onBack}>
        <ArrowLeft className="size-3.5" />
        返回
      </SettingsButton>
      <div className="flex items-start gap-3">
        <MarketIcon src={plugin.icon} large />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-base">{plugin.name}</span>
            <TierBadge tier={plugin.tier} />
            {plugin.category && (
              <Badge variant="outline" className="text-[11px]">
                {MARKET_CATEGORY_LABELS[plugin.category]}
              </Badge>
            )}
          </p>
          <p className="font-mono text-muted-foreground text-xs">
            {plugin.id} · {plugin.latest}
            {plugin.installedVersion ? ` · 已装 ${plugin.installedVersion}` : ''}
          </p>
          {plugin.description && <p className="text-sm">{plugin.description}</p>}
          {homepage && (
            <a
              href={homepage}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-primary text-xs hover:underline"
            >
              <ExternalLink className="size-3" />
              {t('Homepage')}
            </a>
          )}
        </div>
        <InstallAction plugin={plugin} disabled={disabled} onInstall={onInstall} />
      </div>
      {plugin.screenshots && plugin.screenshots.length > 0 && (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {plugin.screenshots.map((shot) => (
            <img
              key={shot.url}
              src={shot.url}
              alt={shot.alt}
              title={shot.alt}
              loading="lazy"
              className="h-44 shrink-0 rounded-md object-cover"
            />
          ))}
        </div>
      )}
      <section className="space-y-1">
        <h3 className="font-medium text-sm">权限</h3>
        {plugin.permissions.length === 0 ? (
          <p className="text-muted-foreground text-xs">无特殊权限</p>
        ) : (
          <ul className="space-y-0.5">
            {plugin.permissions.map((perm) => (
              <li key={perm} className="text-xs">
                <span className="font-mono text-muted-foreground">{perm}</span>
                <span className="ml-2">{pluginPermissionLabel(perm)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="space-y-1">
        <h3 className="font-medium text-sm">{t('Usage guide')}</h3>
        <PluginReadmeBody
          pluginId={plugin.id}
          from="market"
          homepage={plugin.homepage}
          showLink={false}
        />
      </section>
    </div>
  );
}

function MarketIcon({ src, large }: { src?: string; large?: boolean }) {
  const [broken, setBroken] = React.useState(false);
  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md bg-muted',
        large ? 'size-12' : 'size-9'
      )}
    >
      {src && !broken ? (
        <img
          src={src}
          alt=""
          className={large ? 'size-7 object-contain' : 'size-5 object-contain'}
          onError={() => setBroken(true)}
        />
      ) : (
        <Puzzle className="size-4 text-muted-foreground" />
      )}
    </div>
  );
}
