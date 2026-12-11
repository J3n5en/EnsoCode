import { parseAgySettings } from '@shared/agy/settings';
import {
  isClassifierOnlyProvider,
  mergeProviderDefinitions,
  type ProviderDefinition,
} from '@shared/providerCatalog';
import { GOOGLE_AI_ULTRA_PROVIDER_ID } from '@shared/providers/googleAiUltra';
import type { OauthAccount, OauthProviderInfo } from '@shared/types';
import { ArrowLeft, BadgeCheck, KeyRound, Puzzle, SquareTerminal } from 'lucide-react';
import * as React from 'react';
import { refreshOauthCredentialState } from '@/components/oauth/OauthCredentialBootstrap';
import { OauthLoginStep } from '@/components/oauth/OauthLoginStep';
import { useOauthLoginFlow } from '@/components/oauth/useOauthLoginFlow';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { AgyCliSettings } from './AgyCliSettings';
import { GoogleAiUltraNotice } from './GoogleAiUltraNotice';
import { SettingsButton, SettingsEmptyState, SettingsSearch } from './kit';
import { autoProviderName, OauthProviderAccounts } from './OauthProvidersDialog';
import { ProviderApiForm } from './ProviderApiForm';
import { resolveProviderLogo } from './providerLogos';
import { availableProviderSetupMethods, initialProviderApiValue } from './providerSetup';
import {
  countProviderSetupFilters,
  filterProviderSetupCatalog,
  type ProviderSetupFilter,
  type ProviderSetupMethod,
  type ProviderSetupTarget,
  resolveProviderSetupMethod,
  resolveProviderSetupTarget,
} from './providerSetupWorkspaceModel';

interface ProviderSetupWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const FILTER_ITEMS: readonly ProviderSetupFilter[] = ['all', 'oauth', 'api-key', 'cli'];

