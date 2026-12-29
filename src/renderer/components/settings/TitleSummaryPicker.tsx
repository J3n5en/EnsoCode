import type { DefaultModelRef } from '@shared/defaultModel';
import type { ModelProvider } from '@shared/types';
import { MODEL_PICKER_FORM_TRIGGER_CLASS, ModelPicker } from '@/components/chat/ModelPicker';
import { useI18n } from '@/i18n';
import { useOneShotProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import { SettingsButton, SettingsRow, SettingsSubRow, SettingsSwitch } from './kit';

function resolveSelected(
  candidates: ModelProvider[],
  model: DefaultModelRef | null
): { providerId: string; modelId: string } | null {
  if (!model) return null;
  const provider = candidates.find((entry) => entry.id === model.providerId);
  const selected = provider?.models.find((entry) => entry.id === model.modelId);
  if (!provider || !selected) return null;
  return { providerId: provider.id, modelId: selected.id };
}

function FeatureModelControl({
  model,
  onChange,
  candidates,
}: {
  model: DefaultModelRef | null;
  onChange: (model: DefaultModelRef | null) => void;
  candidates: ModelProvider[];
}) {
  const { t } = useI18n();
  const selected = resolveSelected(candidates, model);
  return (
    <div className="contents">
      {model && (
        <SettingsButton variant="ghost" onClick={() => onChange(null)}>
          {t('Follow default model')}
        </SettingsButton>
      )}
      {candidates.length > 0 && (
        <div className="w-[280px] max-w-full">
          <ModelPicker
            providers={candidates}
            providerId={selected?.providerId ?? ''}
            modelId={selected?.modelId ?? ''}
            reasoningEnabled={false}
            thinkingLevel="medium"
            showReasoningControls={false}
            emptyLabel={t('Follows the default model')}
            side="bottom"
            triggerClassName={MODEL_PICKER_FORM_TRIGGER_CLASS}
            onSelect={(providerId, modelId) => onChange({ providerId, modelId })}
            onReasoningChange={() => {}}
            onThinkingChange={() => {}}
          />
        </div>
      )}
    </div>
  );
}

export function TitleSummaryPicker() {
  const { t } = useI18n();
  const titleSummaryEnabled = useSettingsStore((state) => state.titleSummaryEnabled);
  const setTitleSummaryEnabled = useSettingsStore((state) => state.setTitleSummaryEnabled);
  const toolBatchLabelEnabled = useSettingsStore((state) => state.toolBatchLabelEnabled);
  const setToolBatchLabelEnabled = useSettingsStore((state) => state.setToolBatchLabelEnabled);
  const intentPredictionEnabled = useSettingsStore((state) => state.intentPredictionEnabled);
  const setIntentPredictionEnabled = useSettingsStore((state) => state.setIntentPredictionEnabled);
  const titleSummaryModel = useSettingsStore((state) => state.titleSummaryModel);
  const setTitleSummaryModel = useSettingsStore((state) => state.setTitleSummaryModel);
  const toolBatchLabelModel = useSettingsStore((state) => state.toolBatchLabelModel);
  const setToolBatchLabelModel = useSettingsStore((state) => state.setToolBatchLabelModel);
  const intentPredictionModel = useSettingsStore((state) => state.intentPredictionModel);
  const setIntentPredictionModel = useSettingsStore((state) => state.setIntentPredictionModel);
  const candidates = useOneShotProviders();
  const unavailable = t('Selected model is unavailable — falls back to the default model.');

  return (
    <>
      <SettingsRow
        rowId="providers.conversation-title-summary"
        label={t('Conversation title summary')}
        description={t('Generate a short AI title from the first message of a new conversation.')}
      >
        <SettingsSwitch checked={titleSummaryEnabled} onCheckedChange={setTitleSummaryEnabled} />
      </SettingsRow>
      {titleSummaryEnabled && (
        <SettingsSubRow
          rowId="providers.titleSummaryModel"
          label={t('Model')}
          description={
            titleSummaryModel && !resolveSelected(candidates, titleSummaryModel)
              ? unavailable
              : undefined
          }
        >
          <FeatureModelControl
            model={titleSummaryModel}
            onChange={setTitleSummaryModel}
            candidates={candidates}
          />
        </SettingsSubRow>
      )}
      <SettingsRow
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
      </SettingsRow>
      {toolBatchLabelEnabled && (
        <SettingsSubRow
          rowId="providers.toolBatchLabelModel"
          label={t('Model')}
          description={
            toolBatchLabelModel && !resolveSelected(candidates, toolBatchLabelModel)
              ? unavailable
              : undefined
          }
        >
          <FeatureModelControl
            model={toolBatchLabelModel}
            onChange={setToolBatchLabelModel}
            candidates={candidates}
          />
        </SettingsSubRow>
      )}
      <SettingsRow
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
      </SettingsRow>
      {intentPredictionEnabled && (
        <SettingsSubRow
          rowId="providers.intentPredictionModel"
          label={t('Model')}
          description={
            intentPredictionModel && !resolveSelected(candidates, intentPredictionModel)
              ? unavailable
              : undefined
          }
        >
          <FeatureModelControl
            model={intentPredictionModel}
            onChange={setIntentPredictionModel}
            candidates={candidates}
          />
        </SettingsSubRow>
      )}
    </>
  );
}
