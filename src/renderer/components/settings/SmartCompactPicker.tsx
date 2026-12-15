import {
  COMPACT_STRATEGIES,
  type CompactStrategy,
  resolveCompactStrategy,
} from '@shared/compactStrategy';
import {
  type ContinuousMemoryTriggerMode,
  continuousMemoryThreshold,
} from '@shared/continuousMemoryTrigger';
import type { Locale } from '@shared/i18n';
import { SMART_COMPACT_MODES, type SmartCompactMode } from '@shared/smartCompactMode';
import { MODEL_PICKER_FORM_TRIGGER_CLASS, ModelPicker } from '@/components/chat/ModelPicker';
import { useI18n } from '@/i18n';
import { useOneShotProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import {
  SettingsButton,
  SettingsRow,
  SettingsSegmented,
  SettingsSelect,
  SettingsStepper,
  SettingsSubRow,
  SettingsSwitch,
} from './kit';
import { NewSessionBadge } from './NewSessionBadge';

const MODE_LABEL: Record<SmartCompactMode, string> = {
  auto: 'Auto (by usage)',
  fast: 'Fast',
  balanced: 'Balanced',
  thorough: 'Thorough',
};

const STRATEGY_LABEL: Record<CompactStrategy, string> = {
  standard: 'Standard',
  smart: 'Smart compaction',
  'codex-native': 'Codex native compaction',
  'continuous-memory': 'Continuous memory (experimental)',
};

const TRIGGER_MODE_LABEL: Record<ContinuousMemoryTriggerMode, string> = {
  ratio: 'Share of window',
  calibrated: 'Fixed threshold',
};

/** 换算提示用：中文按「万」，英文按 K / M */
function formatTokens(locale: Locale, tokens: number): string {
  if (locale === 'zh') {
    return tokens >= 10_000 ? `${Math.round(tokens / 1_000) / 10} 万` : String(tokens);
  }
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}K` : String(tokens);
}

/** 持续记忆的二级选项：触发模式 + 比例 / 固定阈值 */
function ContinuousMemoryTriggerRows() {
  const { t, locale } = useI18n();
  const trigger = useSettingsStore((state) => state.continuousMemoryTrigger);
  const setTrigger = useSettingsStore((state) => state.setContinuousMemoryTrigger);
  const at = (window: number) => formatTokens(locale, continuousMemoryThreshold(trigger, window));
  return (
    <div data-continuous-memory-trigger={trigger.mode}>
      <SettingsSubRow
        rowId="runtime.continuous-memory-trigger"
        label={t('Compaction trigger')}
        description={t(
          'Counts estimated conversation tokens (characters / 4) since the last compaction. The system prompt and tool schemas are not counted, so real context use runs higher. Open conversations pick up changes when their next turn ends.'
        )}
      >
        <SettingsSegmented
          value={trigger.mode}
          onValueChange={(mode) => setTrigger({ mode })}
          options={(['ratio', 'calibrated'] as const).map((value) => ({
            value,
            label: t(TRIGGER_MODE_LABEL[value]),
          }))}
        />
      </SettingsSubRow>
      {trigger.mode === 'ratio' ? (
        <SettingsSubRow
          rowId="runtime.continuous-memory-ratio"
          label={t('Share of window (%)')}
          description={t(
            'With a 1M window this compacts at about {{oneMillion}} estimated tokens, with a 200K window at about {{twoHundredK}}. Falls back to the fixed threshold when the window is unknown.',
            { oneMillion: at(1_000_000), twoHundredK: at(200_000) }
          )}
        >
          <SettingsStepper
            value={Math.round(trigger.ratio * 100)}
            min={10}
            max={95}
            step={5}
            onValueChange={(percent) => setTrigger({ ratio: percent / 100 })}
          />
        </SettingsSubRow>
      ) : (
        <SettingsSubRow
          rowId="runtime.continuous-memory-tokens"
          label={t('Fixed threshold (estimated tokens)')}
          description={t(
            'Compacts at the same point whatever the window size. 81000 matches the upstream default.'
          )}
        >
          <SettingsStepper
            value={trigger.tokens}
            min={10_000}
            max={2_000_000}
            step={1_000}
            onValueChange={(tokens) => setTrigger({ tokens: Math.round(tokens) })}
          />
        </SettingsSubRow>
      )}
    </div>
  );
}

/** 标准 / 智能压缩的后台预备摘要。Codex 原生和持续记忆不走这条路径。 */
function BackgroundCompactionRows() {
  const { t } = useI18n();
  const settings = useSettingsStore((state) => state.backgroundCompaction);
  const setSettings = useSettingsStore((state) => state.setBackgroundCompaction);
  return (
    <div data-background-compaction={settings.enabled ? 'on' : 'off'}>
      <SettingsSubRow
        rowId="runtime.background-compaction"
        label={t('Background compaction (experimental)')}
        description={t(
          'When context reaches the set share of the compaction threshold, a summary is prepared in the background while the conversation keeps going. At compaction time it is swapped in if that part of the conversation is unchanged; otherwise compaction runs as usual. Costs one extra summary request, which is wasted when discarded.'
        )}
      >
        <SettingsSwitch
          checked={settings.enabled}
          onCheckedChange={(enabled) => setSettings({ enabled })}
        />
      </SettingsSubRow>
      {settings.enabled && (
        <>
          <SettingsSubRow
            rowId="runtime.background-compaction-ratio"
            label={t('Start at share of threshold (%)')}
            description={t(
              'Share of the auto-compaction threshold (window minus reserve) at which the background summary starts. Default 65%. Open conversations pick up changes when their next turn ends.'
            )}
          >
            <SettingsStepper
              value={Math.round(settings.ratio * 100)}
              min={50}
              max={90}
              step={5}
              onValueChange={(percent) => setSettings({ ratio: percent / 100 })}
            />
          </SettingsSubRow>
          <SettingsSubRow
            rowId="runtime.background-compaction-claude-native"
            label={t('Claude native compaction (experimental)')}
            description={t(
              "For supported Claude models on the official Anthropic API (api.anthropic.com), the background summary is written by the API as a signed compaction block, which replaces the summarized messages on later requests to the same model. Other models, gateways such as OpenRouter, or a block the API rejects fall back to the plain-text summary. Requests that carry the block don't use message threads."
            )}
          >
            <SettingsSwitch
              checked={settings.claudeNative}
              onCheckedChange={(claudeNative) => setSettings({ claudeNative })}
            />
          </SettingsSubRow>
        </>
      )}
    </div>
  );
}

/** 验证式智能压缩：策略 + 档位 + 独立摘要模型（null = 跟随当前会话模型）。 */
export function SmartCompactPicker() {
  const { t } = useI18n();
  const storedStrategy = useSettingsStore((state) => state.compactStrategy);
  const legacyEnabled = useSettingsStore((state) => state.smartCompactEnabled);
  const strategy = resolveCompactStrategy(storedStrategy, legacyEnabled);
  const setStrategy = useSettingsStore((state) => state.setCompactStrategy);
  const enabled = strategy !== 'standard';
  const model = useSettingsStore((state) => state.smartCompactModel);
  const setModel = useSettingsStore((state) => state.setSmartCompactModel);
  const mode = useSettingsStore((state) => state.smartCompactMode);
  const setMode = useSettingsStore((state) => state.setSmartCompactMode);
  const candidates = useOneShotProviders();
  const selectedProvider = model
    ? candidates.find((entry) => entry.id === model.providerId)
    : undefined;
  const selectedModel = selectedProvider?.models.find((entry) => entry.id === model?.modelId);

  return (
    <div data-settings-row="general.smartCompactEnabled">
      <SettingsRow
        rowId="general.smartCompactEnabled"
        label={
          <>
            {t('Context compaction strategy')}
            <NewSessionBadge />
          </>
        }
        description={t(
          'Standard uses default compact. Smart compaction uses Enso verified summary at compact time. Codex native compaction additionally stores an official Codex checkpoint on Codex models and uses smart compaction otherwise. Continuous memory records observations in the background so compact keeps more context; all fall back to default compact on failure. Switching strategy takes effect on the next session. The summary model and compaction mode apply to open conversations on the next compaction.'
        )}
      >
        <SettingsSelect
          width="wide"
          value={strategy}
          onValueChange={setStrategy}
          options={COMPACT_STRATEGIES.map((value) => ({
            value,
            label: t(STRATEGY_LABEL[value]),
          }))}
        />
      </SettingsRow>

      {(strategy === 'smart' || strategy === 'codex-native') && (
        <div data-smart-compact-mode={mode}>
          <SettingsRow
            rowId="runtime.compaction-mode"
            label={t('Compaction mode')}
            description={t(
              'Mode changes summary budget and how much recent tail to keep. It does not decide whether compact runs.'
            )}
          >
            <SettingsSelect
              value={mode}
              onValueChange={setMode}
              options={SMART_COMPACT_MODES.map((value) => ({
                value,
                label: t(MODE_LABEL[value]),
              }))}
            />
          </SettingsRow>
        </div>
      )}

      {strategy === 'continuous-memory' && <ContinuousMemoryTriggerRows />}

      {enabled && (
        <div className="px-4 py-3 max-sm:px-3">
          <p className="font-medium text-[13px]">
            {t(strategy === 'continuous-memory' ? 'Background memory model' : 'Summary model')}
          </p>
          {candidates.length > 0 && (
            <div className="mt-2 w-full min-w-0">
              <ModelPicker
                providers={candidates}
                providerId={selectedProvider?.id ?? ''}
                modelId={selectedModel?.id ?? ''}
                reasoningEnabled={false}
                thinkingLevel="medium"
                showReasoningControls={false}
                emptyLabel={t('Follows the session model')}
                side="bottom"
                triggerClassName={MODEL_PICKER_FORM_TRIGGER_CLASS}
                onSelect={(providerId, modelId) => setModel({ providerId, modelId })}
                onReasoningChange={() => {}}
                onThinkingChange={() => {}}
              />
            </div>
          )}
          {model && (!selectedProvider || !selectedModel) && (
            <p className="mt-1 text-[12px] text-muted-foreground">
              {t('Selected model is unavailable — falls back to the session model.')}
            </p>
          )}
          {model && (
            <SettingsButton variant="ghost" className="mt-1" onClick={() => setModel(null)}>
              {t('Follow session model')}
            </SettingsButton>
          )}
        </div>
      )}

      {(strategy === 'standard' || strategy === 'smart') && <BackgroundCompactionRows />}
    </div>
  );
}
