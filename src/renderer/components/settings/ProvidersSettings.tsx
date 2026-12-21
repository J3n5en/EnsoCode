import { AGY_PROVIDER_ID } from '@shared/agy/constants';
import { agySettingsProvider, parseAgySettings } from '@shared/agy/settings';
import { type AgyAuthStatus, EMPTY_AGY_SETTINGS } from '@shared/agy/types';
import { isClassifierOnlyProvider } from '@shared/providerCatalog';
import { CUSTOM_VENDOR_ID, vendorLabel, vendorOf } from '@shared/providerGroups';
import type { ModelProvider, OauthAccount, SubagentModelEntry } from '@shared/types';
import {
  type VirtualModelEntry,
  virtualModelsAffectedByProvider,
  withAffectedVirtualModels,
} from '@shared/virtualModels';
import {
  ArrowLeft,
  ChevronRight,
  GitBranch,
  HardDriveDownload,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { refreshOauthCredentialState } from '@/components/oauth/OauthCredentialBootstrap';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { addToast } from '@/components/ui/toast';
import { useCachedAccountUsage } from '@/hooks/useAccountUsage';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useAgyAuthStore } from '@/stores/agyAuth';
import { useMaterializedProviders } from '@/stores/modelDirectory/useProviders';
import { invalidateModelMeta } from '@/stores/modelMeta';
import { useSettingsStore } from '@/stores/settings';
import { AgyCliSettings } from './AgyCliSettings';
import { ApprovalReviewerPicker } from './ApprovalReviewerPicker';
import { ClassifierModelPicker } from './ClassifierModelPicker';
import { chatgptPoolSources, createChatgptPoolProvider, providerDisplayName } from './chatgptPool';
import { API_KIND_LABELS } from './constants';
import { DefaultModelPicker } from './DefaultModelPicker';
import { GitCommitSettings } from './GitCommitSettings';
import { ImageGenerationPicker } from './ImageGenerationPicker';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsPage,
  SettingsSearch,
  SettingsSection,
} from './kit';
import { LocalImportDialog } from './LocalImportDialog';
import { NewSessionBadge } from './NewSessionBadge';
import { AccountUsageBlock } from './OauthProvidersDialog';
import { ProviderInlineEditor } from './ProviderEditDialog';
import { ProviderSetupWizard } from './ProviderSetupWizard';
import {
  applyFetchedModels,
  fetchAllProviderModels,
  type ProviderFetchOutcome,
  refreshProvider,
  useProviderFetchState,
} from './providerFetch';
import { ProviderGroupLabel } from './providerGroupLabel';
import { resolveProviderLogo } from './providerLogos';
import {
  countProviderListFilters,
  enabledModelStats,
  filterProviderList,
  type ModelCenterReveal,
  type ModelCenterTab,
  type ProviderDetailTarget,
  type ProviderInspectorTab,
  type ProviderListFilter,
  resolveModelCenterReveal,
} from './providersWorkspaceModel';
import { SubagentModelsInspectorPanel } from './SubagentModelsSettings';
import { useConfirmLeave, useSettingsLeaveGuard } from './settingsLeaveGuard';
import { TitleSummaryPicker } from './TitleSummaryPicker';
import { useOauthProviderInfos } from './useOauthProviderInfos';
import { useVirtualModelSeed, VirtualModelInspectorPanel } from './VirtualModelsSettings';

const FILTER_OPTIONS: readonly ProviderListFilter[] = ['all', 'oauth', 'api'];
const EMPTY_PROVIDERS: readonly ModelProvider[] = [];
const EMPTY_VIRTUAL_MODELS: readonly VirtualModelEntry[] = [];
const EMPTY_SUBAGENT_MODELS: readonly SubagentModelEntry[] = [];

type ListOpener = {
  attr: 'data-provider-open' | 'data-virtual-open' | 'data-settings-row';
  value: string;
};

function isPartialVirtualFieldReveal(
  rowId: string | null | undefined,
  reveal: ModelCenterReveal | null
): boolean {
  return (
    reveal !== null &&
    reveal.tab === 'virtual' &&
    reveal.virtualId === undefined &&
    rowId !== 'providers.virtual-models'
  );
}

function agyAuthStatusLabel(status: AgyAuthStatus, t: (key: string) => string): string {
  switch (status.status) {
    case 'signed-in':
      return t('Signed in');
    case 'signed-out':
      return t('Not signed in');
    case 'not-installed':
      return t('agy is not installed');
    case 'too-old':
      return t('agy is older than 1.5.1');
    default:
      return t('Status unknown');
  }
}

function ProviderLogoWell({
  vendorId,
  label,
  enabled,
  large = false,
}: {
  vendorId: string;
  label: string;
  enabled: boolean;
  large?: boolean;
}) {
  const logo = resolveProviderLogo(vendorId, label);
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
        large ? 'size-10 rounded-xl' : 'size-9 rounded-lg',
        enabled ? 'text-foreground/85' : 'text-muted-foreground/70'
      )}
    >
      {logo?.kind === 'mark' ? (
        <svg
          viewBox="0 0 24 24"
          className={cn('fill-current', large ? 'size-5' : 'size-4')}
          aria-hidden="true"
        >
          <path d={logo.path} />
        </svg>
      ) : logo?.kind === 'letter' ? (
        <span className={cn('font-semibold', large ? 'text-sm' : 'text-xs')}>{logo.letter}</span>
      ) : (
        <KeyRound className="size-4" />
      )}
    </span>
  );
}

function SubscriptionUsage({
  accountKey,
  compact = false,
}: {
  accountKey: string;
  compact?: boolean;
}) {
  const info = useCachedAccountUsage(accountKey);
  if (!info || info.error) return null;
  if (compact) {
    return (
      <div className="mt-1.5 max-w-md">
        <AccountUsageBlock info={info} />
      </div>
    );
  }
  return (
    <div className="rounded-xl bg-muted/25 px-4 py-3">
      <AccountUsageBlock info={info} />
    </div>
  );
}

