import { isClassifierOnlyProvider } from '@shared/providerCatalog';
import {
  CLASSIFIER_TIMEOUT_MAX_MS,
  CLASSIFIER_TIMEOUT_MIN_MS,
  clampClassifierTimeoutMs,
} from '@shared/virtualModels';
import { useEffect, useMemo, useState } from 'react';
import { MODEL_PICKER_FORM_TRIGGER_CLASS, ModelPicker } from '@/components/chat/ModelPicker';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/i18n';
import {
  useOneShotProviders,
  useUsableClassifierProviders,
} from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import { SettingsButton, SettingsRow, SettingsSubRow } from './kit';

/** 全局分类器模型与超时设置：供自动思考档位等轻量分类任务使用；支持普通模型与专用分类器供应商。 */
export function ClassifierModelPicker() {
  const { t } = useI18n();
  const model = useSettingsStore((state) => state.classifierModel);
  const setModel = useSettingsStore((state) => state.setClassifierModel);
  const timeoutMs = useSettingsStore((state) => state.classifierTimeoutMs);
  const setTimeoutMs = useSettingsStore((state) => state.setClassifierTimeoutMs);
  const chatProviders = useOneShotProviders();
  const classifierProviders = useUsableClassifierProviders();
  const candidates = useMemo(
    () => [...chatProviders, ...classifierProviders.filter(isClassifierOnlyProvider)],
    [chatProviders, classifierProviders]
  );
  const selectedProvider = model
    ? candidates.find((entry) => entry.id === model.providerId)
    : undefined;
  const selectedModel = selectedProvider?.models.find((entry) => entry.id === model?.modelId);

  const [timeoutDraft, setTimeoutDraft] = useState(String(timeoutMs / 1000));
  useEffect(() => setTimeoutDraft(String(timeoutMs / 1000)), [timeoutMs]);
  const commitTimeout = () => {
    const seconds = Number(timeoutDraft);
    if (!timeoutDraft.trim() || !Number.isFinite(seconds)) {
      setTimeoutDraft(String(timeoutMs / 1000));
      return;
    }
    const clamped = clampClassifierTimeoutMs(seconds * 1000);
    setTimeoutDraft(String(clamped / 1000));
    if (clamped !== timeoutMs) setTimeoutMs(clamped);
  };

  return (
    <>
      <SettingsRow
        rowId="providers.classifier-model"
        label={t('Classifier model')}
        description={
          <>
            {t(
              'Used for lightweight per-turn classification such as Auto thinking level. Supports fast chat models and dedicated classifier providers.'
            )}
            {model && (!selectedProvider || !selectedModel) && (
              <span className="mt-1 block">{t('Selected model is unavailable')}</span>
            )}
          </>
        }
      >
        {model && (
          <SettingsButton variant="ghost" onClick={() => setModel(null)}>
            {t('Clear')}
          </SettingsButton>
        )}
        {candidates.length > 0 && (
          <div className="w-[280px] max-w-full">
            <ModelPicker
              providers={candidates}
              providerId={selectedProvider?.id ?? ''}
              modelId={selectedModel?.id ?? ''}
              reasoningEnabled={false}
              thinkingLevel="medium"
              showReasoningControls={false}
              emptyLabel={t('No classifier model selected')}
              side="bottom"
              triggerClassName={MODEL_PICKER_FORM_TRIGGER_CLASS}
              onSelect={(providerId, modelId) => setModel({ providerId, modelId })}
              onReasoningChange={() => {}}
              onThinkingChange={() => {}}
            />
          </div>
        )}
      </SettingsRow>
      {model && (
        <SettingsSubRow
          rowId="providers.classifier-timeout"
          label={t('Timeout')}
          description={t('Falls back to the previous level on timeout.')}
        >
          <div className="flex items-center gap-2">
            <Input
              type="number"
              aria-label={t('Timeout')}
              value={timeoutDraft}
              min={CLASSIFIER_TIMEOUT_MIN_MS / 1000}
              max={CLASSIFIER_TIMEOUT_MAX_MS / 1000}
              step={0.5}
              className="h-7 w-20 text-xs"
              onChange={(event) => setTimeoutDraft(event.target.value)}
              onBlur={commitTimeout}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
            <span className="text-xs text-muted-foreground">{t('seconds')}</span>
          </div>
        </SettingsSubRow>
      )}
    </>
  );
}
