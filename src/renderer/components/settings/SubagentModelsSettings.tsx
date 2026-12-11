import type { SubagentModelEntry } from '@shared/types';
import { isVirtualRef, selectableVirtualModels, VIRTUAL_PROVIDER_ID } from '@shared/virtualModels';
import { ArrowDown, ArrowLeft, ArrowUp, Bot, Pencil, Plus, Trash2, Wand2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { type TFunction, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useUsableProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import { providerDisplayName } from './chatgptPool';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsExpandableRow,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from './kit';
import { LEVEL_LABEL_KEYS } from './ProviderModelRow';
import {
  COMPACT_TEXTAREA_CLASS,
  isReasoningOverride,
  isThinkingLevelOverride,
  SubagentEntryModelPicker,
  SubagentModelsWizard,
} from './SubagentModelsWizard';
import { SUBAGENT_ROLE_PRESETS } from './subagentModelPresets';

type Selection = { providerId: string; modelId: string };

const isModelEnabled = (
  provider: { models: { id: string; enabled?: boolean }[] },
  modelId: string
) => provider.models.some((model) => model.id === modelId && model.enabled !== false);

/**
 * 与 main pickSubagentModelRefs 的命名口径一致：启用且可用的条目按列表顺序、
 * 以运行时基名（物理 `{provider.name}/{modelId}`、虚拟为条目名）计数，
 * 第 n(≥2) 条运行时名带 `#n`。baseName 返回 null 表示不可用。返回 id → n（只含 n≥2）。
 */
export function subagentRuntimeSuffixes(
  entries: readonly SubagentModelEntry[],
  baseName: (entry: SubagentModelEntry) => string | null
): Map<string, number> {
  const counts = new Map<string, number>();
  const suffixes = new Map<string, number>();
  for (const entry of entries) {
    if (entry.enabled === false) continue;
    const key = baseName(entry);
    if (key === null) continue;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > 1) suffixes.set(entry.id, count);
  }
  return suffixes;
}

function reasoningSummary(entry: SubagentModelEntry, t: TFunction): string | null {
  if (!isReasoningOverride(entry.reasoning)) return null;
  if (entry.reasoning === 'off') return t('Off');
  const level = isThinkingLevelOverride(entry.thinkingLevel) ? entry.thinkingLevel : 'medium';
  return `${t('On')} · ${t(LEVEL_LABEL_KEYS[level])}`;
}

function SubagentModelsSection({ flush = false }: { flush?: boolean }) {
  const { t } = useI18n();
  const enabled = useSettingsStore((state) => state.subagentModelsEnabled);
  const entries = useSettingsStore((state) => state.subagentModels);
  const setEnabled = useSettingsStore((state) => state.setSubagentModelsEnabled);
  const addEntry = useSettingsStore((state) => state.addSubagentModel);
  const updateEntry = useSettingsStore((state) => state.updateSubagentModel);
  const removeEntry = useSettingsStore((state) => state.removeSubagentModel);
  const moveEntry = useSettingsStore((state) => state.moveSubagentModel);
  const defaultModel = useSettingsStore((state) => state.defaultModel);
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const candidates = useUsableProviders();
  const [wizardOpen, setWizardOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<SubagentModelEntry | null>(null);

  const selectableVirtual = useMemo(
    () => selectableVirtualModels(virtualModels, candidates),
    [candidates, virtualModels]
  );

  const seedSelection = useMemo((): Selection | null => {
    if (defaultModel && isVirtualRef(defaultModel)) {
      const seed = selectableVirtual.find((entry) => entry.id === defaultModel.modelId);
      if (seed) return { providerId: VIRTUAL_PROVIDER_ID, modelId: seed.id };
    }
    if (defaultModel) {
      const provider = candidates.find((entry) => entry.id === defaultModel.providerId);
      if (provider && isModelEnabled(provider, defaultModel.modelId)) return defaultModel;
    }
    for (const provider of candidates) {
      const model = provider.models.find((entry) => entry.enabled !== false);
      if (model) return { providerId: provider.id, modelId: model.id };
    }
    return null;
  }, [candidates, defaultModel, selectableVirtual]);

  const runtimeBaseName = (entry: SubagentModelEntry): string | null => {
    if (isVirtualRef(entry)) {
      return selectableVirtual.find((item) => item.id === entry.modelId)?.name ?? null;
    }
    const provider = candidates.find((item) => item.id === entry.providerId);
    return provider && isModelEnabled(provider, entry.modelId)
      ? `${provider.name}/${entry.modelId}`
      : null;
  };
  const isUsable = (entry: SubagentModelEntry) => runtimeBaseName(entry) !== null;

  const displayName = (entry: SubagentModelEntry): string => {
    if (isVirtualRef(entry)) {
      return virtualModels.find((item) => item.id === entry.modelId)?.name ?? entry.modelId;
    }
    const provider = candidates.find((item) => item.id === entry.providerId);
    if (!provider) return entry.modelId;
    const model = provider.models.find((item) => item.id === entry.modelId);
    return `${providerDisplayName(provider, t)} / ${model?.label || entry.modelId}`;
  };

  const active = entries.filter((entry) => entry.enabled !== false);
  const disabled = entries.filter((entry) => entry.enabled === false);
  const suffixes = subagentRuntimeSuffixes(entries, runtimeBaseName);
  const firstFallbackId = active.find(isUsable)?.id;

  const addManually = () => {
    if (!seedSelection) return;
    setEditingId(addEntry({ ...seedSelection, description: '' }).id);
  };
  const toggleEditing = (id: string) => setEditingId((current) => (current === id ? null : id));

  const renderEntry = (entry: SubagentModelEntry, index: number, group: SubagentModelEntry[]) => {
    const editing = editingId === entry.id;
    const suffix = suffixes.get(entry.id);
    const reasoning = reasoningSummary(entry, t);
    return (
      <div key={entry.id} data-slot="subagent-model-row" data-editing={editing || undefined}>
        <div className="flex items-start gap-3 px-4 py-2.5 pl-10 max-sm:pr-3 max-sm:pl-7">
          <button
            type="button"
            data-slot="subagent-model-summary"
            aria-expanded={editing}
            className="min-w-0 flex-1 cursor-pointer text-left"
            onClick={() => toggleEditing(entry.id)}
          >
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span
                data-slot="subagent-model-name"
                className={cn(
                  'break-all font-medium text-[13px]',
                  entry.enabled === false && 'text-muted-foreground'
                )}
              >
                {displayName(entry)}
              </span>
              <span
                data-slot="subagent-model-reasoning"
                className={cn(
                  'shrink-0 text-[11px]',
                  reasoning ? 'text-muted-foreground' : 'text-muted-foreground/60'
                )}
              >
                {reasoning ?? t('Follow parent')}
              </span>
              {entry.id === firstFallbackId && (
                <Badge variant="info" className="shrink-0 text-[10px]">
                  {t('Preferred fallback')}
                </Badge>
              )}
              {!isUsable(entry) && (
                <Badge variant="warning" className="shrink-0 text-[10px]">
                  {t('Model unavailable')}
                </Badge>
              )}
              {suffix !== undefined && (
                <Badge
                  variant="outline"
                  className="shrink-0 text-[10px]"
                  title={t('The agent sees this entry with suffix #{{count}}', { count: suffix })}
                >
                  #{suffix}
                </Badge>
              )}
            </span>
            <span
              data-slot="subagent-model-description-text"
              className={cn(
                'mt-0.5 block whitespace-pre-wrap break-words text-xs leading-relaxed',
                entry.description.trim() ? 'text-muted-foreground' : 'text-muted-foreground/50'
              )}
            >
              {entry.description.trim() ? entry.description : t('Click to add a description…')}
            </span>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-slot="subagent-model-edit"
              aria-label={editing ? t('Done') : t('Edit')}
              aria-pressed={editing}
              className={cn('text-muted-foreground', editing && 'bg-accent text-foreground')}
              onClick={() => toggleEditing(entry.id)}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('Delete')}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => setPendingRemove(entry)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
            <Switch
              data-slot="subagent-model-enabled"
              aria-label={t('Enable subagent model')}
              title={t('Make this model available to subagents')}
              className="ml-1.5"
              checked={entry.enabled !== false}
              onCheckedChange={(next) => updateEntry(entry.id, { enabled: next })}
            />
          </div>
        </div>
        {editing && (
          <div
            data-slot="subagent-model-editor"
            className="space-y-2 border-border/60 border-t bg-muted/45 px-4 py-3 pl-10 max-sm:pr-3 max-sm:pl-7 dark:bg-background/40"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="min-w-[240px] max-w-[420px] flex-1 max-sm:min-w-0">
                <SubagentEntryModelPicker
                  providers={candidates}
                  virtualModels={virtualModels}
                  value={entry}
                  onChange={(patch) => updateEntry(entry.id, patch)}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('Move up')}
                disabled={index === 0}
                className="text-muted-foreground"
                onClick={() => moveEntry(entry.id, 'up')}
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('Move down')}
                disabled={index === group.length - 1}
                className="text-muted-foreground"
                onClick={() => moveEntry(entry.id, 'down')}
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </Button>
              <SettingsButton
                data-slot="subagent-model-done"
                className="ml-auto"
                onClick={() => setEditingId(null)}
              >
                {t('Done')}
              </SettingsButton>
            </div>
            <Textarea
              data-slot="subagent-model-description"
              size="sm"
              className={COMPACT_TEXTAREA_CLASS}
              aria-label={t('Description')}
              value={entry.description}
              placeholder={t('When to use it, e.g. cheap and fast for simple subtasks')}
              onChange={(event) => updateEntry(entry.id, { description: event.target.value })}
            />
            <div className="flex flex-wrap gap-1.5">
              {SUBAGENT_ROLE_PRESETS.map((role) => (
                <Button
                  key={role.id}
                  type="button"
                  variant="outline"
                  size="xs"
                  data-slot="subagent-model-template-chip"
                  onClick={() => updateEntry(entry.id, { description: t(role.template) })}
                >
                  {t(role.chip)}
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  const noModelHint = !seedSelection && (
    <span className="text-muted-foreground text-xs">
      {t('Enable a model and configure valid provider credentials first.')}
    </span>
  );
  const disabledGroupLabel = t('Disabled ({{count}})', { count: disabled.length });

  return (
    <SettingsSection flush={flush}>
      <SettingsRow
        rowId="providers.let-the-agent-pick-subagent-models"
        label={t('Let the agent pick subagent models')}
        description={
          <>
            {t(
              'The main agent can pick one of these models when dispatching subagents or coworkers. The description tells it when to use each model.'
            )}
            <span className="mt-1 block">{t('Applies to newly started conversations.')}</span>
          </>
        }
      >
        <SettingsSwitch checked={enabled} onCheckedChange={setEnabled} />
      </SettingsRow>

      {enabled && entries.length === 0 && (
        <SettingsEmptyState
          compact
          title={t('No subagent models yet')}
          description={noModelHint || undefined}
          actions={
            <>
              <Button
                size="sm"
                data-slot="subagent-models-wizard"
                disabled={!seedSelection}
                onClick={() => setWizardOpen(true)}
              >
                <Wand2 className="h-3.5 w-3.5" />
                {t('Quick setup wizard')}
              </Button>
              <SettingsButton
                data-slot="subagent-models-add"
                disabled={!seedSelection}
                onClick={addManually}
              >
                {t('Add model manually')}
              </SettingsButton>
            </>
          }
        />
      )}

      {enabled && entries.length > 0 && (
        <>
          {active.map(renderEntry)}
          {disabled.length > 0 && (
            <SettingsExpandableRow
              key={active.length === 0 ? 'disabled-only' : 'disabled-with-active'}
              rowId="providers.subagent-models-disabled"
              label={disabledGroupLabel}
              defaultOpen={active.length === 0}
            >
              {disabled.map(renderEntry)}
            </SettingsExpandableRow>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 pl-10 max-sm:pr-3 max-sm:pl-7">
            <SettingsButton
              data-slot="subagent-models-wizard"
              disabled={!seedSelection}
              onClick={() => setWizardOpen(true)}
            >
              <Wand2 className="h-3.5 w-3.5" />
              {t('Quick setup wizard')}
            </SettingsButton>
            <SettingsButton
              data-slot="subagent-models-add"
              disabled={!seedSelection}
              onClick={addManually}
            >
              <Plus className="h-3.5 w-3.5" />
              {t('Add model')}
            </SettingsButton>
            {noModelHint}
          </div>
        </>
      )}

      {wizardOpen && <SubagentModelsWizard onClose={() => setWizardOpen(false)} />}
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={t('Delete subagent model?')}
        description={
          pendingRemove
            ? t(
                'This removes "{{name}}" from the models the agent can pick for subagents. This cannot be undone.',
                { name: displayName(pendingRemove) }
              )
            : undefined
        }
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (pendingRemove) removeEntry(pendingRemove.id);
        }}
      />
    </SettingsSection>
  );
}

export function SubagentModelsSettings() {
  return <SubagentModelsSection />;
}

interface SubagentModelsInspectorPanelProps {
  onMobileBack?: () => void;
}

export function SubagentModelsInspectorPanel({ onMobileBack }: SubagentModelsInspectorPanelProps) {
  const { t } = useI18n();
  const enabled = useSettingsStore((state) => state.subagentModelsEnabled);
  const entries = useSettingsStore((state) => state.subagentModels);
  const activeCount = entries.filter((entry) => entry.enabled !== false).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {onMobileBack && (
        <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
          <SettingsButton size="xs" variant="ghost" onClick={onMobileBack}>
            <ArrowLeft className="size-3.5" />
            {t('Back to list')}
          </SettingsButton>
        </div>
      )}

      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <span
              className={cn(
                'flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                enabled ? 'text-foreground/85' : 'text-muted-foreground/70'
              )}
            >
              <Bot className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                  {t('Subagent model pool')}
                </h2>
                <Badge
                  variant={enabled ? 'secondary' : 'outline'}
                  className="font-normal text-[11px]"
                >
                  {enabled ? t('{{count}} models', { count: activeCount }) : t('Disabled')}
                </Badge>
              </div>
              <p className="mt-0.5 text-[12px] text-muted-foreground leading-relaxed">
                {t(
                  'The main agent can pick one of these models when dispatching subagents or coworkers. The description tells it when to use each model.'
                )}
              </p>
            </div>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl">
          <SubagentModelsSection flush />
        </div>
      </div>
    </div>
  );
}
