import {
  directorySectionForAccount,
  extractModelOverrides,
  materializeProviders,
  referencedModelIds,
} from '@shared/modelDirectory';
import { unionProviderModels } from '@shared/providerIdentity';
import { normalizeProviderModelRefreshIntervalHours } from '@shared/providers/modelRefreshInterval';
import { sameProviderProxy } from '@shared/providers/providerProxy';
import type { ModelEntry, ModelProvider, ProviderApiConfig } from '@shared/types';
import type { ReactNode } from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { useI18n } from '@/i18n';
import { useModelDirectoryStore } from '@/stores/modelDirectory';
import { useOauthCredentialStore } from '@/stores/oauthCredentials';
import { useSettingsStore } from '@/stores/settings';
import { chatgptPoolSources, providerDisplayName } from './chatgptPool';
import { ProviderApiForm, type ProviderApiFormValue } from './ProviderApiForm';
import type { ProviderInspectorTab } from './providersWorkspaceModel';
import { useOauthProviderInfos } from './useOauthProviderInfos';

interface ProviderEditorBodyProps {
  provider: ModelProvider;
  layout: 'dialog' | 'inline';
  activeSection: 'all' | 'models' | 'config';
  headerSlot?: ReactNode;
  cancelLabel?: string;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenConfig?: () => void;
  onCancel: () => void;
  onSaved: () => void;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function PoolProviderForm({
  provider,
  layout,
  activeSection,
  headerSlot,
  cancelLabel,
  onDirtyChange,
  onOpenConfig,
  onCancel,
  onSaved,
}: ProviderEditorBodyProps) {
  const { t } = useI18n();
  const providers = useSettingsStore((state) => state.providers);
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const directory = useModelDirectoryStore((state) => state.snapshot);
  const materializedModels = useMemo(
    () => materializeProviders([provider], directory)[0]?.models ?? provider.models,
    [provider, directory]
  );
  const availability = useOauthCredentialStore((state) => state.snapshot.availability);
  const oauthInfos = useOauthProviderInfos();
  const initialAccountKeys = provider.oauthAccountPool?.accountKeys ?? [];
  const [selected, setSelected] = useState(initialAccountKeys);
  const sources = chatgptPoolSources(providers);
  const keys = [
    ...sources.flatMap((source) => source.oauthAccountKey ?? []),
    ...selected.filter((key) => !sources.some((source) => source.oauthAccountKey === key)),
  ];
  const orderedSelected = keys.filter((key) => selected.includes(key));
  const poolDirty = !sameStringList(orderedSelected, initialAccountKeys);

  return (
    <ProviderApiForm
      initialValue={{
        ...provider,
        name: providerDisplayName(provider, t),
        models: materializedModels,
      }}
      oauth
      showProxy={false}
      hideName
      extraDirty={poolDirty}
      saveDisabled={selected.length === 0}
      oauthAccountKey={provider.oauthAccountKey}
      layout={layout}
      activeSection={activeSection}
      headerSlot={headerSlot}
      cancelLabel={cancelLabel}
      onDirtyChange={onDirtyChange}
      onOpenConfig={onOpenConfig}
      onCancel={onCancel}
      extraFields={
        <Field>
          <FieldLabel>{t('Pool members')}</FieldLabel>
          <p className="text-xs text-muted-foreground">
            {t(
              'Use enabled, signed-in accounts in the listed order. Model and reasoning stay unchanged. Main agents and subagents share this pool.'
            )}
          </p>
          <div className="mt-2 w-full">
            {keys.map((key, index) => {
              const source = sources.find((item) => item.oauthAccountKey === key);
              const account = oauthInfos
                .flatMap((info) => info.accounts)
                .find((item) => item.key === key);
              return (
                <label
                  key={key}
                  className="flex min-w-0 items-center gap-2 border-border border-b px-1 py-1.5 text-sm"
                >
                  <Checkbox
                    checked={selected.includes(key)}
                    onCheckedChange={(checked) =>
                      setSelected((current) =>
                        checked ? [...current, key] : current.filter((item) => item !== key)
                      )
                    }
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">{index + 1}.</span>
                  <span className="min-w-0 truncate">{account?.email ?? key}</span>
                  {!source?.enabled && (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {t('Account disabled')}
                    </span>
                  )}
                  {availability.status === 'ready' &&
                    !availability.authenticatedAccountKeys.has(key) && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t('Account signed out')}
                      </span>
                    )}
                </label>
              );
            })}
          </div>
        </Field>
      }
      onSave={(value) => {
        if (selected.length === 0) return;
        updateProvider(provider.id, {
          models: extractModelOverrides(
            value.models,
            directorySectionForAccount(directory, provider.oauthAccountKey ?? '')?.models,
            referencedModelIds(useSettingsStore.getState(), provider.id)
          ),
          oauthAccountPool: { accountKeys: orderedSelected },
        });
        onSaved();
      }}
    />
  );
}

interface ProviderEditDialogProps {
  provider: ModelProvider | null;
  onClose: () => void;
}

interface ProviderInlineEditorProps {
  provider: ModelProvider;
  activeTab: ProviderInspectorTab;
  headerSlot?: ReactNode;
  onDirtyChange?: (providerId: string, dirty: boolean) => void;
  onOpenConfig?: () => void;
  onSaved?: () => void;
}

function sameProviderRequest(left: ProviderApiConfig, right: ProviderApiConfig): boolean {
  const leftHeaders = Object.entries(left.headers ?? {});
  const rightHeaders = right.headers ?? {};
  return (
    left.api === right.api &&
    left.apiKey.trim() === right.apiKey.trim() &&
    left.baseUrl.trim().replace(/\/+$/, '') === right.baseUrl.trim().replace(/\/+$/, '') &&
    sameProviderProxy(left.proxy, right.proxy) &&
    leftHeaders.length === Object.keys(rightHeaders).length &&
    leftHeaders.every(
      ([name, value]) => Object.hasOwn(rightHeaders, name) && rightHeaders[name] === value
    )
  );
}

