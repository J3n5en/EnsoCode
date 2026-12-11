import { parseAgySettings } from '@shared/agy/settings';
import {
  isClassifierOnlyProvider,
  mergeProviderDefinitions,
  type ProviderDefinition,
} from '@shared/providerCatalog';
import { GOOGLE_AI_ULTRA_PROVIDER_ID } from '@shared/providers/googleAiUltra';
import type { OauthAccount, OauthProviderInfo } from '@shared/types';
import {
  ArrowLeft,
  BadgeCheck,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  KeyRound,
  Puzzle,
  SquareTerminal,
} from 'lucide-react';
import * as React from 'react';
import { refreshOauthCredentialState } from '@/components/oauth/OauthCredentialBootstrap';
import { OauthLoginStep } from '@/components/oauth/OauthLoginStep';
import { useOauthLoginFlow } from '@/components/oauth/useOauthLoginFlow';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { AgyCliSettings } from './AgyCliSettings';
import { GoogleAiUltraNotice } from './GoogleAiUltraNotice';
import { SettingsButton, SettingsSearch } from './kit';
import { autoProviderName, OauthProviderAccounts } from './OauthProvidersDialog';
import { ProviderApiForm } from './ProviderApiForm';
import { resolveProviderLogo } from './providerLogos';
import { availableProviderSetupMethods, initialProviderApiValue } from './providerSetup';
import {
  orderProviderSetupDefinitions,
  PRIMARY_PROVIDER_SETUP_IDS,
  type ProviderSetupMethod,
  type ProviderSetupStep,
  type ProviderSetupTarget,
  partitionProviderSetupCatalog,
  resolveProviderSetupMethod,
  resolveProviderSetupTarget,
} from './providerSetupWorkspaceModel';
import { useConfirmLeave } from './settingsLeaveGuard';

