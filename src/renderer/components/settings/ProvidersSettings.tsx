import { AGY_PROVIDER_ID } from '@shared/agy/constants';
import { agySettingsProvider, parseAgySettings } from '@shared/agy/settings';
import { EMPTY_AGY_SETTINGS } from '@shared/agy/types';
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
  Bot,
  GitBranch,
  HardDriveDownload,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Terminal,
  Trash2,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { refreshOauthCredentialState } from '@/components/oauth/OauthCredentialBootstrap';
import { Badge } from '@/components/ui/badge';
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
  SettingsSwitch,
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
  countProviderWorkspaceFilters,
  enabledModelStats,
  filterProviderWorkspace,
  isSameProviderTarget,
  type ProviderInspectorTab,
  type ProviderMasterTarget,
  type ProviderWorkspaceFilter,
  resolveProviderTargetForRowId,
  resolveSelectedProviderTarget,
} from './providersWorkspaceModel';
import { SubagentModelsInspectorPanel } from './SubagentModelsSettings';
import { useConfirmLeave, useSettingsLeaveGuard } from './settingsLeaveGuard';
import { TitleSummaryPicker } from './TitleSummaryPicker';
import { useOauthProviderInfos } from './useOauthProviderInfos';
import { useVirtualModelSeed, VirtualModelInspectorPanel } from './VirtualModelsSettings';

const FILTER_OPTIONS: readonly ProviderWorkspaceFilter[] = ['all', 'oauth', 'api', 'virtual'];
const EMPTY_PROVIDERS: readonly ModelProvider[] = [];
const EMPTY_VIRTUAL_MODELS: readonly VirtualModelEntry[] = [];
const EMPTY_SUBAGENT_MODELS: readonly SubagentModelEntry[] = [];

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
        large ? 'size-10 rounded-xl' : 'size-8 rounded-lg',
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
        <span className={cn('font-semibold', large ? 'text-sm' : 'text-[11px]')}>
          {logo.letter}
        </span>
      ) : (
        <KeyRound className={large ? 'size-4' : 'size-3.5'} />
      )}
    </span>
  );
}

function SubscriptionUsage({ accountKey }: { accountKey: string }) {
  const info = useCachedAccountUsage(accountKey);
  if (!info || info.error) return null;
  return (
    <div className="rounded-xl bg-muted/25 px-4 py-3">
      <AccountUsageBlock info={info} />
    </div>
  );
}

function ProviderRefreshButton({
  provider,
  onStart,
}: {
  provider: ModelProvider;
  onStart: () => void;
}) {
  const { t } = useI18n();
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const { refreshing, error } = useProviderFetchState([provider.id]);
  const title = error ? `${t('Refresh failed')}: ${error}` : t('Refresh provider models');
  return (
    <SettingsButton
      size="sm"
      variant="outline"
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
      {t('Refresh models')}
    </SettingsButton>
  );
}

function ProviderFetchFailure({
  providerId,
  fetchOutcome,
}: {
  providerId: string;
  fetchOutcome: ProviderFetchOutcome | undefined;
}) {
  const { t } = useI18n();
  const { error } = useProviderFetchState([providerId]);
  const message = error ?? (fetchOutcome?.status === 'failed' ? fetchOutcome.message : null);
  if (!message) return null;
  return (
    <p
      role="status"
      className="rounded-xl bg-destructive/8 px-4 py-2.5 text-destructive-text text-xs"
    >
      {t('Fetch failed')}: {message}
    </p>
  );
}

function MobileBackBar({ onBack }: { onBack: () => void }) {
  const { t } = useI18n();
  return (
    <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
      <SettingsButton size="xs" variant="ghost" onClick={onBack}>
        <ArrowLeft className="size-3.5" />
        {t('Back to list')}
      </SettingsButton>
    </div>
  );
}

