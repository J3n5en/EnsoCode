import { MODEL_PICKER_FORM_TRIGGER_CLASS, ModelPicker } from '@/components/chat/ModelPicker';
import { useI18n } from '@/i18n';
import { useOneShotProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import { SettingsButton, SettingsRow, SettingsSubRow, SettingsSwitch } from './kit';

export function TitleSummaryPicker() {
  const { t } = useI18n();
  const enabled = useSettingsStore((state) => state.titleSummaryEnabled);
  const setEnabled = useSettingsStore((state) => state.setTitleSummaryEnabled);
  const toolBatchLabelEnabled = useSettingsStore((state) => state.toolBatchLabelEnabled);
  const setToolBatchLabelEnabled = useSettingsStore((state) => state.setToolBatchLabelEnabled);
  const intentPredictionEnabled = useSettingsStore((state) => state.intentPredictionEnabled);
  const setIntentPredictionEnabled = useSettingsStore((state) => state.setIntentPredictionEnabled);
  const model = useSettingsStore((state) => state.titleSummaryModel);
  const setModel = useSettingsStore((state) => state.setTitleSummaryModel);
  const candidates = useOneShotProviders();
  const selectedProvider = model
    ? candidates.find((entry) => entry.id === model.providerId)
    : undefined;
  const selectedModel = selectedProvider?.models.find((entry) => entry.id === model?.modelId);
  const anyEnabled = enabled || toolBatchLabelEnabled || intentPredictionEnabled;

  return (
    <>
      <SettingsRow
        rowId="providers.titleSummaryModel"
        label={t('Summarization model')}
        description={
          model && (!selectedProvider || !selectedModel)
            ? t('Selected model is unavailable — falls back to the default model.')
            : t('Used for conversation titles, tool batch labels, and composer intent prediction.')
        }
      >
        {model && (
          <SettingsButton variant="ghost" disabled={!anyEnabled} onClick={() => setModel(null)}>
            {t('Follow default model')}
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
              emptyLabel={t('Follows the default model')}
              side="bottom"
              triggerClassName={MODEL_PICKER_FORM_TRIGGER_CLASS}
              disabled={!anyEnabled}
              onSelect={(providerId, modelId) => setModel({ providerId, modelId })}
              onReasoningChange={() => {}}
              onThinkingChange={() => {}}
            />
          </div>
        )}
      </SettingsRow>
      <SettingsSubRow
        rowId="providers.conversation-title-summary"
        label={t('Conversation title summary')}
        description={t('Generate a short AI title from the first message of a new conversation.')}
      >
        <SettingsSwitch checked={enabled} onCheckedChange={setEnabled} />
      </SettingsSubRow>
      <SettingsSubRow
        rowId="providers.tool-batch-label"
        label={t('Tool batch labels')}
        description={t(
          'Summarize each completed tool batch into a short label on collapsed tool groups.'
        )}
      >
        <SettingsSwitch
          checked={toolBatchLabelEnabled}
          onCheckedChange={setToolBatchLabelEnabled}
        />
      </SettingsSubRow>
      <SettingsSubRow
        rowId="providers.composer-intent-prediction"
        label={t('Composer intent prediction')}
        description={t(
          'Suggest a likely follow-up prompt as inline ghost text in the empty composer. Press Tab to accept.'
        )}
      >
        <SettingsSwitch
          checked={intentPredictionEnabled}
          onCheckedChange={setIntentPredictionEnabled}
        />
      </SettingsSubRow>
    </>
  );
}