function ProviderRefreshButton({
  provider,
  compact = false,
  onStart,
}: {
  provider: ModelProvider;
  compact?: boolean;
  onStart: () => void;
}) {
  const { t } = useI18n();
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const { refreshing, error } = useProviderFetchState([provider.id]);
  const title = error ? `${t('Refresh failed')}: ${error}` : t('Refresh provider models');
  return (
    <SettingsButton
      size={compact ? 'icon' : 'sm'}
      variant={compact ? 'ghost' : 'outline'}
      className={cn(error && 'text-destructive')}
      disabled={refreshing}
      aria-label={t('Refresh provider models')}
      title={title}
      data-provider-refresh={provider.id}
      onClick={() => {
        onStart();
        void refreshProvider(provider, updateProvider);
      }}
    >
      {refreshing ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <RefreshCw className={cn('size-3.5', error && 'text-destructive')} />
      )}
      {!compact && t('Refresh models')}
    </SettingsButton>
  );
}

function ProviderFetchFailure({
  providerId,
  fetchOutcome,
  compact = false,
}: {
  providerId: string;
  fetchOutcome: ProviderFetchOutcome | undefined;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const { error } = useProviderFetchState([providerId]);
  const message = error ?? (fetchOutcome?.status === 'failed' ? fetchOutcome.message : null);
  if (!message) return null;
  return (
    <p
      role="status"
      className={cn(
        'text-destructive-text text-xs',
        compact ? 'mt-1' : 'rounded-xl bg-destructive/8 px-4 py-2.5'
      )}
    >
      {t('Fetch failed')}: {message}
    </p>
  );
}

function ProviderListRow({
  provider,
  vendorId,
  vendorName,
  account,
  modelCount,
  fetchOutcome,
  removeErrorMessage,
  onOpen,
  onToggleEnabled,
  onRefreshStart,
  onRetryRemove,
  onDeleteAnyway,
}: {
  provider: ModelProvider;
  vendorId: string;
  vendorName: string;
  account?: OauthAccount;
  modelCount: number;
  fetchOutcome?: ProviderFetchOutcome;
  removeErrorMessage?: string;
  onOpen: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onRefreshStart: () => void;
  onRetryRemove: () => void;
  onDeleteAnyway: () => void;
}) {
  const { t } = useI18n();
  const isSubscription = Boolean(provider.oauthAccountKey);
  const classifierOnly = isClassifierOnlyProvider(provider);
  const primaryLabel = provider.oauthAccountPool
    ? providerDisplayName(provider, t)
    : isSubscription
      ? (account?.email ?? provider.oauthAccountKey ?? provider.name)
      : provider.name;

  const meta = classifierOnly
    ? t('Classification only, not for chat')
    : [
        provider.oauthAccountPool
          ? t('{{count}} accounts', { count: provider.oauthAccountPool.accountKeys.length })
          : !isSubscription && provider.baseUrl
            ? provider.baseUrl
            : undefined,
        modelCount > 0 ? t('{{count}} models', { count: modelCount }) : undefined,
      ]
        .filter(Boolean)
        .join(' · ');

  return (
    <div
      data-settings-row={`providers.${provider.id}`}
      className="transition-colors duration-150 hover:bg-accent/50"
    >
      <div className="relative flex items-center justify-between gap-3 px-4 py-3.5 max-sm:px-3">
        <div className="flex min-w-0 flex-1 items-center gap-3.5">
          <ProviderLogoWell vendorId={vendorId} label={vendorName} enabled={provider.enabled} />
          <div className="min-w-0 flex-1">
            <button
              type="button"
              data-provider-open={provider.id}
              onClick={onOpen}
              className="block w-full cursor-pointer text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
            >
              <span className="flex flex-wrap items-center gap-1.5">
                <span
                  className={cn(
                    'truncate font-medium text-[13.5px] leading-5',
                    !provider.enabled && 'text-muted-foreground line-through'
                  )}
                >
                  {primaryLabel}
                </span>
                {provider.oauthAccountPool ? (
                  <Badge
                    variant="secondary"
                    className="shrink-0 px-1.5 py-0 font-normal text-[10px]"
                  >
                    {t('Pool')}
                  </Badge>
                ) : isSubscription ? (
                  account?.plan && (
                    <Badge
                      variant="secondary"
                      className="shrink-0 px-1.5 py-0 font-medium text-[10px] uppercase"
                    >
                      {account.plan}
                    </Badge>
                  )
                ) : (
                  <Badge variant="outline" className="shrink-0 px-1.5 py-0 font-normal text-[10px]">
                    {API_KIND_LABELS[provider.api] ?? provider.api}
                  </Badge>
                )}
                {provider.importedFrom && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 px-1.5 py-0 font-normal text-[10px]"
                  >
                    {provider.importedFrom}
                  </Badge>
                )}
              </span>
              {meta && (
                <span
                  className={cn(
                    'mt-0.5 block truncate text-[12px] text-muted-foreground',
                    !isSubscription && !classifierOnly && 'font-mono text-[11.5px]'
                  )}
                >
                  {meta}
                </span>
              )}
            </button>
            {provider.oauthAccountKey && !provider.oauthAccountPool && (
              <SubscriptionUsage accountKey={provider.oauthAccountKey} compact />
            )}
            <ProviderFetchFailure providerId={provider.id} fetchOutcome={fetchOutcome} compact />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div className="relative z-10 flex items-center gap-2">
            <ProviderRefreshButton provider={provider} compact onStart={onRefreshStart} />
            <Switch
              aria-label={primaryLabel}
              checked={provider.enabled}
              onCheckedChange={onToggleEnabled}
            />
          </div>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </div>
      </div>

      {removeErrorMessage && (
        <div
          role="alert"
          data-settings-row="providers.sign-out-failed-message"
          className="flex flex-wrap items-center justify-between gap-2 border-destructive/20 border-t bg-destructive/8 px-4 py-2.5 max-sm:px-3"
        >
          <span className="text-destructive-text text-xs">
            {t('Sign-out failed: {{message}}', { message: removeErrorMessage })}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <SettingsButton size="xs" onClick={onRetryRemove}>
              {t('Retry')}
            </SettingsButton>
            <SettingsButton
              size="xs"
              variant="ghost"
              className="text-destructive-text"
              onClick={onDeleteAnyway}
            >
              {t('Delete anyway')}
            </SettingsButton>
          </div>
        </div>
      )}
    </div>
  );
}

