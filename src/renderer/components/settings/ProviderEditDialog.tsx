import {
  directorySectionForAccount,
  extractModelOverrides,
  materializeProviders,
  referencedModelIds,
} from '@shared/modelDirectory';
import { unionProviderModels } from '@shared/providerIdentity';
import { normalizeProviderModelRefreshIntervalHours } from '@shared/providers/modelRefreshInterval';
import { sameProviderProxy } from '@shared/providers/providerProxy';
import type { ModelProvider, OauthProviderInfo, ProviderApiConfig } from '@shared/types';
import { useEffect, useMemo, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { useI18n } from '@/i18n';
import { useModelDirectoryStore } from '@/stores/modelDirectory';
import { useOauthCredentialStore } from '@/stores/oauthCredentials';
import { useSettingsStore } from '@/stores/settings';
import { chatgptPoolSources, providerDisplayName } from './chatgptPool';
import { ProviderApiForm } from './ProviderApiForm';

function PoolProviderForm({ provider, onClose }: { provider: ModelProvider; onClose: () => void }) {
  const { t } = useI18n();
  const providers = useSettingsStore((state) => state.providers);
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const directory = useModelDirectoryStore((state) => state.snapshot);
  // OAuth 条目的持久化 models 是稀疏覆盖表；表单编辑的是「目录 + 覆盖」的物化视图
  const materializedModels = useMemo(
    () => materializeProviders([provider], directory)[0]?.models ?? provider.models,
    [provider, directory]
  );
  const availability = useOauthCredentialStore((state) => state.snapshot.availability);
  const oauthRevision = useOauthCredentialStore((state) => state.snapshot.revision);
  const [oauthInfos, setOauthInfos] = useState<OauthProviderInfo[]>([]);
  const [selected, setSelected] = useState(provider.oauthAccountPool?.accountKeys ?? []);
  /**
   * 与普通账号列表一样，凭证 revision 变化时重拉展示元数据；关闭或新请求取代旧请求后忽略晚到响应。
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision 是凭证变化后的刷新信号 / revision signals credential changes.
  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.providers
      .listOauth()
      .then((infos) => {
        if (!cancelled) setOauthInfos(infos);
      })
      .catch((error) => {
        if (cancelled) return;
        setOauthInfos([]);
        console.error('Failed to load OAuth account metadata', error);
      });
    return () => {
      cancelled = true;
    };
  }, [oauthRevision]);
  const sources = chatgptPoolSources(providers);
  const keys = [
    ...sources.flatMap((source) => source.oauthAccountKey ?? []),
    ...selected.filter((key) => !sources.some((source) => source.oauthAccountKey === key)),
  ];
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
      saveDisabled={selected.length === 0}
      oauthAccountKey={provider.oauthAccountKey}
      onCancel={onClose}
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
          // 基线 diff：物化注入的目录 label 不是用户意图（防稀疏表重新膨胀）
          models: extractModelOverrides(
            value.models,
            directorySectionForAccount(directory, provider.oauthAccountKey ?? '')?.models,
            referencedModelIds(useSettingsStore.getState(), provider.id)
          ),
          oauthAccountPool: { accountKeys: keys.filter((key) => selected.includes(key)) },
        });
        onClose();
      }}
    />
  );
}

interface ProviderEditDialogProps {
  provider: ModelProvider | null;
  onClose: () => void;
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

/** 只编辑已存在条目；所有新建路径统一进入 ProviderSetupWizard。 */
export function ProviderEditDialog({ provider, onClose }: ProviderEditDialogProps) {
  const { t } = useI18n();
  const updateProvider = useSettingsStore((state) => state.updateProvider);
  const refreshStatus = useSettingsStore(
    (state) => state.providers.find((entry) => entry.id === provider?.id)?.modelRefreshStatus
  );
  const directory = useModelDirectoryStore((state) => state.snapshot);
  const materializedModels = useMemo(
    () =>
      provider?.oauthAccountKey
        ? (materializeProviders([provider], directory)[0]?.models ?? provider.models)
        : provider?.models,
    [provider, directory]
  );

  return (
    <Dialog open={provider !== null} onOpenChange={(open) => !open && onClose()}>
      {/* 默认 max-w-lg（512px）放不下模型行的开关 + 名称 + 覆盖徽标 + Image generation + 删除；
          与 SubagentModelsWizard 同宽。窄屏由 DialogPopup 自带的 w-full 收缩。 */}
      <DialogContent className="max-w-[720px]">
        <DialogHeader>
          <DialogTitle>
            {provider?.oauthAccountPool ? providerDisplayName(provider, t) : t('Edit Provider')}
          </DialogTitle>
        </DialogHeader>
        {provider?.oauthAccountPool ? (
          <PoolProviderForm key={provider.id} provider={provider} onClose={onClose} />
        ) : (
          provider && (
            <ProviderApiForm
              key={provider.id}
              catalogId={provider.catalogId}
              initialValue={{
                name: provider.name,
                api: provider.api,
                apiKey: provider.apiKey,
                baseUrl: provider.baseUrl,
                models: materializedModels ?? provider.models,
                headers: provider.headers,
                proxy: provider.proxy,
                autoFetchModels: provider.autoFetchModels,
                modelRefreshIntervalHours: provider.modelRefreshIntervalHours,
              }}
              providerEnabled={provider.enabled}
              modelRefreshStatus={refreshStatus}
              oauth={Boolean(provider.oauthAccountKey)}
              oauthAccountKey={provider.oauthAccountKey}
              onCancel={onClose}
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
                    // 订阅条目同样支持服务商代理；Proxy 选「跟随全局」时写 undefined，由 store 删掉该字段
                    proxy: value.proxy,
                  });
                } else {
                  const latest = settings.providers.find((entry) => entry.id === provider.id);
                  // 草稿打开后加入的模型还未显示。保留这些模型，同时尊重用户在草稿中删除的模型。
                  //
                  // Models added after the draft opened may be unseen. Preserve them and honor deletions of models the draft displayed.
                  const models =
                    latest &&
                    sameProviderRequest(provider, value) &&
                    sameProviderRequest(latest, value)
                      ? unionProviderModels(
                          value.models,
                          latest.models.filter((model) => !seenModelIds.has(model.id))
                        )
                      : value.models;
                  const { autoFetchModels, modelRefreshIntervalHours, ...draft } = value;
                  // 只保存相对打开时快照的拉取设置改动，保留其他窗口写入的新值。
                  //
                  // Only save changes to fetching settings relative to the opening snapshot to preserve updates from other windows.
                  const autoFetchChanged =
                    autoFetchModels !== undefined &&
                    autoFetchModels !== (provider.autoFetchModels === true);
                  const intervalChanged =
                    modelRefreshIntervalHours !== undefined &&
                    modelRefreshIntervalHours !==
                      normalizeProviderModelRefreshIntervalHours(
                        provider.modelRefreshIntervalHours
                      );
                  // 草稿里见过的模型记为已见：拉取后删掉的不会被自动拉取加回
                  const knownModelIds = [
                    ...new Set([...(latest?.knownModelIds ?? []), ...seenModelIds]),
                  ];
                  updateProvider(provider.id, {
                    ...draft,
                    models,
                    knownModelIds,
                    ...(autoFetchChanged ? { autoFetchModels } : {}),
                    ...(intervalChanged ? { modelRefreshIntervalHours } : {}),
                  });
                }
                onClose();
              }}
            />
          )
        )}
      </DialogContent>
    </Dialog>
  );
}