export function ProviderSetupWizard({ open, onOpenChange }: ProviderSetupWizardProps) {
  const { t } = useI18n();
  const addProviders = useSettingsStore((state) => state.addProviders);
  const agy = useSettingsStore((state) => state.agy);
  const setAgy = useSettingsStore((state) => state.setAgy);
  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState<ProviderSetupFilter>('all');
  const [selectedTarget, setSelectedTarget] = React.useState<ProviderSetupTarget | null>(null);
  const [methodChoice, setMethodChoice] = React.useState<{
    providerId: string;
    method: ProviderSetupMethod;
  } | null>(null);
  const [mobileDetail, setMobileDetail] = React.useState(false);
  const [oauthProviders, setOauthProviders] = React.useState<OauthProviderInfo[]>([]);
  const [oauthLoaded, setOauthLoaded] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const loadSeqRef = React.useRef(0);

  const refreshOauthProviders = React.useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const infos = await window.electronAPI.providers.listOauth();
      if (seq !== loadSeqRef.current) return infos;
      setOauthProviders(infos);
      setLoadError(null);
      return infos;
    } catch (error) {
      if (seq !== loadSeqRef.current) return [];
      setLoadError(error instanceof Error ? error.message : String(error));
      return [];
    } finally {
      if (seq === loadSeqRef.current) setOauthLoaded(true);
    }
  }, []);

  const handleOauthChanged = React.useCallback(async () => {
    await refreshOauthCredentialState();
    await refreshOauthProviders();
  }, [refreshOauthProviders]);

  React.useEffect(() => {
    if (!open) {
      loadSeqRef.current += 1;
      return;
    }
    setQuery('');
    setFilter('all');
    setSelectedTarget(null);
    setMethodChoice(null);
    setMobileDetail(false);
    setOauthLoaded(false);
    setLoadError(null);
    void refreshOauthProviders();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [open, refreshOauthProviders]);

  const upsertOauthAccount = React.useCallback((info: OauthProviderInfo, account: OauthAccount) => {
    const store = useSettingsStore.getState();
    const existing = store.providers.find(
      (provider) => provider.oauthAccountKey === account.key && !provider.oauthAccountPool
    );
    if (existing) {
      // 模型清单由统一模型目录实时派生，不再把登录时刻的清单冻结进 settings；
      // 已有条目保留稀疏覆盖表（禁用/别名/能力覆盖）原样。
      return;
    }
    store.addProviders([
      {
        id: crypto.randomUUID(),
        name: autoProviderName(info.name, account),
        api: 'openai-completions',
        apiKey: '',
        baseUrl: '',
        enabled: true,
        // 稀疏覆盖表起步为空：目录里的模型缺省全部启用
        models: [],
        oauthAccountKey: account.key,
      },
    ]);
  }, []);

  const flow = useOauthLoginFlow({
    onDone: (providerId, account) => {
      void (async () => {
        const infos = await refreshOauthProviders();
        const info = infos.find((provider) => provider.id === providerId);
        if (info) upsertOauthAccount(info, account);
        await refreshOauthCredentialState();
      })();
    },
  });

  const flowActive = flow.state.phase === 'running';

  const definitions = React.useMemo(
    () => mergeProviderDefinitions(oauthProviders),
    [oauthProviders]
  );
  const oauthById = React.useMemo(
    () => new Map(oauthProviders.map((provider) => [provider.id, provider])),
    [oauthProviders]
  );
  const filterCounts = React.useMemo(() => countProviderSetupFilters(definitions), [definitions]);
  const filtered = React.useMemo(
    () => filterProviderSetupCatalog(definitions, query, filter, t),
    [definitions, query, filter, t]
  );

  const awaitingCatalog = !oauthLoaded && selectedTarget === null;
  const resolvedTarget = React.useMemo(
    () => (awaitingCatalog ? null : resolveProviderSetupTarget(selectedTarget, filtered)),
    [awaitingCatalog, selectedTarget, filtered]
  );
  const pinnedTarget = flowActive && selectedTarget ? selectedTarget : resolvedTarget;

  const selected =
    pinnedTarget?.kind === 'definition'
      ? (definitions.find((definition) => definition.id === pinnedTarget.id) ?? null)
      : null;
  const selectedMethods = selected ? availableProviderSetupMethods(selected) : [];
  const filterPreferredMethod: ProviderSetupMethod | null =
    filter === 'oauth' || filter === 'api-key' ? filter : null;
  const effectivePreferredMethod: ProviderSetupMethod | null =
    selected && methodChoice?.providerId === selected.id
      ? methodChoice.method
      : filterPreferredMethod;
  const activeMethod = selected
    ? resolveProviderSetupMethod(selected, effectivePreferredMethod)
    : null;
  const selectedOauth = selected?.oauthProviderId
    ? oauthById.get(selected.oauthProviderId)
    : undefined;
  const showOauthLoginStep =
    selectedOauth !== undefined &&
    (flow.state.phase === 'running' || flow.state.phase === 'error') &&
    flow.state.providerId === selectedOauth.id;
  const agySettings = parseAgySettings(agy);

  const close = () => {
    if (flowActive) return;
    flow.reset();
    onOpenChange(false);
  };

  const handleQueryChange = (nextQuery: string) => {
    if (flowActive) return;
    if (flow.state.phase === 'error') flow.reset();
    setQuery(nextQuery);
  };

  const handleFilterChange = (nextFilter: ProviderSetupFilter) => {
    if (flowActive) return;
    if (flow.state.phase === 'error') flow.reset();
    setFilter(nextFilter);
    setMethodChoice(null);
  };

  const selectDefinition = (id: string) => {
    if (flowActive) return;
    flow.reset();
    const definition = definitions.find((item) => item.id === id);
    const resolvedMethod = definition
      ? resolveProviderSetupMethod(definition, filterPreferredMethod)
      : null;
    setSelectedTarget({ kind: 'definition', id });
    setMethodChoice(resolvedMethod ? { providerId: id, method: resolvedMethod } : null);
    setMobileDetail(true);
  };

  const selectAgy = () => {
    if (flowActive) return;
    flow.reset();
    setSelectedTarget({ kind: 'agy' });
    setMethodChoice(null);
    setMobileDetail(true);
  };

  const handleMethodChange = (method: ProviderSetupMethod) => {
    if (flowActive || !selected) return;
    if (flow.state.phase === 'error') flow.reset();
    setMethodChoice({ providerId: selected.id, method });
  };

  const filterLabel = (item: ProviderSetupFilter): string => {
    switch (item) {
      case 'all':
        return t('All');
      case 'oauth':
        return t('Subscription');
      case 'api-key':
        return t('API Key');
      case 'cli':
        return t('Local CLI');
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  const rowSubtitle = (definition: ProviderDefinition): string => {
    if (isClassifierOnlyProvider({ catalogId: definition.id })) {
      return t('Classification only, not for chat');
    }
    return availableProviderSetupMethods(definition)
      .map((method) => (method === 'oauth' ? t('Subscription') : t('API Key')))
      .join(' · ');
  };

  const detailSubtitle = (
    definition: ProviderDefinition,
    methods: readonly ProviderSetupMethod[],
    method: ProviderSetupMethod | null
  ): string => {
    if (isClassifierOnlyProvider({ catalogId: definition.id })) {
      return t('Classification only, not for chat');
    }
    if (definition.id === 'cursor') {
      return t('Use a Cursor API key via @cursor/sdk local mode with EnsoCode tools.');
    }
    if (methods.length > 1) {
      return t('Connect via browser subscription or API Key');
    }
    if (method === 'oauth') {
      return t('Sign in in your browser and use your subscription account.');
    }
    return t('Configure an endpoint and key, then fetch or test its models.');
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="h-[min(680px,84vh)] max-w-[940px] gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 gap-1 border-border/60 border-b px-6 py-4 pr-12">
          <DialogTitle>{t('Add model or provider')}</DialogTitle>
          <DialogDescription>
            {t('Select a provider on the left to connect via subscription or API Key.')}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel
          flush
          className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[268px_minmax(0,1fr)]"
        >
          <div
            className={cn(
              'flex min-h-0 flex-col bg-muted/20 md:border-border/60 md:border-r',
              mobileDetail && 'max-md:hidden'
            )}
          >
            <div className="shrink-0 space-y-2 border-border/50 border-b px-3 py-2.5">
              <div inert={flowActive || undefined} className={cn(flowActive && 'opacity-50')}>
                <SettingsSearch
                  value={query}
                  onValueChange={handleQueryChange}
                  placeholder={t('Search providers...')}
                />
              </div>
              <nav aria-label={t('Providers')} className="flex flex-wrap items-center gap-1">
                {FILTER_ITEMS.map((item) => {
                  const isActive = filter === item;
                  const count = filterCounts[item];
                  return (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={isActive}
                      disabled={flowActive}
                      onClick={() => handleFilterChange(item)}
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-5 transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50',
                        isActive
                          ? 'bg-accent font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                      )}
                    >
                      <span className="whitespace-nowrap">{filterLabel(item)}</span>
                      <span className="text-[10px] tabular-nums opacity-65">{count}</span>
                    </button>
                  );
                })}
              </nav>
            </div>

            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
              {loadError && (
                <div className="mb-2 flex items-start justify-between gap-2 rounded-lg bg-destructive/8 px-2.5 py-2 text-destructive-text">
                  <div className="min-w-0">
                    <p className="font-medium text-[11px] leading-4">
                      {t('Could not load subscription providers')}
                    </p>
                    <p className="mt-0.5 break-words text-[11px] text-destructive-text/80 leading-4">
                      {loadError}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 shrink-0 px-2 text-[11px]"
                    onClick={() => {
                      if (selected && activeMethod) {
                        setMethodChoice({ providerId: selected.id, method: activeMethod });
                      }
                      void refreshOauthProviders();
                    }}
                  >
                    {t('Retry')}
                  </Button>
                </div>
              )}

              {filtered.definitions.length === 0 && !filtered.showAgy ? (
                <div className="flex flex-col items-center gap-2 px-2.5 py-8 text-center">
                  <p className="text-[12px] text-muted-foreground">{t('No results')}</p>
                  {(query.length > 0 || filter !== 'all') && (
                    <SettingsButton
                      size="xs"
                      variant="ghost"
                      disabled={flowActive}
                      onClick={() => {
                        handleQueryChange('');
                        handleFilterChange('all');
                      }}
                    >
                      {t('Clear filter')}
                    </SettingsButton>
                  )}
                </div>
              ) : (
                <>
                  {filtered.definitions.map((definition) => {
                    const isSelected =
                      pinnedTarget?.kind === 'definition' && pinnedTarget.id === definition.id;
                    const oauthInfo = definition.oauthProviderId
                      ? oauthById.get(definition.oauthProviderId)
                      : undefined;
                    const connectedCount = oauthInfo?.accounts.length ?? 0;

                    return (
                      <button
                        key={definition.id}
                        type="button"
                        disabled={flowActive}
                        data-provider-id={definition.id}
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => selectDefinition(definition.id)}
                        className={cn(
                          'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50',
                          isSelected ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
                        )}
                      >
                        <span
                          className={cn(
                            'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                            isSelected ? 'text-foreground' : 'text-foreground/85'
                          )}
                        >
                          <ProviderCatalogMark
                            id={definition.oauthProviderId ?? definition.id}
                            label={definition.label}
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-[13px] leading-4">
                              {t(definition.label)}
                            </span>
                            {connectedCount > 0 && (
                              <span
                                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0.5 font-medium text-[10px] text-emerald-700 leading-none tabular-nums dark:text-emerald-400"
                                title={t('{{count}} accounts', { count: connectedCount })}
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 rounded-full bg-emerald-500"
                                />
                                {connectedCount}
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
                            {rowSubtitle(definition)}
                          </span>
                        </span>
                      </button>
                    );
                  })}

                  {filtered.showAgy && (
                    <div
                      className={cn(
                        filtered.definitions.length > 0 && 'mt-2 border-border/50 border-t pt-2'
                      )}
                    >
                      <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                        {t('Local CLI')}
                      </p>
                      <button
                        type="button"
                        disabled={flowActive}
                        data-provider-id="agy"
                        aria-current={pinnedTarget?.kind === 'agy' ? 'true' : undefined}
                        onClick={selectAgy}
                        className={cn(
                          'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50',
                          pinnedTarget?.kind === 'agy'
                            ? 'bg-accent/80 text-foreground'
                            : 'hover:bg-accent/40'
                        )}
                      >
                        <span
                          className={cn(
                            'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                            pinnedTarget?.kind === 'agy'
                              ? 'text-foreground'
                              : 'text-muted-foreground'
                          )}
                        >
                          <SquareTerminal className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-[13px] leading-4">
                              {t('agy cli (experimental)')}
                            </span>
                            {agySettings.added && (
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                              />
                            )}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
                            {t('Uses the agy already signed in on this machine')}
                          </span>
                        </span>
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <div
            className={cn(
              'flex min-h-0 flex-col overflow-hidden bg-background',
              !mobileDetail && 'max-md:hidden'
            )}
          >
            <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
              <SettingsButton
                size="xs"
                variant="ghost"
                disabled={flowActive}
                onClick={() => {
                  if (flowActive) return;
                  flow.reset();
                  setMobileDetail(false);
                }}
              >
                <ArrowLeft className="size-3.5" />
                {t('Back to list')}
              </SettingsButton>
            </div>

            {pinnedTarget === null && (
              <div className="flex flex-1 items-center justify-center p-8">
                {awaitingCatalog ? (
                  <SettingsEmptyState
                    icon={Puzzle}
                    title={t('Add model or provider')}
                    description={t(
                      'Select a provider on the left to connect via subscription or API Key.'
                    )}
                  />
                ) : (
                  <SettingsEmptyState
                    icon={Puzzle}
                    title={t('No results')}
                    actions={
                      (query.length > 0 || filter !== 'all') && (
                        <SettingsButton
                          variant="ghost"
                          disabled={flowActive}
                          onClick={() => {
                            handleQueryChange('');
                            handleFilterChange('all');
                          }}
                        >
                          {t('Clear filter')}
                        </SettingsButton>
                      )
                    }
                  />
                )}
              </div>
            )}

            {pinnedTarget?.kind === 'definition' && selected && (
              <>
                <div
                  className={cn(
                    'shrink-0 border-border/50 border-b px-6 pt-4',
                    selectedMethods.length > 1 ? 'pb-0' : 'pb-4'
                  )}
                >
                  <div className="flex items-start gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
                      <ProviderCatalogMark
                        id={selected.oauthProviderId ?? selected.id}
                        label={selected.label}
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate font-semibold text-[15px] leading-5 tracking-[-0.01em]">
                        {t(selected.label)}
                      </h3>
                      <p className="mt-0.5 text-[12px] text-muted-foreground leading-4">
                        {detailSubtitle(selected, selectedMethods, activeMethod)}
                      </p>
                    </div>
                  </div>

                  {selectedMethods.length > 1 && (
                    <div
                      role="tablist"
                      aria-label={t(selected.label)}
                      className="mt-3 flex items-center gap-5"
                    >
                      {selectedMethods.map((method) => {
                        const isActive = activeMethod === method;
                        const Icon = method === 'oauth' ? BadgeCheck : KeyRound;
                        const label =
                          method === 'oauth'
                            ? t('Subscription')
                            : selected.id === 'cursor'
                              ? t('API Key (Cursor SDK Local)')
                              : t('API Key');
                        return (
                          <button
                            key={method}
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            disabled={flowActive}
                            onClick={() => handleMethodChange(method)}
                            className={cn(
                              '-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 py-2 text-[13px] transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50',
                              isActive
                                ? 'border-foreground font-medium text-foreground'
                                : 'border-transparent text-muted-foreground hover:text-foreground'
                            )}
                          >
                            <Icon className="size-3.5 shrink-0" />
                            <span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {activeMethod === 'oauth' && selectedOauth && (
                  <>
                    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
                      {selectedOauth.id === GOOGLE_AI_ULTRA_PROVIDER_ID && <GoogleAiUltraNotice />}
                      {showOauthLoginStep ? (
                        <OauthLoginStep
                          flow={flow}
                          providerLabel={t(selected.label)}
                          onBack={() => flow.reset()}
                        />
                      ) : (
                        <OauthProviderAccounts
                          key={selectedOauth.id}
                          provider={selectedOauth}
                          loginBusy={flowActive}
                          onStartLogin={() => {
                            setSelectedTarget({ kind: 'definition', id: selected.id });
                            setMethodChoice({ providerId: selected.id, method: 'oauth' });
                            flow.start(selectedOauth.id);
                          }}
                          onChanged={handleOauthChanged}
                          onImported={async (account) => {
                            const infos = await refreshOauthProviders();
                            const info = infos.find((provider) => provider.id === selectedOauth.id);
                            if (info) upsertOauthAccount(info, account);
                            await refreshOauthCredentialState();
                          }}
                        />
                      )}
                    </div>
                    {!showOauthLoginStep && (
                      <div className="flex shrink-0 justify-end border-border/60 border-t px-6 py-3">
                        <Button type="button" variant="ghost" size="sm" onClick={close}>
                          {t('Done')}
                        </Button>
                      </div>
                    )}
                  </>
                )}

                {activeMethod === 'api-key' && (
                  <ProviderApiForm
                    key={selected.id}
                    layout="inline"
                    activeSection="all"
                    catalogId={selected.id}
                    initialValue={initialProviderApiValue(selected)}
                    oauth={false}
                    onCancel={close}
                    onSave={(value, seenModelIds) => {
                      addProviders([
                        {
                          ...value,
                          knownModelIds: [...seenModelIds],
                          id: crypto.randomUUID(),
                          enabled: true,
                          catalogId: selected.id,
                        },
                      ]);
                      close();
                    }}
                  />
                )}
              </>
            )}

            {pinnedTarget?.kind === 'agy' && (
              <>
                <div className="shrink-0 border-border/50 border-b px-6 py-4">
                  <div className="flex items-start gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
                      <SquareTerminal className="size-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate font-semibold text-[15px] leading-5 tracking-[-0.01em]">
                        {t('agy cli (experimental)')}
                      </h3>
                      <p className="mt-0.5 text-[12px] text-muted-foreground leading-4">
                        {t('Uses the agy already signed in on this machine')}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                  {agySettings.added ? (
                    <div className="rounded-xl bg-muted/25">
                      <AgyCliSettings />
                    </div>
                  ) : (
                    <div className="rounded-xl bg-muted/25 px-4 py-4">
                      <p className="text-[13px] text-foreground/90 leading-relaxed">
                        {t(
                          'Runs sessions through the local agy acp command. EnsoCode does not sign in for you.'
                        )}
                      </p>
                      <div className="mt-4">
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => setAgy({ ...agySettings, added: true })}
                        >
                          {t('Enable Agy CLI')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 justify-end border-border/60 border-t px-6 py-3">
                  <Button type="button" variant="ghost" size="sm" onClick={close}>
                    {t('Done')}
                  </Button>
                </div>
              </>
            )}
          </div>
        </DialogPanel>
      </DialogContent>
    </Dialog>
  );
}

function ProviderCatalogMark({ id, label }: { id: string; label: string }) {
  const logo = resolveProviderLogo(id, label);
  if (!logo) return <Puzzle className="h-4 w-4 text-muted-foreground" />;
  if (logo.kind === 'letter') {
    return <span className="text-xs font-semibold text-muted-foreground">{logo.letter}</span>;
  }
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current" aria-hidden>
      <path d={logo.path} />
    </svg>
  );
}