function ProviderMasterRow({
  provider,
  vendorId,
  vendorName,
  account,
  modelCount,
  fetchOutcome,
  active,
  onSelect,
}: {
  provider: ModelProvider;
  vendorId: string;
  vendorName: string;
  account?: OauthAccount;
  modelCount: number;
  fetchOutcome?: ProviderFetchOutcome;
  active: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const { error } = useProviderFetchState([provider.id]);
  const hasError = Boolean(error) || fetchOutcome?.status === 'failed';
  const isSubscription = Boolean(provider.oauthAccountKey);
  const classifierOnly = isClassifierOnlyProvider(provider);
  const primaryLabel = provider.oauthAccountPool
    ? providerDisplayName(provider, t)
    : isSubscription
      ? (account?.email ?? provider.oauthAccountKey ?? provider.name)
      : provider.name;

  const badgeText = provider.oauthAccountPool
    ? t('Pool')
    : isSubscription
      ? (account?.plan ?? t('Subscription'))
      : 'API';
  const badgeUppercase = Boolean(isSubscription && !provider.oauthAccountPool && account?.plan);

  const subtitle = classifierOnly
    ? t('Classification only, not for chat')
    : [
        provider.oauthAccountPool
          ? t('{{count}} accounts', { count: provider.oauthAccountPool.accountKeys.length })
          : undefined,
        modelCount > 0 ? t('{{count}} models', { count: modelCount }) : undefined,
        !isSubscription && modelCount === 0 ? provider.baseUrl : undefined,
      ]
        .filter(Boolean)
        .join(' · ');

  const statusDotClass = hasError
    ? 'bg-destructive'
    : provider.enabled
      ? 'bg-emerald-500'
      : 'bg-muted-foreground/35';

  return (
    <button
      type="button"
      data-settings-row={`providers.${provider.id}`}
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
        active ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
      )}
    >
      <ProviderLogoWell vendorId={vendorId} label={vendorName} enabled={provider.enabled} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              'truncate font-medium text-[13px] leading-4',
              !provider.enabled && 'text-muted-foreground line-through'
            )}
          >
            {primaryLabel}
          </span>
          <Badge
            variant={isSubscription ? 'secondary' : 'outline'}
            className={cn(
              'shrink-0 px-1.5 py-0 font-normal text-[10px]',
              badgeUppercase && 'uppercase'
            )}
          >
            {badgeText}
          </Badge>
        </span>
        {subtitle && (
          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
            {subtitle}
          </span>
        )}
      </span>
      <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', statusDotClass)} />
    </button>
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
  const [filter, setFilter] = React.useState<ProviderWorkspaceFilter>('all');
  const [initialReveal] = React.useState(() =>
    resolveProviderTargetForRowId(revealRowId, providers, virtualModels, agyAdded)
  );
  const [target, setTarget] = React.useState<ProviderMasterTarget | null>(
    () => initialReveal?.target ?? null
  );
  const [activeTab, setActiveTab] = React.useState<ProviderInspectorTab>(
    () => initialReveal?.tab ?? 'models'
  );
  const [mobileDetail, setMobileDetail] = React.useState(() => initialReveal !== null);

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

  const revealedRowId = React.useRef<string | null>(initialReveal ? (revealRowId ?? null) : null);
  React.useEffect(() => {
    if (!revealRowId) {
      revealedRowId.current = null;
      return;
    }
    if (revealRowId === revealedRowId.current) return;
    const next = resolveProviderTargetForRowId(revealRowId, providers, virtualModels, agyAdded);
    if (!next) return;
    revealedRowId.current = revealRowId;
    const applyReveal = () => {
      setFilter('all');
      setQuery('');
      setTarget(next.target);
      if (next.tab) setActiveTab(next.tab);
      setMobileDetail(true);
    };
    if (next.target.kind === 'provider' && next.target.id === unsavedProviderId) {
      applyReveal();
    } else {
      leaveEditor(applyReveal);
    }
  }, [revealRowId, providers, virtualModels, agyAdded, unsavedProviderId, leaveEditor]);

  const filterCounts = React.useMemo(
    () => countProviderWorkspaceFilters(providers, virtualModels, agyAdded),
    [providers, virtualModels, agyAdded]
  );

  const filtered = React.useMemo(
    () =>
      filterProviderWorkspace({
        providers,
        virtualModels,
        agyAdded,
        oauthInfos,
        query,
        filter,
      }),
    [providers, virtualModels, agyAdded, oauthInfos, query, filter]
  );

  const pinnedTarget = React.useMemo<ProviderMasterTarget | null>(
    () =>
      unsavedProviderId && providers.some((provider) => provider.id === unsavedProviderId)
        ? { kind: 'provider', id: unsavedProviderId }
        : null,
    [unsavedProviderId, providers]
  );
  const preferEmptyState = providers.length === 0 && !query.trim() && filter === 'all';
  const resolvedTarget = React.useMemo(
    () => pinnedTarget ?? resolveSelectedProviderTarget(target, filtered, preferEmptyState),
    [pinnedTarget, target, filtered, preferEmptyState]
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

  const selectTarget = (next: ProviderMasterTarget) => {
    if (isSameProviderTarget(resolvedTarget, next)) {
      setMobileDetail(true);
      return;
    }
    leaveEditor(() => {
      setTarget(next);
      setMobileDetail(true);
    });
  };

  const clearFilter = () => {
    setFilter('all');
    setQuery('');
  };

  const hasAnyListItem =
    filtered.showFeatures ||
    filtered.showSubagents ||
    filtered.virtualModels.length > 0 ||
    filtered.groups.length > 0 ||
    filtered.showAgy;

  const showVirtualGroup =
    filtered.virtualModels.length > 0 ||
    ((filter === 'all' || filter === 'virtual') && !query.trim() && virtualSeed !== null);

  const mobileShowDetail =
    mobileDetail || (providers.length === 0 && resolvedTarget === null && !agyAdded);

  const performRemove = async (provider: ModelProvider, options?: { skipLogout?: boolean }) => {
    if (provider.id === AGY_PROVIDER_ID) {
      setAgy(EMPTY_AGY_SETTINGS);
      useAgyAuthStore.setState({ status: { status: 'unknown' }, cachedModels: [] });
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
      if (filter === 'oauth' || filter === 'api') setFilter('all');
      setQuery('');
      setTarget({ kind: 'virtual', id: created.id });
      setMobileDetail(true);
    });
  };

  const createChatgptPool = () => {
    leaveEditor(() => {
      const pool = createChatgptPoolProvider(providers, crypto.randomUUID());
      if (pool && addProviders([pool]) > 0) {
        setFilter('all');
        setQuery('');
        setTarget({ kind: 'provider', id: pool.id });
        setActiveTab('config');
        setMobileDetail(true);
      }
    });
  };

  const filterLabel = (item: ProviderWorkspaceFilter): string => {
    switch (item) {
      case 'all':
        return t('All');
      case 'oauth':
        return t('Subscription');
      case 'api':
        return t('API');
      case 'virtual':
        return t('Virtual');
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  const poolSources = chatgptPoolSources(providers);
  const showPoolCta = poolSources.length > 0 && !providers.some((p) => p.oauthAccountPool);

  const renderInspector = () => {
    if (resolvedTarget === null) {
      const isWorkspaceEmpty = providers.length === 0 && virtualModels.length === 0 && !agyAdded;
      return (
        <div className="flex flex-1 items-center justify-center p-8">
          {isWorkspaceEmpty && !query.trim() && filter === 'all' ? (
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
            <SettingsEmptyState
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
          )}
        </div>
      );
    }

    switch (resolvedTarget.kind) {
      case 'features':
        return (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <MobileBackBar onBack={() => setMobileDetail(false)} />
            <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
              <div className="flex min-w-0 items-start gap-3.5">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground/85 ring-1 ring-foreground/[0.06] ring-inset">
                  <SlidersHorizontal className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                    {t('Feature models')}
                  </h2>
                  <p className="mt-0.5 text-[12px] text-muted-foreground">
                    {t('Models used by features')}
                  </p>
                </div>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
              <div className="max-w-3xl space-y-6">
                <SettingsSection
                  flush
                  rowId="providers.models-used-by-features"
                  title={t('Models used by features')}
                >
                  <DefaultModelPicker />
                  <ImageGenerationPicker />
                  <TitleSummaryPicker />
                  <ApprovalReviewerPicker />
                </SettingsSection>
                <GitCommitSettings revealRowId={revealRowId} />
              </div>
            </div>
          </div>
        );

      case 'subagents':
        return <SubagentModelsInspectorPanel onMobileBack={() => setMobileDetail(false)} />;

      case 'virtual': {
        const entry = virtualModels.find((item) => item.id === resolvedTarget.id);
        if (!entry) return null;
        return (
          <VirtualModelInspectorPanel
            key={entry.id}
            entry={entry}
            onMobileBack={() => setMobileDetail(false)}
          />
        );
      }

      case 'agy':
        return (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <MobileBackBar onBack={() => setMobileDetail(false)} />
            <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 flex-1 items-start gap-3.5">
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
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
              <div className="max-w-3xl">
                <SettingsSection flush>
                  <AgyCliSettings />
                </SettingsSection>
              </div>
            </div>
          </div>
        );

      case 'provider': {
        const provider = providers.find((item) => item.id === resolvedTarget.id);
        if (!provider) return null;
        const vendorId = vendorOf(provider);
        const vendorName =
          vendorId === CUSTOM_VENDOR_ID ? t('Custom') : vendorLabel(vendorId, oauthInfos);
        const oauthInfo = oauthInfos.find((info) => info.id === vendorId);
        const isSubscription = Boolean(provider.oauthAccountKey);
        const account =
          provider.oauthAccountKey && !provider.oauthAccountPool
            ? oauthInfo?.accounts.find((a) => a.key === provider.oauthAccountKey)
            : undefined;
        const primaryLabel = provider.oauthAccountPool
          ? providerDisplayName(provider, t)
          : isSubscription
            ? (account?.email ?? provider.oauthAccountKey ?? provider.name)
            : provider.name;
        const providerModels = materializedById.get(provider.id)?.models ?? provider.models;
        const totalModelCount = providerModels.length;
        const enabledModelCount = providerModels.filter((model) => model.enabled !== false).length;
        const fetchOutcome = fetchOutcomes?.[provider.id];
        const classifierOnly = isClassifierOnlyProvider(provider);
        const configTabLabel = provider.oauthAccountPool
          ? t('Pool members')
          : isSubscription
            ? t('Subscription & proxy')
            : t('Connection & auth');
        const subtitle = provider.oauthAccountPool
          ? t('{{count}} accounts', { count: provider.oauthAccountPool.accountKeys.length })
          : isSubscription
            ? vendorName
            : provider.baseUrl;

        return (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <MobileBackBar onBack={() => setMobileDetail(false)} />

            <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 flex-1 items-start gap-3.5">
                  <ProviderLogoWell
                    vendorId={vendorId}
                    label={vendorName}
                    enabled={provider.enabled}
                    large
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2
                        className={cn(
                          'truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]',
                          !provider.enabled && 'text-muted-foreground'
                        )}
                      >
                        {primaryLabel}
                      </h2>
                      {vendorName && vendorName !== primaryLabel && (
                        <Badge variant="secondary" className="font-normal text-[11px]">
                          {vendorName}
                        </Badge>
                      )}
                      {provider.oauthAccountPool ? (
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
                          {API_KIND_LABELS[provider.api] ?? provider.api}
                        </Badge>
                      )}
                      {provider.importedFrom && (
                        <Badge variant="secondary" className="font-normal text-[11px]">
                          {provider.importedFrom}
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

                <div className="flex shrink-0 items-center gap-1.5">
                  <ProviderRefreshButton
                    provider={provider}
                    onStart={() =>
                      setFetchOutcomes((current) => {
                        if (!current || !(provider.id in current)) return current;
                        const next = { ...current };
                        delete next[provider.id];
                        return next;
                      })
                    }
                  />
                  <SettingsButton
                    size="icon"
                    variant="ghost"
                    disabled={removingId === provider.id}
                    aria-label={t('Remove')}
                    title={t('Remove')}
                    className="text-muted-foreground hover:text-destructive"
                    onClick={() => setPendingRemove(provider)}
                  >
                    {removingId === provider.id ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Trash2 className="size-4" />
                    )}
                  </SettingsButton>
                  <div className="mx-1 h-5 w-px bg-border/70" />
                  <SettingsSwitch
                    checked={provider.enabled}
                    onCheckedChange={(enabled) => updateProvider(provider.id, { enabled })}
                  />
                </div>
              </div>
            </div>

            {removeError?.providerId === provider.id && (
              <div
                role="alert"
                data-settings-row="providers.sign-out-failed-message"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-destructive/20 border-b bg-destructive/8 px-7 py-2.5 max-sm:px-4"
              >
                <span className="text-destructive-text text-xs">
                  {t('Sign-out failed: {{message}}', { message: removeError.message })}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <SettingsButton size="xs" onClick={() => void performRemove(provider)}>
                    {t('Retry')}
                  </SettingsButton>
                  <SettingsButton
                    size="xs"
                    variant="ghost"
                    className="text-destructive-text"
                    onClick={() => void performRemove(provider, { skipLogout: true })}
                  >
                    {t('Delete anyway')}
                  </SettingsButton>
                </div>
              </div>
            )}

            <div
              role="tablist"
              aria-label={primaryLabel}
              className="flex shrink-0 items-center gap-5 overflow-x-auto border-border/60 border-b px-7 max-sm:px-4"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'models'}
                onClick={() => setActiveTab('models')}
                className={cn(
                  '-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 py-2.5 text-[13px] transition-colors duration-150',
                  activeTab === 'models'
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
                aria-selected={activeTab === 'config'}
                onClick={() => setActiveTab('config')}
                className={cn(
                  '-mb-px shrink-0 border-b-2 py-2.5 text-[13px] transition-colors duration-150',
                  activeTab === 'config'
                    ? 'border-foreground font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                )}
              >
                {configTabLabel}
              </button>
            </div>

            <ProviderInlineEditor
              key={provider.id}
              provider={provider}
              activeTab={activeTab}
              onDirtyChange={reportDirty}
              onOpenConfig={() => setActiveTab('config')}
              onSaved={() => addToast({ type: 'success', title: t('Saved') })}
              headerSlot={
                <>
                  <ProviderFetchFailure providerId={provider.id} fetchOutcome={fetchOutcome} />
                  {provider.oauthAccountKey && !provider.oauthAccountPool && (
                    <SubscriptionUsage accountKey={provider.oauthAccountKey} />
                  )}
                </>
              }
            />
          </div>
        );
      }

      default: {
        const _exhaustive: never = resolvedTarget;
        return _exhaustive;
      }
    }
  };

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
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[300px_minmax(0,1fr)] md:overflow-hidden xl:grid-cols-[316px_minmax(0,1fr)]">
        <div
          className={cn(
            'flex min-h-0 flex-col bg-muted/20 md:border-border/60 md:border-r',
            mobileShowDetail && 'max-md:hidden'
          )}
        >
          <div className="shrink-0 space-y-2.5 border-border/50 border-b px-3 py-2.5">
            <SettingsSearch
              value={query}
              onValueChange={setQuery}
              placeholder={t('Filter providers or models...')}
            />
            <nav aria-label={t('Model Providers')} className="flex flex-wrap items-center gap-1">
              {FILTER_OPTIONS.map((item) => {
                const isActive = filter === item;
                return (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => setFilter(item)}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-5 transition-colors duration-150',
                      isActive
                        ? 'bg-accent font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                    )}
                  >
                    <span className="whitespace-nowrap">{filterLabel(item)}</span>
                    <span className="text-[10px] tabular-nums opacity-65">
                      {filterCounts[item]}
                    </span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 py-2.5">
            {!hasAnyListItem && !showVirtualGroup ? (
              <div className="flex flex-col items-center gap-2 px-2.5 py-8 text-center">
                <p className="text-[12px] text-muted-foreground">{t('No results')}</p>
                {(query.length > 0 || filter !== 'all') && (
                  <SettingsButton size="xs" variant="ghost" onClick={clearFilter}>
                    {t('Clear filter')}
                  </SettingsButton>
                )}
              </div>
            ) : (
              <>
                {(filtered.showFeatures || filtered.showSubagents) && (
                  <div>
                    <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                      {t('Defaults & routing')}
                    </p>
                    <div className="space-y-0.5">
                      {filtered.showFeatures && (
                        <button
                          type="button"
                          aria-current={
                            isSameProviderTarget(resolvedTarget, { kind: 'features' })
                              ? 'true'
                              : undefined
                          }
                          onClick={() => selectTarget({ kind: 'features' })}
                          className={cn(
                            'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
                            isSameProviderTarget(resolvedTarget, { kind: 'features' })
                              ? 'bg-accent/80 text-foreground'
                              : 'hover:bg-accent/40'
                          )}
                        >
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-foreground/85 ring-1 ring-foreground/[0.06] ring-inset">
                            <SlidersHorizontal className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium text-[13px] leading-4">
                              {t('Feature models')}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
                              {t('Models used by features')}
                            </span>
                          </span>
                        </button>
                      )}
                      {filtered.showSubagents && (
                        <button
                          type="button"
                          aria-current={
                            isSameProviderTarget(resolvedTarget, { kind: 'subagents' })
                              ? 'true'
                              : undefined
                          }
                          onClick={() => selectTarget({ kind: 'subagents' })}
                          className={cn(
                            'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
                            isSameProviderTarget(resolvedTarget, { kind: 'subagents' })
                              ? 'bg-accent/80 text-foreground'
                              : 'hover:bg-accent/40'
                          )}
                        >
                          <span
                            className={cn(
                              'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                              subagentModelsEnabled
                                ? 'text-foreground/85'
                                : 'text-muted-foreground/70'
                            )}
                          >
                            <Bot className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium text-[13px] leading-4">
                              {t('Subagent model pool')}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
                              {subagentModelsEnabled
                                ? t('{{count}} models', { count: activeSubagentCount })
                                : t('Disabled')}
                            </span>
                          </span>
                          <span
                            aria-hidden="true"
                            className={cn(
                              'size-1.5 shrink-0 rounded-full',
                              subagentModelsEnabled ? 'bg-emerald-500' : 'bg-muted-foreground/35'
                            )}
                          />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {showVirtualGroup && (
                  <div>
                    <div
                      // 还没有虚拟模型时没有面板可开，搜索「虚拟模型」就定位到这里的「新建」
                      data-settings-row={
                        virtualModels.length === 0 ? 'providers.virtual-models' : undefined
                      }
                      className="flex items-center justify-between px-2.5 pb-1"
                    >
                      <p className="font-medium text-[11px] text-muted-foreground">
                        {t('Virtual models')}
                      </p>
                      {virtualSeed && (
                        <SettingsButton
                          size="xs"
                          variant="ghost"
                          className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                          onClick={createVirtualModel}
                        >
                          <Plus className="size-3" />
                          {t('New')}
                        </SettingsButton>
                      )}
                    </div>
                    {filtered.virtualModels.length > 0 && (
                      <div className="space-y-0.5">
                        {filtered.virtualModels.map((vm) => {
                          const active = isSameProviderTarget(resolvedTarget, {
                            kind: 'virtual',
                            id: vm.id,
                          });
                          const summary =
                            vm.fallbacks.length > 0
                              ? `${vm.primary.modelId} · +${vm.fallbacks.length}`
                              : vm.primary.modelId;
                          return (
                            <button
                              key={vm.id}
                              type="button"
                              aria-current={active ? 'true' : undefined}
                              onClick={() => selectTarget({ kind: 'virtual', id: vm.id })}
                              className={cn(
                                'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
                                active ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
                              )}
                            >
                              <span
                                className={cn(
                                  'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                                  vm.enabled ? 'text-foreground/85' : 'text-muted-foreground/70'
                                )}
                              >
                                <GitBranch className="size-4" />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span
                                  className={cn(
                                    'block truncate font-medium text-[13px] leading-4',
                                    !vm.enabled && 'text-muted-foreground line-through'
                                  )}
                                >
                                  {vm.name || 'Auto'}
                                </span>
                                <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground leading-4">
                                  {summary}
                                </span>
                              </span>
                              <span
                                aria-hidden="true"
                                className={cn(
                                  'size-1.5 shrink-0 rounded-full',
                                  vm.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/35'
                                )}
                              />
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {(filtered.groups.length > 0 || filtered.showAgy) && (
                  <div data-settings-row="providers.providers">
                    <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                      {t('Providers')}
                    </p>
                    <div className="space-y-2.5">
                      {filtered.groups.map((group) => {
                        const oauthInfo = oauthInfos.find((info) => info.id === group.vendorId);
                        const label =
                          group.vendorId === CUSTOM_VENDOR_ID ? t('Custom') : group.label;
                        return (
                          <div key={group.vendorId}>
                            <div className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                              <ProviderGroupLabel label={label} count={group.providers.length} />
                            </div>
                            <div className="space-y-0.5">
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
                                  <ProviderMasterRow
                                    key={provider.id}
                                    provider={provider}
                                    vendorId={group.vendorId}
                                    vendorName={label}
                                    account={account}
                                    modelCount={modelCount}
                                    fetchOutcome={fetchOutcomes?.[provider.id]}
                                    active={isSameProviderTarget(resolvedTarget, {
                                      kind: 'provider',
                                      id: provider.id,
                                    })}
                                    onSelect={() =>
                                      selectTarget({ kind: 'provider', id: provider.id })
                                    }
                                  />
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                      {filtered.showAgy && (
                        <button
                          type="button"
                          aria-current={
                            isSameProviderTarget(resolvedTarget, { kind: 'agy' })
                              ? 'true'
                              : undefined
                          }
                          onClick={() => selectTarget({ kind: 'agy' })}
                          className={cn(
                            'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
                            isSameProviderTarget(resolvedTarget, { kind: 'agy' })
                              ? 'bg-accent/80 text-foreground'
                              : 'hover:bg-accent/40'
                          )}
                        >
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-foreground/85 ring-1 ring-foreground/[0.06] ring-inset">
                            <Terminal className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium text-[13px] leading-4">
                              {t('agy cli (experimental)')}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
                              {agyStatus.status === 'signed-in'
                                ? t('Signed in')
                                : t('Not signed in')}
                            </span>
                          </span>
                          <span
                            aria-hidden="true"
                            className={cn(
                              'size-1.5 shrink-0 rounded-full',
                              agyStatus.status === 'signed-in'
                                ? 'bg-emerald-500'
                                : 'bg-muted-foreground/35'
                            )}
                          />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {(showPoolCta || providers.length > 0) && (
            <div className="shrink-0 border-border/50 border-t px-3 py-2.5">
              {showPoolCta ? (
                <div
                  data-settings-row="providers.create-chatgpt-account-pool"
                  className="flex items-center justify-between gap-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-[12px] text-foreground">
                      {t('Create ChatGPT account pool')}
                    </p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {t(
                        'Pool entries do not show a single account quota. Fixed-account entries remain unchanged.'
                      )}
                    </p>
                  </div>
                  <SettingsButton size="xs" onClick={createChatgptPool}>
                    <Plus className="size-3" />
                    {t('Create')}
                  </SettingsButton>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                  <span className="truncate">
                    {t('{{providers}} providers · {{models}} models enabled', {
                      providers: stats.enabledProviders,
                      models: stats.enabledModels,
                    })}
                  </span>
                </div>
              )}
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
    </SettingsPage>
  );
}