function preserveUnseenModels(
  opened: ModelProvider,
  latest: ModelProvider | undefined,
  draft: ProviderApiFormValue,
  seenModelIds: ReadonlySet<string>
): ModelEntry[] {
  if (!latest || !sameProviderRequest(opened, draft) || !sameProviderRequest(latest, draft)) {
    return draft.models;
  }
  return unionProviderModels(
    draft.models,
    latest.models.filter((model) => !seenModelIds.has(model.id))
  );
}

function ProviderEditorBody({
  provider,
  layout,
  activeSection,
  headerSlot,
  cancelLabel,
  onDirtyChange,
  onOpenConfig,
  onCancel,
  onSaved,
}: ProviderEditorBodyProps) {
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const refreshStatus = useSettingsStore(
    (state) => state.providers.find((entry) => entry.id === provider.id)?.modelRefreshStatus
  );
  const directory = useModelDirectoryStore((state) => state.snapshot);
  const materializedModels = useMemo(
    () =>
      provider.oauthAccountKey
        ? (materializeProviders([provider], directory)[0]?.models ?? provider.models)
        : provider.models,
    [provider, directory]
  );

  if (provider.oauthAccountPool) {
    return (
      <PoolProviderForm
        provider={provider}
        layout={layout}
        activeSection={activeSection}
        headerSlot={headerSlot}
        cancelLabel={cancelLabel}
        onDirtyChange={onDirtyChange}
        onOpenConfig={onOpenConfig}
        onCancel={onCancel}
        onSaved={onSaved}
      />
    );
  }

  return (
    <ProviderApiForm
      catalogId={provider.catalogId}
      initialValue={{
        name: provider.name,
        api: provider.api,
        apiKey: provider.apiKey,
        baseUrl: provider.baseUrl,
        models: materializedModels,
        headers: provider.headers,
        proxy: provider.proxy,
        autoFetchModels: provider.autoFetchModels,
        modelRefreshIntervalHours: provider.modelRefreshIntervalHours,
      }}
      providerEnabled={provider.enabled}
      modelRefreshStatus={refreshStatus}
      oauth={Boolean(provider.oauthAccountKey)}
      oauthAccountKey={provider.oauthAccountKey}
      layout={layout}
      activeSection={activeSection}
      headerSlot={headerSlot}
      cancelLabel={cancelLabel}
      onDirtyChange={onDirtyChange}
      onOpenConfig={onOpenConfig}
      onCancel={onCancel}
      onSave={(value, seenModelIds) => {
        const settings = useSettingsStore.getState();
        if (provider.oauthAccountKey) {
          updateProvider(provider.id, {
            name: value.name,
            models: extractModelOverrides(
              value.models,
              directorySectionForAccount(directory, provider.oauthAccountKey)?.models,
              referencedModelIds(settings, provider.id)
            ),
            proxy: value.proxy,
          });
        } else {
          const latest = settings.providers.find((entry) => entry.id === provider.id);
          const models = preserveUnseenModels(provider, latest, value, seenModelIds);
          const { autoFetchModels, modelRefreshIntervalHours, ...draft } = value;
          const autoFetchChanged =
            autoFetchModels !== undefined &&
            autoFetchModels !== (provider.autoFetchModels === true);
          const intervalChanged =
            modelRefreshIntervalHours !== undefined &&
            modelRefreshIntervalHours !==
              normalizeProviderModelRefreshIntervalHours(provider.modelRefreshIntervalHours);
          const knownModelIds = [...new Set([...(latest?.knownModelIds ?? []), ...seenModelIds])];
          updateProvider(provider.id, {
            ...draft,
            models,
            knownModelIds,
            ...(autoFetchChanged ? { autoFetchModels } : {}),
            ...(intervalChanged ? { modelRefreshIntervalHours } : {}),
          });
        }
        onSaved();
      }}
    />
  );
}

export function ProviderInlineEditor({
  provider,
  activeTab,
  headerSlot,
  onDirtyChange,
  onOpenConfig,
  onSaved,
}: ProviderInlineEditorProps) {
  const { t } = useI18n();
  const [resetNonce, setResetNonce] = useState(0);
  const handleDirtyChange = useCallback(
    (dirty: boolean) => {
      onDirtyChange?.(provider.id, dirty);
    },
    [onDirtyChange, provider.id]
  );

  return (
    <ProviderEditorBody
      key={`${provider.id}:${resetNonce}`}
      provider={provider}
      layout="inline"
      activeSection={activeTab}
      headerSlot={headerSlot}
      cancelLabel={t('Discard changes')}
      onDirtyChange={handleDirtyChange}
      onOpenConfig={onOpenConfig}
      onCancel={() => setResetNonce((value) => value + 1)}
      onSaved={() => {
        setResetNonce((value) => value + 1);
        onSaved?.();
      }}
    />
  );
}

export function ProviderEditDialog({ provider, onClose }: ProviderEditDialogProps) {
  const { t } = useI18n();

  return (
    <Dialog open={provider !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[720px]">
        <DialogHeader>
          <DialogTitle>
            {provider?.oauthAccountPool ? providerDisplayName(provider, t) : t('Edit Provider')}
          </DialogTitle>
        </DialogHeader>
        {provider && (
          <ProviderEditorBody
            key={provider.id}
            provider={provider}
            layout="dialog"
            activeSection="all"
            onCancel={onClose}
            onSaved={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