interface ProviderSetupWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ProviderSetupWizard({ open, onOpenChange }: ProviderSetupWizardProps) {
  const { t } = useI18n();
  const addProviders = useSettingsStore((state) => state.addProviders);
  const agy = useSettingsStore((state) => state.agy);
  const setAgy = useSettingsStore((state) => state.setAgy);
  const [step, setStep] = React.useState<ProviderSetupStep>('picker');
  const [query, setQuery] = React.useState('');
  const [showMore, setShowMore] = React.useState(false);
  const [selectedTarget, setSelectedTarget] = React.useState<ProviderSetupTarget | null>(null);
  const [methodChoice, setMethodChoice] = React.useState<{
    providerId: string;
    method: ProviderSetupMethod;
  } | null>(null);
  const [oauthProviders, setOauthProviders] = React.useState<OauthProviderInfo[]>([]);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [apiFormDirty, setApiFormDirty] = React.useState(false);
  const { confirmLeave, leaveDialog } = useConfirmLeave();
  const loadSeqRef = React.useRef(0);
  const popupRef = React.useRef<HTMLDivElement>(null);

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
    setStep('picker');
    setQuery('');
    setShowMore(false);
    setSelectedTarget(null);
    setMethodChoice(null);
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
    if (existing) return;
    store.addProviders([
      {
        id: crypto.randomUUID(),
        name: autoProviderName(info.name, account),
        api: 'openai-completions',
        apiKey: '',
        baseUrl: '',
        enabled: true,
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
  const orderedDefinitions = React.useMemo(
    () => orderProviderSetupDefinitions(definitions),
    [definitions]
  );
  const oauthById = React.useMemo(
    () => new Map(oauthProviders.map((provider) => [provider.id, provider])),
    [oauthProviders]
  );
  const catalog = React.useMemo(
    () => partitionProviderSetupCatalog(definitions, query, t),
    [definitions, query, t]
  );

  const primaryDefinitionIds = React.useMemo(() => new Set<string>(PRIMARY_PROVIDER_SETUP_IDS), []);

  const pickerTarget = React.useMemo(
    () =>
      catalog.matches
        ? resolveProviderSetupTarget(selectedTarget, catalog.matches.definitions, {
            allowAgy: catalog.matches.showAgy,
          })
        : resolveProviderSetupTarget(
            selectedTarget,
            showMore ? orderedDefinitions : catalog.primary,
            { allowAgy: showMore && catalog.showAgyInMore }
          ),
    [catalog, orderedDefinitions, selectedTarget, showMore]
  );

  const configureTarget = React.useMemo(
    () =>
      flowActive && selectedTarget
        ? selectedTarget
        : resolveProviderSetupTarget(selectedTarget, orderedDefinitions),
    [flowActive, orderedDefinitions, selectedTarget]
  );

  const activeTarget = step === 'configure' ? configureTarget : pickerTarget;
  const selected =
    activeTarget?.kind === 'definition'
      ? (orderedDefinitions.find((definition) => definition.id === activeTarget.id) ?? null)
      : null;
  const selectedMethods = selected ? availableProviderSetupMethods(selected) : [];
  const effectivePreferredMethod: ProviderSetupMethod | null =
    selected && methodChoice?.providerId === selected.id ? methodChoice.method : null;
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
  const moreCount = catalog.matches ? 0 : catalog.more.length + (catalog.showAgyInMore ? 1 : 0);

  const close = () => {
    if (flowActive) return;
    flow.reset();
    onOpenChange(false);
  };

  const enterConfigure = (target: ProviderSetupTarget) => {
    if (flowActive) return;
    flow.reset();
    setSelectedTarget(target);
    // 搜索时直接下一步选中的次要供应商，回到列表清空搜索后要仍然可见且选中
    if (target.kind === 'agy' || !primaryDefinitionIds.has(target.id)) setShowMore(true);
    if (target.kind === 'definition') {
      const definition = orderedDefinitions.find((item) => item.id === target.id);
      const resolvedMethod = definition ? resolveProviderSetupMethod(definition, null) : null;
      setMethodChoice(resolvedMethod ? { providerId: target.id, method: resolvedMethod } : null);
    } else {
      setMethodChoice(null);
    }
    setStep('configure');
    queueMicrotask(() => popupRef.current?.focus({ preventScroll: true }));
  };

  const goBack = () => {
    if (flowActive) return;
    confirmLeave(
      apiFormDirty ? t('Your edits to this provider have not been saved. Discard them?') : null,
      () => {
        flow.reset();
        setStep('picker');
        queueMicrotask(() => popupRef.current?.focus({ preventScroll: true }));
      }
    );
  };

  const selectPickerTarget = (target: ProviderSetupTarget) => {
    if (flowActive) return;
    if (flow.state.phase === 'error') flow.reset();
    if (catalog.matches && (target.kind === 'agy' || !primaryDefinitionIds.has(target.id))) {
      setShowMore(true);
    }
    setSelectedTarget(target);
  };

  const handleQueryChange = (nextQuery: string) => {
    if (flowActive) return;
    if (flow.state.phase === 'error') flow.reset();
    setQuery(nextQuery);
  };

  const handleMethodChange = (method: ProviderSetupMethod) => {
    if (flowActive || !selected) return;
    if (flow.state.phase === 'error') flow.reset();
    setMethodChoice({ providerId: selected.id, method });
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

  const renderDefinitionTile = (definition: ProviderDefinition) => {
    const isSelected = pickerTarget?.kind === 'definition' && pickerTarget.id === definition.id;
    const oauthInfo = definition.oauthProviderId
      ? oauthById.get(definition.oauthProviderId)
      : undefined;
    const connectedCount = oauthInfo?.accounts.length ?? 0;
    const isClassifier = isClassifierOnlyProvider({ catalogId: definition.id });
    const classifierNote = isClassifier ? t('Classification only, not for chat') : undefined;
    const target: ProviderSetupTarget = { kind: 'definition', id: definition.id };

    return (
      <button
        key={definition.id}
        type="button"
        disabled={flowActive}
        data-provider-id={definition.id}
        aria-pressed={isSelected}
        title={classifierNote}
        onClick={() => selectPickerTarget(target)}
        onDoubleClick={() => enterConfigure(target)}
        className={cn(
          'flex h-11 w-full cursor-pointer items-center justify-between gap-2.5 rounded-xl px-3.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
          isSelected
            ? 'bg-foreground/[0.045] ring-[1.5px] ring-foreground ring-inset'
            : 'bg-background ring-1 ring-border/80 ring-inset hover:bg-foreground/[0.025]'
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <ProviderCatalogMark
            id={definition.oauthProviderId ?? definition.id}
            label={definition.label}
          />
          <span className="truncate font-medium text-[13px] text-foreground">
            {t(definition.label)}
          </span>
          {classifierNote && <span className="sr-only">{classifierNote}</span>}
          {connectedCount > 0 && (
            <span
              data-connected-indicator=""
              title={t('{{count}} accounts', { count: connectedCount })}
              className="size-1.5 shrink-0 rounded-full bg-emerald-500"
            />
          )}
        </span>
        {isSelected && (
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground text-background"
          >
            <Check className="size-2.5" />
          </span>
        )}
      </button>
    );
  };

  const renderAgyTile = () => {
    const isSelected = pickerTarget?.kind === 'agy';
    const target: ProviderSetupTarget = { kind: 'agy' };

    return (
      <button
        key="agy"
        type="button"
        disabled={flowActive}
        data-provider-id="agy"
        aria-pressed={isSelected}
        onClick={() => selectPickerTarget(target)}
        onDoubleClick={() => enterConfigure(target)}
        className={cn(
          'flex h-11 w-full cursor-pointer items-center justify-between gap-2.5 rounded-xl px-3.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
          isSelected
            ? 'bg-foreground/[0.045] ring-[1.5px] ring-foreground ring-inset'
            : 'bg-background ring-1 ring-border/80 ring-inset hover:bg-foreground/[0.025]'
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <SquareTerminal className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-[13px] text-foreground">
            {t('agy cli (experimental)')}
          </span>
          {agySettings.added && (
            <span
              data-connected-indicator=""
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-emerald-500"
            />
          )}
        </span>
        {isSelected && (
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground text-background"
          >
            <Check className="size-2.5" />
          </span>
        )}
      </button>
    );
  };

  const renderPickerNotice = () => {
    if (!pickerTarget) return null;
    if (pickerTarget.kind === 'agy') {
      return (
        <div className="flex items-start gap-2 rounded-xl bg-muted/30 px-3.5 py-2.5 text-[12px] text-muted-foreground leading-4">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>{t('Uses the agy already signed in on this machine')}</span>
        </div>
      );
    }
    if (!selected) return null;
    if (selected.oauthProviderId === GOOGLE_AI_ULTRA_PROVIDER_ID) {
      return (
        <div className="rounded-xl bg-muted/30 px-3.5 py-2.5">
          <GoogleAiUltraNotice />
        </div>
      );
    }
    if (isClassifierOnlyProvider({ catalogId: selected.id })) {
      return (
        <div className="flex items-start gap-2 rounded-xl bg-muted/30 px-3.5 py-2.5 text-[12px] text-muted-foreground leading-4">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>{t('Classification only, not for chat')}</span>
        </div>
      );
    }
    if (selected.id === 'cursor') {
      return (
        <div className="flex items-start gap-2 rounded-xl bg-muted/30 px-3.5 py-2.5 text-[12px] text-muted-foreground leading-4">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>{t('Use a Cursor API key via @cursor/sdk local mode with EnsoCode tools.')}</span>
        </div>
      );
    }
    return null;
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent
        ref={popupRef}
        initialFocus={popupRef}
        className="max-h-[min(660px,86vh)] max-w-[580px] gap-0 overflow-hidden p-0 outline-none"
      >
        <div className="shrink-0 border-border/60 border-b px-6 pt-5 pb-4">
          {step === 'picker' ? (
            <div className="pr-8">
              <DialogTitle className="font-semibold text-[15px] leading-5 tracking-[-0.01em]">
                {t('Add model or provider')}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-[12px] text-muted-foreground leading-4">
                {t('Choose a provider to connect via subscription or API Key.')}
              </DialogDescription>
            </div>
          ) : activeTarget?.kind === 'definition' && selected ? (
            <div className="flex items-center gap-3 pr-8">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
                <ProviderCatalogMark
                  id={selected.oauthProviderId ?? selected.id}
                  label={selected.label}
                />
              </span>
              <div className="min-w-0 flex-1">
                <DialogTitle className="truncate font-semibold text-[15px] leading-5 tracking-[-0.01em]">
                  {t(selected.label)}
                </DialogTitle>
                <DialogDescription className="mt-0.5 truncate text-[12px] text-muted-foreground leading-4">
                  {detailSubtitle(selected, selectedMethods, activeMethod)}
                </DialogDescription>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3 pr-8">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
                <SquareTerminal className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <DialogTitle className="truncate font-semibold text-[15px] leading-5 tracking-[-0.01em]">
                  {t('agy cli (experimental)')}
                </DialogTitle>
                <DialogDescription className="mt-0.5 truncate text-[12px] text-muted-foreground leading-4">
                  {t('Uses the agy already signed in on this machine')}
                </DialogDescription>
              </div>
            </div>
          )}

          <div
            role="group"
            aria-label={t('Add model or provider')}
            className="mt-3.5 flex items-center gap-1 rounded-xl bg-muted/40 p-1"
          >
            <button
              type="button"
              data-step="picker"
              aria-current={step === 'picker' ? 'step' : undefined}
              disabled={step === 'configure' && flowActive}
              onClick={() => {
                if (step === 'configure') goBack();
              }}
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
                step === 'picker'
                  ? 'bg-background font-medium text-foreground shadow-xs ring-1 ring-border/70 ring-inset'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center rounded-full text-[11px]',
                  step === 'picker'
                    ? 'bg-foreground font-medium text-background'
                    : 'bg-emerald-500/15 font-semibold text-emerald-700 dark:text-emerald-400'
                )}
              >
                {step === 'configure' ? <Check className="size-3" /> : '1'}
              </span>
              <span className="truncate">{t('Choose provider')}</span>
            </button>

            <button
              type="button"
              data-step="configure"
              aria-current={step === 'configure' ? 'step' : undefined}
              disabled={step === 'picker' && (pickerTarget === null || flowActive)}
              onClick={() => {
                if (step === 'picker' && pickerTarget) enterConfigure(pickerTarget);
              }}
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
                step === 'configure'
                  ? 'bg-background font-medium text-foreground shadow-xs ring-1 ring-border/70 ring-inset'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center rounded-full text-[11px]',
                  step === 'configure'
                    ? 'bg-foreground font-medium text-background'
                    : 'text-muted-foreground ring-1 ring-border ring-inset'
                )}
              >
                2
              </span>
              <span className="truncate">{t('Connect & configure')}</span>
            </button>
          </div>
        </div>

        {step === 'picker' && (
          <>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 py-4">
              {loadError && (
                <div className="flex items-start justify-between gap-2 rounded-xl bg-destructive/8 px-3.5 py-2.5 text-destructive-text">
                  <div className="min-w-0">
                    <p className="font-medium text-xs leading-4">
                      {t('Could not load subscription providers')}
                    </p>
                    <p className="mt-0.5 break-words text-[11px] text-destructive-text/80 leading-4">
                      {loadError}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="shrink-0"
                    onClick={() => void refreshOauthProviders()}
                  >
                    {t('Retry')}
                  </Button>
                </div>
              )}

              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-[12px] text-foreground/85">{t('Provider')}</span>
                <div
                  inert={flowActive || undefined}
                  className={cn('w-[210px] max-w-full', flowActive && 'opacity-50')}
                >
                  <SettingsSearch
                    value={query}
                    onValueChange={handleQueryChange}
                    placeholder={t('Search providers...')}
                  />
                </div>
              </div>

              {catalog.matches ? (
                catalog.matches.definitions.length === 0 && !catalog.matches.showAgy ? (
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <p className="text-[12px] text-muted-foreground">{t('No results')}</p>
                    <SettingsButton
                      size="xs"
                      variant="ghost"
                      disabled={flowActive}
                      onClick={() => handleQueryChange('')}
                    >
                      {t('Clear search')}
                    </SettingsButton>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {catalog.matches.definitions.map((definition) =>
                      renderDefinitionTile(definition)
                    )}
                    {catalog.matches.showAgy && renderAgyTile()}
                  </div>
                )
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {catalog.primary.map((definition) => renderDefinitionTile(definition))}
                  </div>
                  {(catalog.more.length > 0 || catalog.showAgyInMore) && (
                    <div
                      hidden={!showMore}
                      data-more-providers=""
                      className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                    >
                      {catalog.more.map((definition) => renderDefinitionTile(definition))}
                      {catalog.showAgyInMore && renderAgyTile()}
                    </div>
                  )}
                </div>
              )}

              {renderPickerNotice()}

              {!catalog.matches && moreCount > 0 && (
                <button
                  type="button"
                  data-toggle-more=""
                  aria-expanded={showMore}
                  disabled={flowActive}
                  onClick={() => setShowMore((current) => !current)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <span>
                    {showMore ? t('Show less') : t('Show more ({{count}})', { count: moreCount })}
                  </span>
                  {showMore ? (
                    <ChevronUp className="size-3.5" />
                  ) : (
                    <ChevronDown className="size-3.5" />
                  )}
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-border/60 border-t px-6 py-3">
              <Button type="button" variant="ghost" size="sm" disabled={flowActive} onClick={close}>
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={pickerTarget === null || flowActive}
                onClick={() => {
                  if (pickerTarget) enterConfigure(pickerTarget);
                }}
              >
                {t('Next')}
              </Button>
            </div>
          </>
        )}

        {step === 'configure' && activeTarget?.kind === 'definition' && selected && (
          <>
            {selectedMethods.length > 1 && (
              <div className="shrink-0 border-border/50 border-b px-6 py-2.5">
                <div
                  role="tablist"
                  aria-label={t(selected.label)}
                  className="inline-flex items-center gap-0.5 rounded-lg bg-muted/40 p-0.5"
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
                          'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-3 text-[12px] transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
                          isActive
                            ? 'bg-background font-medium text-foreground shadow-xs ring-1 ring-border/70 ring-inset'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        <Icon className="size-3.5 shrink-0" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {activeMethod === 'oauth' && selectedOauth && (
              <>
                <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-6 py-4">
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
                  <div className="flex shrink-0 items-center justify-between gap-2 border-border/60 border-t px-6 py-3">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={flowActive}
                      onClick={goBack}
                    >
                      <ArrowLeft className="size-3.5" />
                      {t('Back')}
                    </Button>
                    <Button type="button" size="sm" onClick={close}>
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
                cancelLabel={t('Back')}
                catalogId={selected.id}
                initialValue={initialProviderApiValue(selected)}
                oauth={false}
                onDirtyChange={setApiFormDirty}
                onCancel={goBack}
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

        {step === 'configure' && activeTarget?.kind === 'agy' && (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {agySettings.added ? (
                <div className="rounded-xl bg-muted/25">
                  <AgyCliSettings />
                </div>
              ) : (
                <div className="flex flex-col items-center rounded-xl bg-muted/25 px-5 py-7 text-center">
                  <p className="font-medium text-[13.5px] text-foreground">
                    {t('agy cli (experimental)')}
                  </p>
                  <p className="mt-1 max-w-[340px] text-muted-foreground text-xs leading-relaxed">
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
            <div className="flex shrink-0 items-center justify-between gap-2 border-border/60 border-t px-6 py-3">
              <Button type="button" variant="ghost" size="sm" onClick={goBack}>
                <ArrowLeft className="size-3.5" />
                {t('Back')}
              </Button>
              <Button type="button" size="sm" onClick={close}>
                {t('Done')}
              </Button>
            </div>
          </>
        )}
        {leaveDialog}
      </DialogContent>
    </Dialog>
  );
}

function ProviderCatalogMark({ id, label }: { id: string; label: string }) {
  const logo = resolveProviderLogo(id, label);
  if (!logo) return <Puzzle className="size-4 shrink-0 text-muted-foreground" />;
  if (logo.kind === 'letter') {
    return (
      <span className="flex size-4 shrink-0 items-center justify-center font-semibold text-muted-foreground text-xs">
        {logo.letter}
      </span>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="size-4 shrink-0 fill-current" aria-hidden>
      <path d={logo.path} />
    </svg>
  );
}