export function ProvidersSettings({ revealRowId }: { revealRowId?: string | null } = {}) {
  const { t, locale } = useI18n();
  const providers = useSettingsStore((state) => state.providers ?? EMPTY_PROVIDERS);
  const virtualModels = useSettingsStore((state) => state.virtualModels ?? EMPTY_VIRTUAL_MODELS);
  const subagentModelsEnabled = useSettingsStore((state) => Boolean(state.subagentModelsEnabled));
  const subagentModels = useSettingsStore((state) => state.subagentModels ?? EMPTY_SUBAGENT_MODELS);
  const materializedProviders = useMaterializedProviders();
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const addProviders = useSettingsStore((state) => state.addProviders);
  const removeProvider = useSettingsStore((state) => state.removeProvider);
  const addVirtualModel = useSettingsStore((state) => state.addVirtualModel);
  const updateVirtualModel = useSettingsStore((state) => state.updateVirtualModel);
  const agyAdded = parseAgySettings(useSettingsStore((state) => state.agy)).added;
  const setAgy = useSettingsStore((state) => state.setAgy);
  const agyStatus = useAgyAuthStore((state) => state.status);
  const { seed: virtualSeed } = useVirtualModelSeed();
  const oauthInfos = useOauthProviderInfos();

  const [importOpen, setImportOpen] = React.useState(false);
  const [setupOpen, setSetupOpen] = React.useState(false);
  const [pendingRemove, setPendingRemove] = React.useState<ModelProvider | null>(null);
  const [removingId, setRemovingId] = React.useState<string | null>(null);
  const [removeError, setRemoveError] = React.useState<{
    providerId: string;
    message: string;
  } | null>(null);
  const [fetching, setFetching] = React.useState(false);
  const [catalogRefreshing, setCatalogRefreshing] = React.useState(false);
  const [fetchOutcomes, setFetchOutcomes] = React.useState<Record<
    string,
    ProviderFetchOutcome
  > | null>(null);

  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState<ProviderListFilter>('all');
  const [initialReveal] = React.useState(() =>
    resolveModelCenterReveal(revealRowId, providers, virtualModels, agyAdded)
  );
  const [activeTab, setActiveTab] = React.useState<ModelCenterTab>(
    () => initialReveal?.tab ?? 'providers'
  );
  const [providerDetail, setProviderDetail] = React.useState<ProviderDetailTarget | null>(() =>
    initialReveal?.tab === 'providers' ? (initialReveal.detail ?? null) : null
  );
  const [providerInspectorTab, setProviderInspectorTab] = React.useState<ProviderInspectorTab>(
    () => (initialReveal?.tab === 'providers' ? (initialReveal.providerTab ?? 'models') : 'models')
  );
  const [virtualDetailId, setVirtualDetailId] = React.useState<string | null>(() =>
    initialReveal?.tab === 'virtual' ? (initialReveal.virtualId ?? null) : null
  );

  const [unsavedProviderId, setUnsavedProviderId] = React.useState<string | null>(null);
  const leaveMessage = unsavedProviderId
    ? t('Your edits to this provider have not been saved. Discard them?')
    : null;
  useSettingsLeaveGuard(leaveMessage);
  const { confirmLeave, leaveDialog } = useConfirmLeave();
  const reportDirty = React.useCallback((providerId: string, dirty: boolean) => {
    setUnsavedProviderId((current) =>
      dirty ? providerId : current === providerId ? null : current
    );
  }, []);
  const leaveEditor = React.useCallback(
    (action: () => void) => {
      confirmLeave(leaveMessage, () => {
        setUnsavedProviderId(null);
        action();
      });
    },
    [confirmLeave, leaveMessage]
  );

  const revealedRowId = React.useRef<string | null>(
    initialReveal && !isPartialVirtualFieldReveal(revealRowId, initialReveal)
      ? (revealRowId ?? null)
      : null
  );
  const partialRevealRowId = React.useRef<string | null>(
    isPartialVirtualFieldReveal(revealRowId, initialReveal) ? (revealRowId ?? null) : null
  );
  React.useEffect(() => {
    if (!revealRowId) {
      revealedRowId.current = null;
      partialRevealRowId.current = null;
      return;
    }
    if (revealRowId === revealedRowId.current) return;
    // 字段定位先落在 Virtual 列表；虚拟模型异步到达后只在用户仍停在原处时升级一次
    if (
      revealRowId === partialRevealRowId.current &&
      (activeTab !== 'virtual' || virtualDetailId !== null)
    ) {
      revealedRowId.current = revealRowId;
      return;
    }
    const next = resolveModelCenterReveal(revealRowId, providers, virtualModels, agyAdded);
    if (!next) return;
    if (isPartialVirtualFieldReveal(revealRowId, next)) {
      if (revealRowId === partialRevealRowId.current) return;
      partialRevealRowId.current = revealRowId;
    } else {
      revealedRowId.current = revealRowId;
      partialRevealRowId.current = null;
    }
    const applyReveal = () => {
      setActiveTab(next.tab);
      switch (next.tab) {
        case 'providers':
          setFilter('all');
          setQuery('');
          setProviderDetail(next.detail ?? null);
          if (next.providerTab) setProviderInspectorTab(next.providerTab);
          setVirtualDetailId(null);
          break;
        case 'virtual':
          setProviderDetail(null);
          setVirtualDetailId(next.virtualId ?? null);
          break;
        case 'features':
        case 'subagents':
          setProviderDetail(null);
          setVirtualDetailId(null);
          break;
        default: {
          const _exhaustive: never = next;
          return _exhaustive;
        }
      }
    };
    if (
      next.tab === 'providers' &&
      next.detail?.kind === 'provider' &&
      next.detail.id === unsavedProviderId
    ) {
      applyReveal();
    } else {
      leaveEditor(applyReveal);
    }
  }, [
    revealRowId,
    providers,
    virtualModels,
    agyAdded,
    unsavedProviderId,
    leaveEditor,
    activeTab,
    virtualDetailId,
  ]);

  const filterCounts = React.useMemo(
    () => countProviderListFilters(providers, agyAdded),
    [providers, agyAdded]
  );

  const filtered = React.useMemo(
    () =>
      filterProviderList({
        providers,
        oauthInfos,
        query,
        filter,
        agyAdded,
      }),
    [providers, oauthInfos, query, filter, agyAdded]
  );

  const stats = React.useMemo(
    () => enabledModelStats(providers, materializedProviders),
    [providers, materializedProviders]
  );

  const materializedById = React.useMemo(() => {
    const map = new Map<string, ModelProvider>();
    for (const entry of materializedProviders) map.set(entry.id, entry);
    return map;
  }, [materializedProviders]);

  const activeSubagentCount = React.useMemo(
    () => subagentModels.filter((entry) => entry.enabled !== false).length,
    [subagentModels]
  );

  const detailProvider =
    activeTab === 'providers' && providerDetail?.kind === 'provider'
      ? (providers.find((item) => item.id === providerDetail.id) ?? null)
      : null;
  const detailAgy = activeTab === 'providers' && providerDetail?.kind === 'agy' && agyAdded;
  const detailVirtual =
    activeTab === 'virtual' && virtualDetailId
      ? (virtualModels.find((item) => item.id === virtualDetailId) ?? null)
      : null;
  const inDetailView = detailProvider !== null || detailAgy || detailVirtual !== null;

  const detailRootRef = React.useRef<HTMLDivElement>(null);
  const listScrollRef = React.useRef<HTMLDivElement>(null);
  const listOpener = React.useRef<ListOpener | null>(null);
  const pendingFocus = React.useRef<'detail' | 'list' | null>(null);
  React.useEffect(() => {
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (inDetailView) {
      // 详情头部第一个按钮就是返回
      if (target === 'detail') detailRootRef.current?.querySelector<HTMLElement>('button')?.focus();
      return;
    }
    const opener = listOpener.current;
    listOpener.current = null;
    if (target !== 'list' || !opener) return;
    const buttons = listScrollRef.current?.querySelectorAll<HTMLElement>(`[${opener.attr}]`) ?? [];
    [...buttons].find((button) => button.getAttribute(opener.attr) === opener.value)?.focus();
  }, [inDetailView]);

  const openFromList = (opener: ListOpener, open: () => void) => {
    listOpener.current = opener;
    pendingFocus.current = 'detail';
    open();
  };

  const backToList = (close: () => void) => {
    pendingFocus.current = 'list';
    close();
  };

  const clearFetchOutcome = (providerId: string) => {
    setFetchOutcomes((current) => {
      if (!current || !(providerId in current)) return current;
      const next = { ...current };
      delete next[providerId];
      return next;
    });
  };

  const clearFilter = () => {
    setFilter('all');
    setQuery('');
  };

  const openProviderDetail = (id: string, tab: ProviderInspectorTab = 'models') => {
    setProviderDetail({ kind: 'provider', id });
    setProviderInspectorTab(tab);
  };

  const switchTopTab = (tab: ModelCenterTab) => {
    leaveEditor(() => {
      setActiveTab(tab);
      setProviderDetail(null);
      setVirtualDetailId(null);
    });
  };

  const performRemove = async (provider: ModelProvider, options?: { skipLogout?: boolean }) => {
    if (provider.id === AGY_PROVIDER_ID) {
      setAgy(EMPTY_AGY_SETTINGS);
      useAgyAuthStore.setState({ status: { status: 'unknown' }, cachedModels: [] });
      setProviderDetail((current) => (current?.kind === 'agy' ? null : current));
      return;
    }
    setRemovingId(provider.id);
    setRemoveError(null);
    if (provider.oauthAccountKey && !provider.oauthAccountPool && !options?.skipLogout) {
      try {
        await window.electronAPI.providers.oauthLogout(provider.oauthAccountKey);
        await refreshOauthCredentialState();
      } catch (error) {
        setRemovingId(null);
        setRemoveError({
          providerId: provider.id,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }
    setUnsavedProviderId((current) => (current === provider.id ? null : current));
    removeProvider(provider.id);
    setProviderDetail((current) =>
      current?.kind === 'provider' && current.id === provider.id ? null : current
    );
    setRemovingId(null);
    setRemoveError(null);
  };

  const confirmRemove = () => {
    const provider = pendingRemove;
    if (!provider) return;
    void performRemove(provider);
  };

  const removeDescription = (provider: ModelProvider) => {
    const base =
      provider.oauthAccountKey && !provider.oauthAccountPool
        ? t(
            'Removing this also signs out {{name}}. Other accounts for the same vendor stay signed in.',
            { name: provider.name }
          )
        : t('This permanently deletes the "{{name}}" provider configuration.', {
            name: provider.name,
          });
    return withAffectedVirtualModels(
      base,
      virtualModelsAffectedByProvider(virtualModels, provider.id),
      (names) =>
        t(
          'Virtual models affected: {{names}}. They are kept as-is; re-pick their models afterward.',
          { names: names.join(locale === 'zh' ? '、' : ', ') }
        )
    );
  };

  const fetchAllModels = async () => {
    setFetching(true);
    setFetchOutcomes(null);
    try {
      const outcomes = await fetchAllProviderModels(providers);
      applyFetchedModels(outcomes, updateProvider);
      setFetchOutcomes(outcomes);
      const failed = Object.values(outcomes).filter((outcome) => outcome.status === 'failed');
      const ok = Object.keys(outcomes).length - failed.length;
      addToast({
        type: failed.length > 0 ? 'warning' : 'success',
        title: t('Fetched {{count}} providers', { count: ok }),
        ...(failed.length > 0
          ? { description: t('{{count}} failed', { count: failed.length }) }
          : {}),
      });
    } finally {
      setFetching(false);
    }
  };

  const refreshCatalog = async () => {
    setCatalogRefreshing(true);
    try {
      const result = await window.electronAPI.providers.refreshModelCatalog();
      invalidateModelMeta();
      addToast({
        type: result.ok ? 'success' : 'warning',
        title: result.ok
          ? t('Model info updated')
          : result.fromCache
            ? t('Model info refresh failed, using cache')
            : t('Model info refresh failed'),
      });
    } catch {
      addToast({ type: 'error', title: t('Model info refresh failed') });
    } finally {
      setCatalogRefreshing(false);
    }
  };

  const createVirtualModel = () => {
    if (!virtualSeed) return;
    leaveEditor(() => {
      const created = addVirtualModel({
        name: 'Auto',
        enabled: true,
        primary: virtualSeed,
        fallbacks: [],
      });
      setActiveTab('virtual');
      setVirtualDetailId(created.id);
    });
  };

  const createChatgptPool = () => {
    leaveEditor(() => {
      const pool = createChatgptPoolProvider(providers, crypto.randomUUID());
      if (pool && addProviders([pool]) > 0) {
        setFilter('all');
        setQuery('');
        setActiveTab('providers');
        openProviderDetail(pool.id, 'config');
      }
    });
  };

  const filterLabel = (item: ProviderListFilter): string => {
    switch (item) {
      case 'all':
        return t('All');
      case 'oauth':
        return t('Subscription');
      case 'api':
        return t('API');
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  const formatModelRef = (ref: { providerId: string; modelId: string }): string => {
    const provider =
      materializedById.get(ref.providerId) ??
      providers.find((entry) => entry.id === ref.providerId);
    if (!provider) return ref.modelId;
    const model = provider.models.find((entry) => entry.id === ref.modelId);
    return `${providerDisplayName(provider, t)} / ${model?.label || ref.modelId}`;
  };

  const poolSources = chatgptPoolSources(providers);
  const showPoolCta = poolSources.length > 0 && !providers.some((p) => p.oauthAccountPool);
  const totalProviderCount = providers.length + (agyAdded ? 1 : 0);

  const sharedDialogs = (
    <>
      <LocalImportDialog open={importOpen} onOpenChange={setImportOpen} />
      <ProviderSetupWizard open={setupOpen} onOpenChange={setSetupOpen} />
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={t('Remove provider?')}
        description={pendingRemove ? removeDescription(pendingRemove) : undefined}
        confirmLabel={t('Remove')}
        onConfirm={confirmRemove}
      />
      {leaveDialog}
    </>
  );

  if (inDetailView) {
    return (
      <div
        ref={detailRootRef}
        data-slot="settings-page"
        data-settings-row="providers.root"
        className="flex h-full min-h-0 w-full flex-col max-md:h-auto"
      >
        {detailProvider &&
          (() => {
            const vendorId = vendorOf(detailProvider);
            const vendorName =
              vendorId === CUSTOM_VENDOR_ID ? t('Custom') : vendorLabel(vendorId, oauthInfos);
            const oauthInfo = oauthInfos.find((info) => info.id === vendorId);
            const isSubscription = Boolean(detailProvider.oauthAccountKey);
            const account =
              detailProvider.oauthAccountKey && !detailProvider.oauthAccountPool
                ? oauthInfo?.accounts.find((a) => a.key === detailProvider.oauthAccountKey)
                : undefined;
            const primaryLabel = detailProvider.oauthAccountPool
              ? providerDisplayName(detailProvider, t)
              : isSubscription
                ? (account?.email ?? detailProvider.oauthAccountKey ?? detailProvider.name)
                : detailProvider.name;
            const providerModels =
              materializedById.get(detailProvider.id)?.models ?? detailProvider.models;
            const totalModelCount = providerModels.length;
            const enabledModelCount = providerModels.filter(
              (model) => model.enabled !== false
            ).length;
            const fetchOutcome = fetchOutcomes?.[detailProvider.id];
            const classifierOnly = isClassifierOnlyProvider(detailProvider);
            const configTabLabel = detailProvider.oauthAccountPool
              ? t('Pool members')
              : isSubscription
                ? t('Subscription & proxy')
                : t('Connection & auth');
            const subtitle = detailProvider.oauthAccountPool
              ? t('{{count}} accounts', {
                  count: detailProvider.oauthAccountPool.accountKeys.length,
                })
              : isSubscription
                ? vendorName
                : detailProvider.baseUrl;

            return (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="shrink-0 border-border/60 border-b px-6 pt-4 pb-0 max-sm:px-4">
                  <div className="mx-auto w-full max-w-[920px]">
                    <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
                      <SettingsButton
                        size="xs"
                        variant="ghost"
                        className="-ml-2 text-muted-foreground hover:text-foreground"
                        onClick={() => leaveEditor(() => backToList(() => setProviderDetail(null)))}
                      >
                        <ArrowLeft className="size-3.5" />
                        {t('Back to providers')}
                      </SettingsButton>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <ProviderRefreshButton
                          provider={detailProvider}
                          onStart={() => clearFetchOutcome(detailProvider.id)}
                        />
                        <SettingsButton
                          size="icon"
                          variant="ghost"
                          disabled={removingId === detailProvider.id}
                          aria-label={t('Remove')}
                          title={t('Remove')}
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => setPendingRemove(detailProvider)}
                        >
                          {removingId === detailProvider.id ? (
                            <Loader2 className="size-4 animate-spin" />
                          ) : (
                            <Trash2 className="size-4" />
                          )}
                        </SettingsButton>
                        <div className="mx-1 h-5 w-px bg-border/70" />
                        <Switch
                          aria-label={primaryLabel}
                          checked={detailProvider.enabled}
                          onCheckedChange={(enabled) =>
                            updateProvider(detailProvider.id, { enabled })
                          }
                        />
                      </div>
                    </div>

                    <div className="flex items-start gap-3.5 pb-4">
                      <ProviderLogoWell
                        vendorId={vendorId}
                        label={vendorName}
                        enabled={detailProvider.enabled}
                        large
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            className={cn(
                              'truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]',
                              !detailProvider.enabled && 'text-muted-foreground'
                            )}
                          >
                            {primaryLabel}
                          </h2>
                          {vendorName && vendorName !== primaryLabel && (
                            <Badge variant="secondary" className="font-normal text-[11px]">
                              {vendorName}
                            </Badge>
                          )}
                          {detailProvider.oauthAccountPool ? (
                            <Badge variant="outline" className="font-normal text-[11px]">
                              {t('Pool')}
                            </Badge>
                          ) : isSubscription ? (
                            account?.plan && (
                              <Badge variant="outline" className="text-[10px] uppercase">
                                {account.plan}
                              </Badge>
                            )
                          ) : (
                            <Badge variant="outline" className="font-normal text-[11px]">
                              {API_KIND_LABELS[detailProvider.api] ?? detailProvider.api}
                            </Badge>
                          )}
                          {detailProvider.importedFrom && (
                            <Badge variant="secondary" className="font-normal text-[11px]">
                              {detailProvider.importedFrom}
                            </Badge>
                          )}
                        </div>
                        {subtitle && (
                          <p
                            className={cn(
                              'mt-0.5 truncate text-[12px] text-muted-foreground',
                              !isSubscription && 'font-mono'
                            )}
                          >
                            {subtitle}
                          </p>
                        )}
                        {classifierOnly && (
                          <p className="mt-0.5 text-[12px] text-muted-foreground">
                            {t('Classification only, not for chat')}
                          </p>
                        )}
                      </div>
                    </div>

                    <div
                      role="tablist"
                      aria-label={primaryLabel}
                      className="flex items-center gap-6 overflow-x-auto"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={providerInspectorTab === 'models'}
                        onClick={() => setProviderInspectorTab('models')}
                        className={cn(
                          '-mb-px inline-flex shrink-0 items-center gap-1.5 rounded-t-md border-b-2 py-2.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                          providerInspectorTab === 'models'
                            ? 'border-foreground font-medium text-foreground'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                        )}
                      >
                        <span>{t('Models')}</span>
                        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums leading-none">
                          {enabledModelCount}/{totalModelCount}
                        </span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={providerInspectorTab === 'config'}
                        onClick={() => setProviderInspectorTab('config')}
                        className={cn(
                          '-mb-px shrink-0 rounded-t-md border-b-2 py-2.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                          providerInspectorTab === 'config'
                            ? 'border-foreground font-medium text-foreground'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                        )}
                      >
                        {configTabLabel}
                      </button>
                    </div>
                  </div>
                </div>

                {removeError?.providerId === detailProvider.id && (
                  <div
                    role="alert"
                    data-settings-row="providers.sign-out-failed-message"
                    className="shrink-0 border-destructive/20 border-b bg-destructive/8 px-6 py-2.5 max-sm:px-4"
                  >
                    <div className="mx-auto flex w-full max-w-[920px] flex-wrap items-center justify-between gap-2">
                      <span className="text-destructive-text text-xs">
                        {t('Sign-out failed: {{message}}', { message: removeError.message })}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <SettingsButton
                          size="xs"
                          onClick={() => void performRemove(detailProvider)}
                        >
                          {t('Retry')}
                        </SettingsButton>
                        <SettingsButton
                          size="xs"
                          variant="ghost"
                          className="text-destructive-text"
                          onClick={() => void performRemove(detailProvider, { skipLogout: true })}
                        >
                          {t('Delete anyway')}
                        </SettingsButton>
                      </div>
                    </div>
                  </div>
                )}

                <ProviderInlineEditor
                  key={detailProvider.id}
                  provider={detailProvider}
                  activeTab={providerInspectorTab}
                  onDirtyChange={reportDirty}
                  onOpenConfig={() => setProviderInspectorTab('config')}
                  onSaved={() => addToast({ type: 'success', title: t('Saved') })}
                  headerSlot={
                    <>
                      <ProviderFetchFailure
                        providerId={detailProvider.id}
                        fetchOutcome={fetchOutcome}
                      />
                      {detailProvider.oauthAccountKey && !detailProvider.oauthAccountPool && (
                        <SubscriptionUsage accountKey={detailProvider.oauthAccountKey} />
                      )}
                    </>
                  }
                />
              </div>
            );
          })()}

        {detailAgy && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 border-border/60 border-b px-6 pt-4 pb-4 max-sm:px-4">
              <div className="mx-auto w-full max-w-[920px]">
                <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
                  <SettingsButton
                    size="xs"
                    variant="ghost"
                    className="-ml-2 text-muted-foreground hover:text-foreground"
                    onClick={() => backToList(() => setProviderDetail(null))}
                  >
                    <ArrowLeft className="size-3.5" />
                    {t('Back to providers')}
                  </SettingsButton>
                  <SettingsButton
                    size="icon"
                    variant="ghost"
                    aria-label={t('Remove')}
                    title={t('Remove')}
                    className="text-muted-foreground hover:text-destructive"
                    onClick={() => setPendingRemove(agySettingsProvider([]))}
                  >
                    <Trash2 className="size-4" />
                  </SettingsButton>
                </div>

                <div className="flex items-start gap-3.5">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground/85 ring-1 ring-foreground/[0.06] ring-inset">
                    <Terminal className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                      {t('agy cli (experimental)')}
                    </h2>
                    <p className="mt-0.5 text-[12px] text-muted-foreground">
                      {t(
                        'Runs sessions through the local agy acp command. EnsoCode does not sign in for you.'
                      )}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 max-sm:px-4">
              <div className="mx-auto w-full max-w-[920px]">
                <SettingsSection flush>
                  <AgyCliSettings />
                </SettingsSection>
              </div>
            </div>
          </div>
        )}

        {detailVirtual && (
          <VirtualModelInspectorPanel
            key={detailVirtual.id}
            entry={detailVirtual}
            onBack={() => backToList(() => setVirtualDetailId(null))}
            onDeleted={() => setVirtualDetailId(null)}
          />
        )}

        {sharedDialogs}
      </div>
    );
  }

  return (
    <SettingsPage
      fullBleed
      rowId="providers.root"
      title={t('Model Providers')}
      badge={
        <>
          <NewSessionBadge
            note={t(
              'Newly enabled models can be picked right away. After changing a key or address, an open session uses it once you switch its model or start a new session.'
            )}
          />
          {providers.length > 0 && (
            <span className="font-normal text-muted-foreground text-xs tabular-nums">
              {t('{{providers}} providers · {{models}} models enabled', {
                providers: stats.enabledProviders,
                models: stats.enabledModels,
              })}
            </span>
          )}
        </>
      }
      description={t('Manage model API providers for this app')}
      actions={
        <>
          <SettingsButton
            variant="ghost"
            disabled={catalogRefreshing}
            onClick={() => void refreshCatalog()}
          >
            {catalogRefreshing ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            {t('Refresh model info')}
          </SettingsButton>
          <SettingsButton
            variant="ghost"
            disabled={fetching || providers.length === 0}
            onClick={() => void fetchAllModels()}
          >
            {fetching ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            {t('Fetch all models')}
          </SettingsButton>
          <div className="hidden h-4 w-px bg-border/60 sm:block" />
          <SettingsButton onClick={() => setImportOpen(true)}>
            <HardDriveDownload className="size-3.5" />
            {t('Import from local apps')}
          </SettingsButton>
          <SettingsButton variant="default" onClick={() => setSetupOpen(true)}>
            <Plus className="size-3.5" />
            {t('Add model or provider')}
          </SettingsButton>
        </>
      }
    >
      <div className="shrink-0 border-border/60 border-b px-6 max-sm:px-4">
        <div
          role="tablist"
          aria-label={t('Model Providers')}
          className="mx-auto flex w-full max-w-[920px] items-center gap-6 overflow-x-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'providers'}
            onClick={() => switchTopTab('providers')}
            className={cn(
              '-mb-px inline-flex shrink-0 items-center gap-1.5 rounded-t-md border-b-2 py-2.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
              activeTab === 'providers'
                ? 'border-foreground font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            <span>{t('Providers')}</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums leading-none">
              {totalProviderCount}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'features'}
            onClick={() => switchTopTab('features')}
            className={cn(
              '-mb-px inline-flex shrink-0 items-center gap-1.5 rounded-t-md border-b-2 py-2.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
              activeTab === 'features'
                ? 'border-foreground font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            <span>{t('Feature models')}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'virtual'}
            onClick={() => switchTopTab('virtual')}
            className={cn(
              '-mb-px inline-flex shrink-0 items-center gap-1.5 rounded-t-md border-b-2 py-2.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
              activeTab === 'virtual'
                ? 'border-foreground font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            <span>{t('Virtual models')}</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums leading-none">
              {virtualModels.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'subagents'}
            onClick={() => switchTopTab('subagents')}
            className={cn(
              '-mb-px inline-flex shrink-0 items-center gap-1.5 rounded-t-md border-b-2 py-2.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
              activeTab === 'subagents'
                ? 'border-foreground font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            <span>{t('Subagent model pool')}</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums leading-none">
              <span
                aria-hidden="true"
                className={cn(
                  'size-1.5 rounded-full',
                  subagentModelsEnabled ? 'bg-emerald-500' : 'bg-muted-foreground/40'
                )}
              />
              {subagentModelsEnabled ? activeSubagentCount : t('Off')}
            </span>
          </button>
        </div>
      </div>

      <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto px-6 py-6 max-sm:px-4">
        <div className="mx-auto w-full max-w-[920px]">
          {activeTab === 'providers' &&
            (providers.length === 0 && !agyAdded ? (
              <SettingsEmptyState
                icon={Server}
                title={t('No providers yet')}
                description={t(
                  'Import providers from local apps or use the unified setup to get started'
                )}
                actions={
                  <>
                    <SettingsButton variant="default" onClick={() => setSetupOpen(true)}>
                      <Plus className="size-3.5" />
                      {t('Add model or provider')}
                    </SettingsButton>
                    <SettingsButton onClick={() => setImportOpen(true)}>
                      <HardDriveDownload className="size-3.5" />
                      {t('Import from local apps')}
                    </SettingsButton>
                  </>
                }
              />
            ) : (
              <div className="space-y-5" data-settings-row="providers.providers">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-[220px] max-w-[340px] flex-1">
                    <SettingsSearch
                      value={query}
                      onValueChange={setQuery}
                      placeholder={t('Filter providers or models...')}
                    />
                  </div>
                  <nav aria-label={t('Providers')} className="flex flex-wrap items-center gap-1">
                    {FILTER_OPTIONS.map((item) => {
                      const isActive = filter === item;
                      return (
                        <button
                          key={item}
                          type="button"
                          aria-pressed={isActive}
                          onClick={() => setFilter(item)}
                          className={cn(
                            'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] leading-4 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring',
                            isActive
                              ? 'bg-foreground font-medium text-background'
                              : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                          )}
                        >
                          <span className="whitespace-nowrap">{filterLabel(item)}</span>
                          <span className="text-[10px] tabular-nums opacity-70">
                            {filterCounts[item]}
                          </span>
                        </button>
                      );
                    })}
                  </nav>
                </div>

                {showPoolCta && (
                  <div
                    data-settings-row="providers.create-chatgpt-account-pool"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/25 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-[13px] text-foreground">
                        {t('Create ChatGPT account pool')}
                      </p>
                      <p className="mt-0.5 text-[12px] text-muted-foreground">
                        {t(
                          'Pool entries do not show a single account quota. Fixed-account entries remain unchanged.'
                        )}
                      </p>
                    </div>
                    <SettingsButton size="sm" onClick={createChatgptPool}>
                      <Plus className="size-3.5" />
                      {t('Create')}
                    </SettingsButton>
                  </div>
                )}

                {filtered.groups.length === 0 && !filtered.showAgy ? (
                  <SettingsEmptyState
                    compact
                    icon={Server}
                    title={t('No results')}
                    actions={
                      (query.length > 0 || filter !== 'all') && (
                        <SettingsButton variant="ghost" onClick={clearFilter}>
                          {t('Clear filter')}
                        </SettingsButton>
                      )
                    }
                  />
                ) : (
                  <div className="space-y-5">
                    {filtered.groups.map((group) => {
                      const oauthInfo = oauthInfos.find((info) => info.id === group.vendorId);
                      const label = group.vendorId === CUSTOM_VENDOR_ID ? t('Custom') : group.label;
                      return (
                        <div key={group.vendorId}>
                          <div className="px-1 pb-2 text-[12px]">
                            <ProviderGroupLabel label={label} count={group.providers.length} />
                          </div>
                          <div className="divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/25">
                            {group.providers.map((provider) => {
                              const account =
                                provider.oauthAccountKey && !provider.oauthAccountPool
                                  ? oauthInfo?.accounts.find(
                                      (a) => a.key === provider.oauthAccountKey
                                    )
                                  : undefined;
                              const modelCount =
                                materializedById.get(provider.id)?.models.length ??
                                provider.models.length;
                              return (
                                <ProviderListRow
                                  key={provider.id}
                                  provider={provider}
                                  vendorId={group.vendorId}
                                  vendorName={label}
                                  account={account}
                                  modelCount={modelCount}
                                  fetchOutcome={fetchOutcomes?.[provider.id]}
                                  removeErrorMessage={
                                    removeError?.providerId === provider.id
                                      ? removeError.message
                                      : undefined
                                  }
                                  onOpen={() =>
                                    openFromList(
                                      { attr: 'data-provider-open', value: provider.id },
                                      () => openProviderDetail(provider.id)
                                    )
                                  }
                                  onToggleEnabled={(enabled) =>
                                    updateProvider(provider.id, { enabled })
                                  }
                                  onRefreshStart={() => clearFetchOutcome(provider.id)}
                                  onRetryRemove={() => void performRemove(provider)}
                                  onDeleteAnyway={() =>
                                    void performRemove(provider, { skipLogout: true })
                                  }
                                />
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}

                    {filtered.showAgy && (
                      <div>
                        <p className="px-1 pb-2 font-medium text-[12px] text-foreground/85">
                          {t('Local CLI')}
                        </p>
                        <div className="divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/25">
                          <button
                            type="button"
                            data-settings-row="providers.agy-cli"
                            onClick={() =>
                              openFromList(
                                { attr: 'data-settings-row', value: 'providers.agy-cli' },
                                () => setProviderDetail({ kind: 'agy' })
                              )
                            }
                            className="flex w-full cursor-pointer items-center justify-between gap-4 px-4 py-3.5 text-left transition-colors duration-150 hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-sm:px-3"
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-3.5">
                              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-foreground/85 ring-1 ring-foreground/[0.06] ring-inset">
                                <Terminal className="size-4" />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate font-medium text-[13.5px] leading-5">
                                  {t('agy cli (experimental)')}
                                </span>
                                <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">
                                  {agyAuthStatusLabel(agyStatus, t)}
                                </span>
                              </span>
                            </span>
                            <ChevronRight
                              aria-hidden="true"
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}

          {activeTab === 'features' && (
            <div className="space-y-6">
              <SettingsSection
                flush
                rowId="providers.models-used-by-features"
                title={t('Models used by features')}
              >
                <DefaultModelPicker />
                <ImageGenerationPicker />
                <TitleSummaryPicker />
                <ClassifierModelPicker />
                <ApprovalReviewerPicker />
              </SettingsSection>
              <GitCommitSettings revealRowId={revealRowId} />
            </div>
          )}

          {activeTab === 'virtual' && (
            <div className="space-y-4" data-settings-row="providers.virtual-models">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="min-w-0 flex-1 text-[12px] text-muted-foreground leading-relaxed">
                  {t(
                    'A virtual model appears as one model in the picker and routes each request to a real model: fallbacks on rate limits or outages, image-capable or larger-context members when needed, and the fast model for summaries.'
                  )}
                </p>
                <SettingsButton disabled={!virtualSeed} onClick={createVirtualModel}>
                  <Plus className="size-3.5" />
                  {t('New virtual model')}
                </SettingsButton>
              </div>

              {virtualModels.length === 0 ? (
                <SettingsEmptyState
                  icon={GitBranch}
                  title={t('No virtual models yet')}
                  description={
                    virtualSeed
                      ? t('Applies to newly started conversations.')
                      : t('Enable a model and configure valid provider credentials first.')
                  }
                  actions={
                    virtualSeed && (
                      <SettingsButton variant="default" onClick={createVirtualModel}>
                        <Plus className="size-3.5" />
                        {t('New virtual model')}
                      </SettingsButton>
                    )
                  }
                />
              ) : (
                <>
                  <div className="divide-y divide-border/50 overflow-hidden rounded-xl bg-muted/25">
                    {virtualModels.map((vm) => {
                      const summaryParts = [`${t('Primary model')}: ${formatModelRef(vm.primary)}`];
                      if (vm.fast) {
                        summaryParts.push(`${t('Fast model')}: ${formatModelRef(vm.fast)}`);
                      }
                      const label = vm.name || 'Auto';
                      return (
                        <div
                          key={vm.id}
                          data-virtual-row={vm.id}
                          className="relative flex items-center justify-between gap-3 px-4 py-3.5 transition-colors duration-150 hover:bg-accent/50 max-sm:px-3"
                        >
                          <button
                            type="button"
                            data-virtual-open={vm.id}
                            onClick={() =>
                              openFromList({ attr: 'data-virtual-open', value: vm.id }, () =>
                                setVirtualDetailId(vm.id)
                              )
                            }
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3.5 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                          >
                            <span
                              className={cn(
                                'flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                                vm.enabled ? 'text-foreground/85' : 'text-muted-foreground/70'
                              )}
                            >
                              <GitBranch className="size-4" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={cn(
                                    'truncate font-medium text-[13.5px] leading-5',
                                    !vm.enabled && 'text-muted-foreground line-through'
                                  )}
                                >
                                  {label}
                                </span>
                                {vm.fallbacks.length > 0 && (
                                  <Badge
                                    variant="secondary"
                                    className="shrink-0 px-1.5 py-0 font-normal text-[10px]"
                                  >
                                    {t('{{count}} fallbacks', { count: vm.fallbacks.length })}
                                  </Badge>
                                )}
                              </span>
                              <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">
                                {summaryParts.join(' · ')}
                              </span>
                            </span>
                          </button>

                          <div className="flex shrink-0 items-center gap-2">
                            <div className="relative z-10 flex items-center">
                              <Switch
                                aria-label={label}
                                checked={vm.enabled}
                                onCheckedChange={(enabled) =>
                                  updateVirtualModel(vm.id, { enabled })
                                }
                              />
                            </div>
                            <ChevronRight
                              aria-hidden="true"
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {!virtualSeed && (
                    <p className="px-1 text-[12px] text-muted-foreground">
                      {t('Enable a model and configure valid provider credentials first.')}
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          {activeTab === 'subagents' && <SubagentModelsInspectorPanel />}
        </div>
      </div>

      {sharedDialogs}
    </SettingsPage>
  );
}
