import { isReservedAgentTypeName } from '@shared/builtinAgents';
import { MAX_MAX_ACTIVE_COWORKERS, MIN_MAX_ACTIVE_COWORKERS } from '@shared/maxActiveCoworkers';
import { pickModelCapabilityOverrides } from '@shared/modelCatalog';
import type {
  AgentTypeEntry,
  AgentTypeModelMode,
  McpServerEntry,
  ModelProvider,
  SkillEntry,
} from '@shared/types';
import { BUILTIN_AGENT_TYPES } from '@shared/types/assets';
import { MODEL_THINKING_LEVEL_OVERRIDES } from '@shared/types/llm';
import { findVirtualModel, type VirtualModelEntry } from '@shared/virtualModels';
import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  Copy,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import {
  MODEL_PICKER_DIALOG_TRIGGER_CLASS,
  MODEL_PICKER_FORM_TRIGGER_CLASS,
  ModelPicker,
} from '@/components/chat/ModelPicker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { addToast } from '@/components/ui/toast';
import { useScrollChain } from '@/hooks/useScrollChain';
import { useI18n } from '@/i18n';
import { copyText } from '@/lib/copyText';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';
import { useMaterializedProviders, useUsableProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import {
  AGENT_TYPE_EDITOR_TABS,
  AGENT_TYPE_FILTERS,
  type AgentTypeEditorTab,
  type AgentTypeFilter,
  type AgentTypeListItem,
  buildAgentTypeList,
  builtinAgentTypeId,
  countAgentTypeFilters,
  filterAgentTypeList,
  groupAgentTypeList,
  resolveAgentTypeInspectorView,
  resolveSelectedAgentTypeId,
} from './agentTypesWorkspaceModel';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsPage,
  SettingsRow,
  SettingsSearch,
  SettingsSelect,
  SettingsSwitch,
} from './kit';
import { matchesFilter } from './ListFilterBar';
import { NewSessionBadge } from './NewSessionBadge';
import { DetailRows, PickList, setFilteredIds } from './PresetsSettings';
import { useConfirmLeave, useSettingsLeaveGuard } from './settingsLeaveGuard';

type Translate = (key: string, params?: Record<string, string | number>) => string;

type ThinkingChoice = 'inherit' | 'off' | (typeof MODEL_THINKING_LEVEL_OVERRIDES)[number];

type UnsavedEditorTarget = { kind: 'create' } | { kind: 'custom'; id: string };

const thinkingChoiceOf = (
  seed?: Pick<AgentTypeEntry, 'reasoning' | 'thinkingLevel'>
): ThinkingChoice => (seed?.reasoning === 'off' ? 'off' : (seed?.thinkingLevel ?? 'inherit'));

const thinkingChoiceToFields = (
  choice: ThinkingChoice
): {
  reasoning: AgentTypeEntry['reasoning'] | undefined;
  thinkingLevel: AgentTypeEntry['thinkingLevel'] | undefined;
} =>
  choice === 'inherit'
    ? { reasoning: undefined, thinkingLevel: undefined }
    : choice === 'off'
      ? { reasoning: 'off', thinkingLevel: undefined }
      : { reasoning: 'on', thinkingLevel: choice };

function buildThinkingSelectItems(
  t: Translate
): readonly { value: ThinkingChoice; label: string }[] {
  return [
    { value: 'inherit', label: t('Follow parent') },
    { value: 'off', label: t('Off') },
    ...MODEL_THINKING_LEVEL_OVERRIDES.map((level) => ({ value: level, label: level })),
  ];
}

function resolveAgentTypeModelMode(
  entry?: Pick<AgentTypeEntry, 'modelMode' | 'providerId' | 'modelId'>
): AgentTypeModelMode {
  if (!entry) return 'agent_pick';
  return entry.modelMode ?? (entry.providerId && entry.modelId ? 'fixed' : 'follow');
}

const slugify = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);

export const isCustomAgentTypeNameAllowed = (value: string): boolean => {
  const slug = slugify(value);
  return Boolean(slug) && !isReservedAgentTypeName(value) && !isReservedAgentTypeName(slug);
};

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toggleListId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

function isBuiltinName(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return BUILTIN_AGENT_TYPES.some((type) => type.name === normalized);
}

function describeAgentTypeMode({
  entry,
  providers,
  virtualModels,
  hasSubagentModels,
  t,
}: {
  entry: Pick<
    AgentTypeEntry,
    'modelMode' | 'providerId' | 'modelId' | 'reasoning' | 'thinkingLevel'
  >;
  providers: readonly ModelProvider[];
  virtualModels: readonly VirtualModelEntry[];
  hasSubagentModels: boolean;
  t: Translate;
}): { mode: AgentTypeModelMode; modeLabel: string; thinkingChoice: ThinkingChoice } {
  const provider = providers.find((p) => p.id === entry.providerId);
  const virtual = findVirtualModel(virtualModels, entry);
  const mode = resolveAgentTypeModelMode(entry);
  const modeLabel =
    mode === 'agent_pick'
      ? hasSubagentModels
        ? t('Picked by main agent')
        : `${t('Picked by main agent')} (${t('Follows the conversation model')})`
      : mode === 'fixed'
        ? virtual
          ? virtual.name
          : entry.modelId
            ? `${provider?.name ?? '?'} / ${entry.modelId}`
            : t('Fixed model')
        : t('Follows the conversation model');
  const thinkingChoice: ThinkingChoice =
    mode !== 'agent_pick' ? thinkingChoiceOf(entry) : 'inherit';
  return { mode, modeLabel, thinkingChoice };
}

function formatThinkingSuffix(choice: ThinkingChoice, t: Translate): string {
  if (choice === 'inherit') return '';
  return ` · ${t('Thinking level')}: ${choice === 'off' ? t('Off') : choice}`;
}

function filterLabel(filter: AgentTypeFilter, t: Translate): string {
  switch (filter) {
    case 'all':
      return t('All');
    case 'builtin':
      return t('Built-in');
    case 'custom':
      return t('Custom');
    case 'readonly':
      return t('Read-only');
    default: {
      const _exhaustive: never = filter;
      return _exhaustive;
    }
  }
}

function useAgentTypeFormState({
  entry,
  defaults,
}: {
  entry: AgentTypeEntry | null;
  defaults?: Omit<AgentTypeEntry, 'id'>;
}) {
  const addAgentType = useSettingsStore((state) => state.addAgentType);
  const updateAgentType = useSettingsStore((state) => state.updateAgentType);

  const seed = entry ?? defaults;
  const initialMode = resolveAgentTypeModelMode(seed);
  const initialThinking = thinkingChoiceOf(seed);

  const [modelMode, setModelMode] = React.useState<AgentTypeModelMode>(initialMode);
  const [thinking, setThinking] = React.useState<ThinkingChoice>(initialThinking);
  const [name, setName] = React.useState(seed?.name ?? '');
  const [description, setDescription] = React.useState(seed?.description ?? '');
  const [systemPrompt, setSystemPrompt] = React.useState(seed?.systemPrompt ?? '');
  const [providerId, setProviderId] = React.useState(seed?.providerId ?? '');
  const [modelId, setModelId] = React.useState(seed?.modelId ?? '');
  const [tools, setTools] = React.useState<'all' | 'readonly'>(seed?.tools ?? 'all');
  const [skillIds, setSkillIds] = React.useState<string[]>(seed?.skillIds ?? []);
  const [mcpServerIds, setMcpServerIds] = React.useState<string[]>(seed?.mcpServerIds ?? []);

  const pickerThinkingLevel = thinking !== 'inherit' && thinking !== 'off' ? thinking : 'medium';
  const pickerCapabilityOverrides = pickModelCapabilityOverrides({
    reasoning: thinking === 'off' ? 'off' : thinking === 'inherit' ? undefined : 'on',
    thinkingLevel: thinking === 'inherit' || thinking === 'off' ? undefined : thinking,
  });

  const nameAllowed = isCustomAgentTypeNameAllowed(name);
  const isSaveDisabled = !nameAllowed || (modelMode === 'fixed' && (!providerId || !modelId));
  const isOverridingBuiltin = Boolean(slugify(name)) && isBuiltinName(slugify(name));

  const isDirty =
    entry === null ||
    name !== entry.name ||
    description !== entry.description ||
    systemPrompt !== entry.systemPrompt ||
    modelMode !== resolveAgentTypeModelMode(entry) ||
    (modelMode !== 'agent_pick' && thinking !== thinkingChoiceOf(entry)) ||
    (modelMode === 'fixed' &&
      (providerId !== (entry.providerId ?? '') || modelId !== (entry.modelId ?? ''))) ||
    tools !== entry.tools ||
    !sameStringList(skillIds, entry.skillIds ?? []) ||
    !sameStringList(mcpServerIds, entry.mcpServerIds ?? []);

  const save = (onSaved?: (savedId: string | null) => void): boolean => {
    const slug = slugify(name);
    if (!isCustomAgentTypeNameAllowed(name)) return false;
    if (modelMode === 'fixed' && (!providerId || !modelId)) return false;
    const payload = {
      name: slug,
      description,
      systemPrompt,
      tools,
      modelMode,
      skillIds,
      mcpServerIds,
      ...(modelMode === 'fixed' && providerId && modelId ? { providerId, modelId } : {}),
      ...thinkingChoiceToFields(modelMode !== 'agent_pick' ? thinking : 'inherit'),
    };
    if (entry) {
      updateAgentType(entry.id, payload);
      setName(slug);
      if (modelMode === 'agent_pick') setThinking('inherit');
      onSaved?.(entry.id);
    } else {
      const created = addAgentType(payload);
      onSaved?.(created?.id ?? null);
    }
    return true;
  };

  return {
    name,
    setName,
    description,
    setDescription,
    systemPrompt,
    setSystemPrompt,
    modelMode,
    setModelMode,
    thinking,
    setThinking,
    providerId,
    setProviderId,
    modelId,
    setModelId,
    tools,
    setTools,
    skillIds,
    setSkillIds,
    mcpServerIds,
    setMcpServerIds,
    pickerThinkingLevel,
    pickerCapabilityOverrides,
    nameAllowed,
    isSaveDisabled,
    isOverridingBuiltin,
    isDirty,
    save,
  };
}

export function AgentTypesSettings({
  onOpenSubagentModels,
}: {
  onOpenSubagentModels?: () => void;
} = {}) {
  const { t } = useI18n();
  const agentTypes = useSettingsStore((state) => state.agentTypes);
  const removeAgentType = useSettingsStore((state) => state.removeAgentType);
  const disabledBuiltins = useSettingsStore((state) => state.disabledBuiltinAgentTypes);
  const toggleBuiltin = useSettingsStore((state) => state.toggleBuiltinAgentType);
  const subagentModelsEnabled = useSettingsStore((state) => state.subagentModelsEnabled);
  const subagentModels = useSettingsStore((state) => state.subagentModels);
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const providers = useMaterializedProviders();
  const hasSubagentModels = subagentModelsEnabled && subagentModels.length > 0;

  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState<AgentTypeFilter>('all');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [createDefaults, setCreateDefaults] = React.useState<
    Omit<AgentTypeEntry, 'id'> | undefined
  >(undefined);
  const [createNonce, setCreateNonce] = React.useState(0);
  const [discardNonce, setDiscardNonce] = React.useState(0);
  const [activeTab, setActiveTab] = React.useState<AgentTypeEditorTab>('general');
  const [mobileDetail, setMobileDetail] = React.useState(false);
  const [pendingRemove, setPendingRemove] = React.useState<{
    entry: AgentTypeEntry;
    overridesBuiltin: boolean;
  } | null>(null);

  const [unsaved, setUnsaved] = React.useState<UnsavedEditorTarget | null>(null);
  const leaveMessage = unsaved
    ? t('Your edits to this agent type have not been saved. Discard them?')
    : null;
  useSettingsLeaveGuard(leaveMessage);
  const { confirmLeave, leaveDialog } = useConfirmLeave();
  const reportDirty = React.useCallback((target: UnsavedEditorTarget | null) => {
    setUnsaved(target);
  }, []);

  const allItems = React.useMemo(() => buildAgentTypeList(agentTypes), [agentTypes]);
  const counts = React.useMemo(() => countAgentTypeFilters(allItems), [allItems]);
  const filteredItems = React.useMemo(
    () => filterAgentTypeList(allItems, query, filter),
    [allItems, query, filter]
  );
  const grouped = React.useMemo(() => groupAgentTypeList(filteredItems), [filteredItems]);

  const pinnedUnsavedItem =
    !creating && unsaved?.kind === 'custom'
      ? allItems.find((item) => item.id === unsaved.id)
      : undefined;
  const resolvedSelectedId =
    pinnedUnsavedItem?.id ?? resolveSelectedAgentTypeId(filteredItems, selectedId);
  const selectedItem =
    pinnedUnsavedItem ?? filteredItems.find((item) => item.id === resolvedSelectedId) ?? null;

  const inspectorView = resolveAgentTypeInspectorView({
    creating,
    createDefaults,
    selectedItem,
    tab: activeTab,
  });

  const mobileShowDetail = mobileDetail || creating;

  const startCreate = (defaults?: Omit<AgentTypeEntry, 'id'>) => {
    setCreateDefaults(defaults);
    setCreateNonce((value) => value + 1);
    setCreating(true);
    setActiveTab('general');
    setMobileDetail(true);
  };

  const selectItem = (id: string) => {
    setCreating(false);
    setCreateDefaults(undefined);
    setSelectedId(id);
    setMobileDetail(true);
  };

  const leaveEditor = (action: () => void) => {
    confirmLeave(leaveMessage, () => {
      setUnsaved(null);
      action();
    });
  };

  const requestSelect = (id: string) => {
    if (!creating && id === resolvedSelectedId) selectItem(id);
    else leaveEditor(() => selectItem(id));
  };

  const applyFilter = (next: { query?: string; filter?: AgentTypeFilter }) => {
    const nextQuery = next.query ?? query;
    const nextFilter = next.filter ?? filter;
    setQuery(nextQuery);
    setFilter(nextFilter);
    if (!creating && unsaved?.kind !== 'custom') {
      setSelectedId(
        resolveSelectedAgentTypeId(
          filterAgentTypeList(allItems, nextQuery, nextFilter),
          resolvedSelectedId
        )
      );
    }
  };

  const handleMobileBack = () => {
    if (!creating) {
      setMobileDetail(false);
      return;
    }
    leaveEditor(() => {
      setCreating(false);
      setCreateDefaults(undefined);
      setMobileDetail(false);
    });
  };

  const renderInspector = () => {
    if (inspectorView === null) {
      return (
        <div className="flex flex-1 items-center justify-center p-8">
          <SettingsEmptyState
            icon={Bot}
            title={
              query.trim() || filter !== 'all'
                ? t('No results')
                : t('Select an agent type to inspect')
            }
            actions={
              query.trim() || filter !== 'all' ? (
                <SettingsButton
                  variant="ghost"
                  onClick={() => applyFilter({ query: '', filter: 'all' })}
                >
                  {t('Clear filter')}
                </SettingsButton>
              ) : undefined
            }
          />
        </div>
      );
    }

    switch (inspectorView.kind) {
      case 'general':
        return <GeneralAgentTypeInspector onMobileBack={handleMobileBack} />;
      case 'builtin':
        return (
          <BuiltinAgentTypeInspector
            key={inspectorView.builtin.name}
            builtin={inspectorView.builtin}
            enabled={!disabledBuiltins.includes(inspectorView.builtin.name)}
            hasSubagentModels={hasSubagentModels}
            onToggleEnabled={(checked) => toggleBuiltin(inspectorView.builtin.name, checked)}
            onCustomize={(builtin) => leaveEditor(() => startCreate(builtin))}
            onMobileBack={handleMobileBack}
          />
        );
      case 'create':
        return (
          <AgentTypeInlineEditor
            key={`create:${createNonce}`}
            entry={null}
            defaults={inspectorView.defaults}
            overridesBuiltin={false}
            tab={inspectorView.tab}
            hasSubagentModels={hasSubagentModels}
            onTabChange={setActiveTab}
            onDirtyChange={reportDirty}
            onSaved={(createdId) => {
              setCreating(false);
              setCreateDefaults(undefined);
              setUnsaved(null);
              if (createdId) {
                setQuery('');
                setFilter('all');
                setSelectedId(createdId);
              }
            }}
            onDiscard={() => {
              setCreating(false);
              setCreateDefaults(undefined);
              setUnsaved(null);
              setMobileDetail(false);
            }}
            onRequestDelete={() => {}}
            onRequestRestore={() => {}}
            onMobileBack={handleMobileBack}
          />
        );
      case 'custom':
        return (
          <AgentTypeInlineEditor
            key={`custom:${inspectorView.entry.id}:${discardNonce}`}
            entry={inspectorView.entry}
            overridesBuiltin={inspectorView.overridesBuiltin}
            tab={inspectorView.tab}
            hasSubagentModels={hasSubagentModels}
            onTabChange={setActiveTab}
            onDirtyChange={reportDirty}
            onSaved={() => {}}
            onDiscard={() => {
              setUnsaved(null);
              setDiscardNonce((value) => value + 1);
            }}
            onRequestDelete={(entry) => setPendingRemove({ entry, overridesBuiltin: false })}
            onRequestRestore={(entry) => setPendingRemove({ entry, overridesBuiltin: true })}
            onMobileBack={handleMobileBack}
          />
        );
      default: {
        const _exhaustive: never = inspectorView;
        return _exhaustive;
      }
    }
  };

  return (
    <SettingsPage
      fullBleed
      rowId="agents.root"
      title={t('Agent types')}
      badge={
        <>
          <NewSessionBadge />
          <span className="font-normal text-muted-foreground text-xs tabular-nums">
            {t('Built-in {{builtin}} · Custom {{custom}}', {
              builtin: counts.builtin,
              custom: counts.custom,
            })}
          </span>
        </>
      }
      description={t(
        'Custom subagent presets: system prompt, model and toolset. The agent picks one via the agent_type parameter.'
      )}
      actions={
        <SettingsButton variant="default" onClick={() => leaveEditor(() => startCreate())}>
          <Plus className="size-3.5" />
          {t('New agent type')}
        </SettingsButton>
      }
    >
      {!hasSubagentModels && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-amber-500/20 border-b bg-amber-500/8 px-6 py-2 text-[12px] text-amber-800 max-sm:px-4 dark:text-amber-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-3.5 shrink-0" />
            <span>{t('Subagent models not configured warning')}</span>
          </div>
          {onOpenSubagentModels && (
            <button
              type="button"
              onClick={onOpenSubagentModels}
              className="shrink-0 font-medium underline underline-offset-4 transition-opacity hover:opacity-80"
            >
              {t('Configure in Model Center')}
            </button>
          )}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[296px_minmax(0,1fr)] md:overflow-hidden xl:grid-cols-[316px_minmax(0,1fr)]">
        <div
          className={cn(
            'flex min-h-0 flex-col bg-muted/20 md:border-border/60 md:border-r',
            mobileShowDetail && 'max-md:hidden'
          )}
        >
          <div className="shrink-0 space-y-2.5 border-border/50 border-b px-3 py-2.5">
            <SettingsSearch
              value={query}
              onValueChange={(value) => applyFilter({ query: value })}
              placeholder={t('Filter agent types...')}
            />
            <nav aria-label={t('Agent types')} className="flex flex-wrap items-center gap-1">
              {AGENT_TYPE_FILTERS.map((item) => {
                const isActive = filter === item;
                return (
                  <button
                    key={item}
                    type="button"
                    data-agent-filter={item}
                    aria-pressed={isActive}
                    onClick={() => applyFilter({ filter: item })}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-5 transition-colors duration-150',
                      isActive
                        ? 'bg-accent font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                    )}
                  >
                    <span className="whitespace-nowrap">{filterLabel(item, t)}</span>
                    <span className="text-[10px] tabular-nums opacity-65">{counts[item]}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 py-2.5">
            {filteredItems.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
                <p className="text-[12px] text-muted-foreground">{t('No results')}</p>
                {(query.trim() || filter !== 'all') && (
                  <SettingsButton
                    size="xs"
                    variant="ghost"
                    onClick={() => applyFilter({ query: '', filter: 'all' })}
                  >
                    {t('Clear filter')}
                  </SettingsButton>
                )}
              </div>
            ) : (
              <>
                {grouped.builtin.length > 0 && (
                  <div>
                    <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                      {t('Built-in')}
                    </p>
                    <div className="space-y-0.5">
                      {grouped.builtin.map((item) => (
                        <AgentTypeMasterRow
                          key={item.id}
                          item={item}
                          selected={!creating && resolvedSelectedId === item.id}
                          disabled={
                            item.kind === 'builtin' && disabledBuiltins.includes(item.builtin.name)
                          }
                          providers={providers}
                          virtualModels={virtualModels}
                          hasSubagentModels={hasSubagentModels}
                          onSelect={() => requestSelect(item.id)}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {grouped.custom.length > 0 && (
                  <div>
                    <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                      {t('Custom')}
                    </p>
                    <div className="space-y-0.5">
                      {grouped.custom.map((item) => (
                        <AgentTypeMasterRow
                          key={item.id}
                          item={item}
                          selected={!creating && resolvedSelectedId === item.id}
                          disabled={false}
                          providers={providers}
                          virtualModels={virtualModels}
                          hasSubagentModels={hasSubagentModels}
                          onSelect={() => requestSelect(item.id)}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="shrink-0 border-border/50 border-t bg-muted/15 px-0.5">
            <MaxActiveCoworkersRow />
          </div>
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

      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={pendingRemove?.overridesBuiltin ? t('Restore built-in?') : t('Delete agent type?')}
        description={
          pendingRemove
            ? pendingRemove.overridesBuiltin
              ? t('This discards customizations to "{{name}}".', {
                  name: pendingRemove.entry.name,
                })
              : t('This permanently deletes the "{{name}}" agent type.', {
                  name: pendingRemove.entry.name,
                })
            : undefined
        }
        confirmLabel={pendingRemove?.overridesBuiltin ? t('Restore built-in') : t('Delete')}
        onConfirm={() => {
          if (!pendingRemove) return;
          const { entry, overridesBuiltin } = pendingRemove;
          removeAgentType(entry.id);
          setUnsaved(null);
          if (overridesBuiltin) {
            const restoredName = entry.name.trim().toLowerCase();
            const restoredBuiltin = BUILTIN_AGENT_TYPES.find((type) => type.name === restoredName);
            setQuery('');
            if (
              filter === 'custom' ||
              (filter === 'readonly' && restoredBuiltin?.tools !== 'readonly')
            ) {
              setFilter('all');
            }
            setSelectedId(builtinAgentTypeId(restoredName));
          }
          setPendingRemove(null);
        }}
      />
      {leaveDialog}
    </SettingsPage>
  );
}

function AgentTypeMasterRow({
  item,
  selected,
  disabled,
  providers,
  virtualModels,
  hasSubagentModels,
  onSelect,
}: {
  item: AgentTypeListItem;
  selected: boolean;
  disabled: boolean;
  providers: readonly ModelProvider[];
  virtualModels: readonly VirtualModelEntry[];
  hasSubagentModels: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();

  let title: string;
  let subtitle: string;
  let showBuiltinBadge = false;
  let showOverrideBadge = false;
  let showReadonlyBadge = false;
  let showStatusDot = false;

  switch (item.kind) {
    case 'general':
      title = 'general';
      subtitle = t('Follows the conversation model, full toolset');
      showBuiltinBadge = true;
      break;
    case 'builtin':
      title = item.builtin.name;
      subtitle = item.builtin.description;
      showReadonlyBadge = item.builtin.tools === 'readonly';
      showStatusDot = true;
      break;
    case 'custom': {
      title = item.entry.name;
      const { modeLabel, thinkingChoice } = describeAgentTypeMode({
        entry: item.entry,
        providers,
        virtualModels,
        hasSubagentModels,
        t,
      });
      subtitle = `${modeLabel}${formatThinkingSuffix(thinkingChoice, t)}`;
      showOverrideBadge = item.overridesBuiltin;
      showReadonlyBadge = item.entry.tools === 'readonly';
      break;
    }
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }

  return (
    <button
      type="button"
      data-agent-type-id={item.id}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
        selected ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
      )}
    >
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
          disabled
            ? 'text-muted-foreground/60'
            : selected
              ? 'text-foreground'
              : 'text-muted-foreground'
        )}
      >
        <Bot className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              'truncate font-medium font-mono text-[13px] leading-4',
              disabled && 'text-muted-foreground line-through'
            )}
          >
            {title}
          </span>
          {showBuiltinBadge && (
            <Badge variant="secondary" className="shrink-0 font-normal text-[10px]">
              {t('Built-in')}
            </Badge>
          )}
          {showOverrideBadge && (
            <Badge variant="secondary" className="shrink-0 font-normal text-[10px]">
              {t('Overrides built-in')}
            </Badge>
          )}
          {showReadonlyBadge && (
            <Badge variant="outline" className="shrink-0 font-normal text-[10px]">
              {t('Read-only')}
            </Badge>
          )}
        </span>
        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
          {subtitle}
        </span>
      </span>
      {showStatusDot && (
        <span
          aria-hidden="true"
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            disabled ? 'bg-muted-foreground/35' : 'bg-emerald-500'
          )}
        />
      )}
    </button>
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

function MetadataTable({ rows }: { rows: readonly [string, React.ReactNode][] }) {
  return (
    <dl className="divide-y divide-border/50 rounded-xl bg-muted/25 px-4">
      {rows.map(([label, value]) => (
        <div
          key={label}
          className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-baseline sm:gap-4"
        >
          <dt className="text-[12px] text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words text-[13px] text-foreground/90">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function GeneralAgentTypeInspector({ onMobileBack }: { onMobileBack: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MobileBackBar onBack={onMobileBack} />
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
              <Bot className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-mono font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                  general
                </h2>
                <Badge variant="secondary" className="shrink-0 font-normal text-[11px]">
                  {t('Built-in')}
                </Badge>
              </div>
              <p className="mt-1 text-[13px] text-muted-foreground leading-relaxed">
                {t('Follows the conversation model, full toolset')}
              </p>
            </div>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-6">
          <MetadataTable
            rows={[
              [
                t('Invocation'),
                <code key="invocation" className="font-mono text-[12px]">
                  agent_type=&quot;general&quot;
                </code>,
              ],
              [t('Model policy'), t('Follows the conversation model')],
              [t('Toolset'), t('All tools (bash/edit/write)')],
              [t('Editability'), t('Cannot be modified or disabled')],
            ]}
          />
        </div>
      </div>
    </div>
  );
}

function BuiltinAgentTypeInspector({
  builtin,
  enabled,
  hasSubagentModels,
  onToggleEnabled,
  onCustomize,
  onMobileBack,
}: {
  builtin: Omit<AgentTypeEntry, 'id'>;
  enabled: boolean;
  hasSubagentModels: boolean;
  onToggleEnabled: (checked: boolean) => void;
  onCustomize: (builtin: Omit<AgentTypeEntry, 'id'>) => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const [promptCopied, setPromptCopied] = React.useState(false);

  React.useEffect(() => {
    if (!promptCopied) return;
    const timer = setTimeout(() => setPromptCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [promptCopied]);

  const handleCopyPrompt = () => {
    void copyText(builtin.systemPrompt).then((ok) => {
      if (ok) {
        setPromptCopied(true);
        addToast({ type: 'success', title: t('Copied') });
      } else {
        addToast({ type: 'error', title: t('Copy failed') });
      }
    });
  };

  const rows: [string, React.ReactNode][] = [
    [
      t('Invocation'),
      <code key="invocation" className="font-mono text-[12px]">
        {`agent_type="${builtin.name}"`}
      </code>,
    ],
    [
      t('Model policy'),
      hasSubagentModels
        ? t('Picked by main agent')
        : `${t('Picked by main agent')} (${t('Follows the conversation model')})`,
    ],
    [
      t('Toolset'),
      builtin.tools === 'readonly'
        ? t('Read-only (read/grep/find/ls + bound MCP)')
        : t('All tools (bash/edit/write)'),
    ],
  ];
  if (builtin.writeScope && builtin.writeScope.length > 0) {
    rows.push([
      t('Write scope'),
      <span key="write-scope" className="font-mono text-[12px]">
        {builtin.writeScope.join(', ')}
      </span>,
    ]);
  }
  rows.push([t('Status'), enabled ? t('Enabled') : t('Disabled')]);
  rows.push([t('Editability'), t('Built-in (override with a custom type to customize)')]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MobileBackBar onBack={onMobileBack} />
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div
              className={cn(
                'flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                enabled ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              <Bot className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  className={cn(
                    'truncate font-mono font-semibold text-[17px] leading-6 tracking-[-0.015em]',
                    !enabled && 'text-muted-foreground line-through'
                  )}
                >
                  {builtin.name}
                </h2>
                <Badge variant="secondary" className="shrink-0 font-normal text-[11px]">
                  {t('Built-in')}
                </Badge>
                {builtin.tools === 'readonly' && (
                  <Badge variant="outline" className="shrink-0 font-normal text-[11px]">
                    {t('Read-only')}
                  </Badge>
                )}
              </div>
              <p className="mt-1 text-[13px] text-muted-foreground leading-relaxed">
                {builtin.description}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <SettingsButton size="sm" variant="outline" onClick={() => onCustomize(builtin)}>
              <Pencil className="size-3.5" />
              {t('Customize override')}
            </SettingsButton>
            <div className="mx-0.5 h-5 w-px bg-border/70" />
            <SettingsSwitch checked={enabled} onCheckedChange={onToggleEnabled} />
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-6">
          <MetadataTable rows={rows} />

          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                {t('Built-in system prompt')}
              </h3>
              <SettingsButton size="xs" variant="ghost" onClick={handleCopyPrompt}>
                {promptCopied ? (
                  <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="size-3.5" />
                )}
                {promptCopied ? t('Copied') : t('Copy')}
              </SettingsButton>
            </div>
            <pre className="select-text whitespace-pre-wrap break-words rounded-xl bg-muted/25 p-4 font-mono text-[12px] text-foreground/90 leading-relaxed">
              {builtin.systemPrompt}
            </pre>
          </section>
        </div>
      </div>
    </div>
  );
}

function AgentTypeInlineEditor({
  entry,
  defaults,
  overridesBuiltin,
  tab,
  hasSubagentModels,
  onTabChange,
  onDirtyChange,
  onSaved,
  onDiscard,
  onRequestDelete,
  onRequestRestore,
  onMobileBack,
}: {
  entry: AgentTypeEntry | null;
  defaults?: Omit<AgentTypeEntry, 'id'>;
  overridesBuiltin: boolean;
  tab: AgentTypeEditorTab;
  hasSubagentModels: boolean;
  onTabChange: (tab: AgentTypeEditorTab) => void;
  onDirtyChange: (target: UnsavedEditorTarget | null) => void;
  onSaved: (savedId: string | null) => void;
  onDiscard: () => void;
  onRequestDelete: (entry: AgentTypeEntry) => void;
  onRequestRestore: (entry: AgentTypeEntry) => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const candidates = useUsableProviders();
  const providers = useMaterializedProviders();
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const skills = useSettingsStore((state) => state.skills);
  const mcpServers = useSettingsStore((state) => state.mcpServers);

  const form = useAgentTypeFormState({ entry, defaults });
  const isCreating = entry === null;
  const entryId = entry?.id ?? null;

  React.useEffect(() => {
    if (!form.isDirty) {
      onDirtyChange(null);
      return;
    }
    onDirtyChange(entryId === null ? { kind: 'create' } : { kind: 'custom', id: entryId });
    return () => onDirtyChange(null);
  }, [entryId, form.isDirty, onDirtyChange]);

  const { modeLabel, thinkingChoice } = describeAgentTypeMode({
    entry: {
      modelMode: form.modelMode,
      providerId: form.providerId,
      modelId: form.modelId,
      ...thinkingChoiceToFields(form.modelMode !== 'agent_pick' ? form.thinking : 'inherit'),
    },
    providers,
    virtualModels,
    hasSubagentModels,
    t,
  });

  const thinkingSelectItems = buildThinkingSelectItems(t);

  const modelModeOptions: readonly {
    value: AgentTypeModelMode;
    label: string;
    hint?: string;
  }[] = [
    {
      value: 'agent_pick',
      label: t('Must be picked by main agent'),
      hint: !hasSubagentModels ? t('Follows the conversation model') : undefined,
    },
    { value: 'follow', label: t('Follow conversation') },
    { value: 'fixed', label: t('Fixed model') },
  ];

  const toolsetOptions: readonly { value: 'all' | 'readonly'; label: string }[] = [
    { value: 'all', label: t('All tools (bash/edit/write)') },
    { value: 'readonly', label: t('Read-only (read/grep/find/ls + bound MCP)') },
  ];

  const boundCount = form.skillIds.length + form.mcpServerIds.length;
  const saveDisabled = form.isSaveDisabled || (!isCreating && !form.isDirty);

  const tabMeta = (item: AgentTypeEditorTab): { label: string; badge?: string } => {
    switch (item) {
      case 'general':
        return { label: t('Basics & model') };
      case 'prompt':
        return {
          label: t('System prompt'),
          badge: t('{{count}} chars', { count: form.systemPrompt.length }),
        };
      case 'abilities':
        return {
          label: t('Skills & MCP'),
          badge: String(boundCount),
        };
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MobileBackBar onBack={onMobileBack} />

      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
              <Bot className="size-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  size="sm"
                  aria-label={t('Name (slug)')}
                  value={form.name}
                  placeholder="scout"
                  className="max-w-xs font-medium font-mono"
                  onChange={(event) => form.setName(event.target.value)}
                />
                {form.isOverridingBuiltin && (
                  <Badge variant="secondary" className="shrink-0 font-normal text-[11px]">
                    {t('Overrides built-in')}
                  </Badge>
                )}
                {isCreating && !form.isOverridingBuiltin && (
                  <Badge variant="outline" className="shrink-0 font-normal text-[11px]">
                    {t('New agent type')}
                  </Badge>
                )}
                {form.tools === 'readonly' && (
                  <Badge variant="outline" className="shrink-0 font-normal text-[11px]">
                    {t('Read-only')}
                  </Badge>
                )}
              </div>
              {!form.nameAllowed && form.name.trim() && (
                <p role="alert" className="text-[12px] text-destructive">
                  {t('This Agent name is reserved')}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground">
                <span className="truncate">
                  {modeLabel}
                  {formatThinkingSuffix(thinkingChoice, t)}
                </span>
                <span className="tabular-nums opacity-80">
                  ·{' '}
                  {t('{{n}} skills · {{m}} MCP', {
                    n: form.skillIds.length,
                    m: form.mcpServerIds.length,
                  })}
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {entry && overridesBuiltin && (
              <SettingsButton size="sm" variant="ghost" onClick={() => onRequestRestore(entry)}>
                <RotateCcw className="size-3.5" />
                {t('Restore built-in')}
              </SettingsButton>
            )}
            {(isCreating || form.isDirty) && (
              <SettingsButton size="sm" variant="ghost" onClick={onDiscard}>
                {t('Discard')}
              </SettingsButton>
            )}
            <SettingsButton
              size="sm"
              variant="default"
              disabled={saveDisabled}
              onClick={() => form.save(onSaved)}
            >
              {isCreating ? t('Create type') : t('Save changes')}
            </SettingsButton>
            {entry && !overridesBuiltin && (
              <>
                <div className="mx-0.5 h-5 w-px bg-border/70" />
                <SettingsButton
                  size="icon"
                  variant="ghost"
                  aria-label={t('Delete')}
                  title={t('Delete')}
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => onRequestDelete(entry)}
                >
                  <Trash2 className="size-4" />
                </SettingsButton>
              </>
            )}
          </div>
        </div>
      </div>

      <div
        role="tablist"
        aria-label={form.name.trim() || t('Agent types')}
        className="flex shrink-0 items-center gap-5 overflow-x-auto border-border/60 border-b px-7 max-sm:px-4"
      >
        {AGENT_TYPE_EDITOR_TABS.map((item) => {
          const active = tab === item;
          const meta = tabMeta(item);
          return (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={active}
              data-agent-tab={item}
              onClick={() => onTabChange(item)}
              className={cn(
                '-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 py-2.5 text-[13px] transition-colors duration-150',
                active
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              <span>{meta.label}</span>
              {meta.badge !== undefined && (
                <span className="rounded-full bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums leading-none">
                  {meta.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        {tab === 'general' && (
          <div className="max-w-3xl space-y-6">
            <Field className="w-full">
              <FieldLabel>{t('Description (helps the agent pick this type)')}</FieldLabel>
              <Input
                size="sm"
                aria-label={t('Description (helps the agent pick this type)')}
                value={form.description}
                onChange={(event) => form.setDescription(event.target.value)}
                placeholder={t('Fast read-only recon, returns compressed findings')}
              />
            </Field>

            <Field className="w-full">
              <FieldLabel>{t('Model selection')}</FieldLabel>
              <div
                role="radiogroup"
                aria-label={t('Model selection')}
                className="grid w-full grid-cols-1 gap-2 sm:grid-cols-3"
              >
                {modelModeOptions.map((option) => {
                  const active = form.modelMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-model-mode={option.value}
                      onClick={() => form.setModelMode(option.value)}
                      className={cn(
                        'flex flex-col items-start gap-1 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150',
                        active
                          ? 'bg-accent/80 text-foreground ring-1 ring-foreground/15 ring-inset'
                          : 'bg-muted/25 text-muted-foreground hover:bg-muted/40 hover:text-foreground'
                      )}
                    >
                      <span className="font-medium text-[12.5px] text-foreground leading-4">
                        {option.label}
                      </span>
                      {option.hint && (
                        <span className="text-[11px] text-muted-foreground leading-4">
                          {option.hint}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </Field>

            {form.modelMode === 'fixed' && (
              <Field className="w-full">
                <FieldLabel>{t('Model')}</FieldLabel>
                <ModelPicker
                  providers={candidates}
                  virtualModels={virtualModels}
                  providerId={form.providerId}
                  modelId={form.modelId}
                  modelCapabilityOverrides={form.pickerCapabilityOverrides}
                  reasoningMode={
                    form.thinking === 'inherit' ? 'follow' : form.thinking === 'off' ? 'off' : 'on'
                  }
                  reasoningEnabled={form.thinking !== 'inherit' && form.thinking !== 'off'}
                  thinkingLevel={form.pickerThinkingLevel}
                  onReasoningModeChange={(mode, level) =>
                    form.setThinking(mode === 'follow' ? 'inherit' : mode === 'off' ? 'off' : level)
                  }
                  onSelect={(nextProviderId, nextModelId) => {
                    form.setProviderId(nextProviderId);
                    form.setModelId(nextModelId);
                  }}
                  onReasoningChange={(enabled) =>
                    form.setThinking(enabled ? form.pickerThinkingLevel : 'off')
                  }
                  onThinkingChange={(level) => form.setThinking(level)}
                  side="bottom"
                  triggerClassName={MODEL_PICKER_FORM_TRIGGER_CLASS}
                />
              </Field>
            )}

            {form.modelMode === 'follow' && (
              <Field className="w-full">
                <FieldLabel>{t('Thinking level')}</FieldLabel>
                <Select
                  items={thinkingSelectItems}
                  value={form.thinking}
                  onValueChange={(value) => {
                    const hit = thinkingSelectItems.find((item) => item.value === value);
                    if (hit) form.setThinking(hit.value);
                  }}
                >
                  <SelectTrigger size="sm" className="w-full max-w-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {thinkingSelectItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            )}

            <Field className="w-full">
              <FieldLabel>{t('Toolset')}</FieldLabel>
              <div
                role="radiogroup"
                aria-label={t('Toolset')}
                className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2"
              >
                {toolsetOptions.map((option) => {
                  const active = form.tools === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-toolset={option.value}
                      onClick={() => form.setTools(option.value)}
                      className={cn(
                        'flex flex-col items-start gap-1 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150',
                        active
                          ? 'bg-accent/80 text-foreground ring-1 ring-foreground/15 ring-inset'
                          : 'bg-muted/25 text-muted-foreground hover:bg-muted/40 hover:text-foreground'
                      )}
                    >
                      <span className="font-medium text-[12.5px] text-foreground leading-4">
                        {option.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Field>
          </div>
        )}

        {tab === 'prompt' && (
          <div className="max-w-3xl space-y-2.5">
            <Field className="w-full">
              <FieldLabel>{t('System prompt')}</FieldLabel>
              <Textarea
                aria-label={t('System prompt')}
                value={form.systemPrompt}
                spellCheck={false}
                onChange={(event) => form.setSystemPrompt(event.target.value)}
                className="w-full font-mono text-[12.5px] leading-relaxed [&_textarea]:min-h-[320px] [&_textarea]:resize-y"
                placeholder={t('You are a fast recon agent. Explore, never modify…')}
              />
            </Field>
          </div>
        )}

        {tab === 'abilities' && (
          <div className="max-w-3xl space-y-6">
            <AssetChecklist<SkillEntry>
              title={t('Skills')}
              emptyText={t('No skills yet')}
              placeholder={t('Filter skills...')}
              items={skills}
              selectedIds={form.skillIds}
              getName={(item) => item.name}
              getMeta={(item) => item.source}
              getDetail={(item) => item.description || item.path}
              onToggle={(item) => form.setSkillIds((list) => toggleListId(list, item.id))}
              onSetFiltered={(ids, selected) =>
                form.setSkillIds((list) => setFilteredIds(list, ids, selected))
              }
            />

            <AssetChecklist<McpServerEntry>
              title={t('MCP Servers')}
              emptyText={t('No MCP servers yet')}
              placeholder={t('Filter MCP servers...')}
              items={mcpServers}
              selectedIds={form.mcpServerIds}
              getName={(item) => item.name}
              getMeta={(item) => `${item.transport} · ${item.source}`}
              getDetail={(item) =>
                item.description ||
                item.url ||
                [item.command, ...(item.args ?? [])].filter(Boolean).join(' ')
              }
              onToggle={(item) => form.setMcpServerIds((list) => toggleListId(list, item.id))}
              onSetFiltered={(ids, selected) =>
                form.setMcpServerIds((list) => setFilteredIds(list, ids, selected))
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}

function AssetChecklist<T extends { id: string }>({
  title,
  emptyText,
  placeholder,
  items,
  selectedIds,
  getName,
  getMeta,
  getDetail,
  onToggle,
  onSetFiltered,
}: {
  title: string;
  emptyText: string;
  placeholder: string;
  items: readonly T[];
  selectedIds: readonly string[];
  getName: (item: T) => string;
  getMeta: (item: T) => string;
  getDetail?: (item: T) => string | undefined;
  onToggle: (item: T) => void;
  onSetFiltered: (ids: string[], selected: boolean) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState('');
  const listRef = useScrollChain<HTMLDivElement>();
  const filtered = items.filter((item) =>
    matchesFilter(query, [getName(item), getMeta(item), getDetail?.(item)])
  );
  const filteredIds = filtered.map((item) => item.id);
  const selectedInFiltered = filtered.filter((item) => selectedIds.includes(item.id)).length;
  const allFilteredSelected = filtered.length > 0 && selectedInFiltered === filtered.length;

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">{title}</h3>
        {selectedIds.length > 0 && (
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {t('{{count}} selected', { count: selectedIds.length })}
          </span>
        )}
      </div>
      <div className="overflow-hidden rounded-xl bg-muted/25">
        {items.length === 0 ? (
          <p className="px-4 py-3 text-[12px] text-muted-foreground">{emptyText}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 border-border/40 border-b px-3 py-2">
              <div className="min-w-0 flex-1">
                <SettingsSearch value={query} onValueChange={setQuery} placeholder={placeholder} />
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <SettingsButton
                  size="xs"
                  variant="ghost"
                  disabled={filtered.length === 0 || allFilteredSelected}
                  onClick={() => onSetFiltered(filteredIds, true)}
                >
                  {t('Select all')}
                </SettingsButton>
                <SettingsButton
                  size="xs"
                  variant="ghost"
                  disabled={filtered.length === 0 || selectedInFiltered === 0}
                  onClick={() => onSetFiltered(filteredIds, false)}
                >
                  {t('Deselect all')}
                </SettingsButton>
              </div>
            </div>
            <div
              ref={listRef}
              className="max-h-60 divide-y divide-border/40 overflow-y-auto px-2 py-1"
            >
              {filtered.length === 0 ? (
                <p className="px-2 py-4 text-center text-[12px] text-muted-foreground">
                  {t('No results')}
                </p>
              ) : (
                filtered.map((item) => {
                  const detail = getDetail?.(item);
                  return (
                    <label
                      key={item.id}
                      className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 transition-colors hover:bg-accent/40"
                    >
                      <Checkbox
                        className="mt-0.5 shrink-0"
                        checked={selectedIds.includes(item.id)}
                        onCheckedChange={() => onToggle(item)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-[13px] leading-4">
                            {getName(item)}
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {getMeta(item)}
                          </span>
                        </span>
                        {detail && (
                          <span className="mt-0.5 block truncate text-[12px] text-muted-foreground leading-4">
                            {detail}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

const MAX_ACTIVE_COWORKER_OPTIONS = Array.from(
  { length: MAX_MAX_ACTIVE_COWORKERS - MIN_MAX_ACTIVE_COWORKERS + 1 },
  (_, index) => MIN_MAX_ACTIVE_COWORKERS + index
);

function MaxActiveCoworkersRow() {
  const { t } = useI18n();
  const maxActiveCoworkers = useSettingsStore((state) => state.maxActiveCoworkers);
  const setMaxActiveCoworkers = useSettingsStore((state) => state.setMaxActiveCoworkers);
  return (
    <SettingsRow
      compact
      rowId="agents.maxActiveCoworkers"
      label={t('Max active coworkers')}
      description={t(
        'How many coworkers one conversation can keep at once. Existing ones stay if you lower the limit; hire more only after dismissing. Subagents are not counted.'
      )}
    >
      <SettingsSelect
        width="compact"
        value={String(maxActiveCoworkers)}
        options={MAX_ACTIVE_COWORKER_OPTIONS.map((value) => ({
          value: String(value),
          label: String(value),
        }))}
        onValueChange={(value) => setMaxActiveCoworkers(Number(value))}
      />
    </SettingsRow>
  );
}

/** 类型清单：内置可开关；自定义可增删改且保留名 fail-closed。 */
export function AgentTypeList({ hasSubagentModels = true }: { hasSubagentModels?: boolean }) {
  const { t } = useI18n();
  const agentTypes = useSettingsStore((state) => state.agentTypes);
  const removeAgentType = useSettingsStore((state) => state.removeAgentType);
  const disabledBuiltins = useSettingsStore((state) => state.disabledBuiltinAgentTypes);
  const toggleBuiltin = useSettingsStore((state) => state.toggleBuiltinAgentType);
  const providers = useMaterializedProviders();
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const [editing, setEditing] = React.useState<
    AgentTypeEntry | 'new' | { defaults: Omit<AgentTypeEntry, 'id'> } | null
  >(null);
  const [pendingRemove, setPendingRemove] = React.useState<AgentTypeEntry | null>(null);
  // 同名自定义覆盖内置：被覆盖的内置行隐藏（与 registry / 编码工具路径同口径），
  // 否则设置页会出现两个同名行，且内置行的开关看似有效实则已被顶替。
  const overriddenNames = React.useMemo(
    () => new Set(agentTypes.map((entry) => entry.name.trim().toLowerCase())),
    [agentTypes]
  );

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:px-3">
        <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            general
            <Badge variant="secondary">{t('Built-in')}</Badge>
          </p>
          <p className="text-muted-foreground text-xs">
            {t('Follows the conversation model, full toolset')}
          </p>
        </div>
      </div>

      {BUILTIN_AGENT_TYPES.filter((type) => !overriddenNames.has(type.name)).map((type) => (
        <div key={type.name} className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:px-3">
          <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
              {type.name}
              <Badge variant="secondary">{t('Built-in')}</Badge>
              {type.tools === 'readonly' && <Badge variant="outline">{t('Read-only')}</Badge>}
            </p>
            <p className="truncate text-xs text-muted-foreground">{type.description}</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground/80">
              {hasSubagentModels
                ? t('Picked by main agent')
                : `${t('Picked by main agent')} (${t('Follows the conversation model')})`}
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={() => setEditing({ defaults: type })}>
            <Pencil className="h-4 w-4" />
          </Button>
          <SettingsSwitch
            checked={!disabledBuiltins.includes(type.name)}
            onCheckedChange={(checked) => toggleBuiltin(type.name, checked)}
          />
        </div>
      ))}

      {agentTypes.map((entry) => {
        const { modeLabel, thinkingChoice } = describeAgentTypeMode({
          entry,
          providers,
          virtualModels,
          hasSubagentModels,
          t,
        });

        return (
          <div key={entry.id} className="flex flex-wrap items-center gap-2 px-4 py-3 max-sm:px-3">
            <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                <span className="max-w-full truncate">{entry.name}</span>
                {isBuiltinName(entry.name) && (
                  <Badge variant="secondary">{t('Overrides built-in')}</Badge>
                )}
                {entry.tools === 'readonly' && <Badge variant="outline">{t('Read-only')}</Badge>}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {modeLabel}
                {formatThinkingSuffix(thinkingChoice, t)}
                {entry.description ? ` · ${entry.description}` : ''}
              </p>
            </div>
            <Button variant="ghost" size="icon-sm" onClick={() => setEditing(entry)}>
              <Pencil className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('Delete')}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => setPendingRemove(entry)}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        );
      })}

      <div className="px-4 py-3 max-sm:px-3">
        <SettingsButton onClick={() => setEditing('new')}>
          <Plus className="h-4 w-4" />
          {t('New agent type')}
        </SettingsButton>
      </div>
      {editing && (
        <AgentTypeEditDialog
          entry={editing !== 'new' && 'id' in editing ? editing : null}
          defaults={editing !== 'new' && 'defaults' in editing ? editing.defaults : undefined}
          hasSubagentModels={hasSubagentModels}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={t('Delete agent type?')}
        description={
          pendingRemove
            ? t('This permanently deletes the "{{name}}" agent type.', {
                name: pendingRemove.name,
              })
            : undefined
        }
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (pendingRemove) removeAgentType(pendingRemove.id);
        }}
      />
    </>
  );
}

export function AgentTypeEditDialog({
  entry,
  defaults,
  hasSubagentModels = true,
  onClose,
}: {
  entry: AgentTypeEntry | null;
  /** 编辑内置时的预填内容（保存生成同名 custom 覆盖，内置行随之隐藏；删除 custom 后内置恢复） */
  defaults?: Omit<AgentTypeEntry, 'id'>;
  hasSubagentModels?: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const candidates = useUsableProviders();
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  const skills = useSettingsStore((state) => state.skills);
  const mcpServers = useSettingsStore((state) => state.mcpServers);
  const form = useAgentTypeFormState({ entry, defaults });
  const thinkingSelectItems = buildThinkingSelectItems(t);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg" disableNestedTransform>
        <DialogHeader>
          <DialogTitle>{entry ? t('Edit agent type') : t('New agent type')}</DialogTitle>
        </DialogHeader>
        <DialogPanel className="max-h-[60vh] space-y-4">
          <Field>
            <FieldLabel>{t('Name (slug)')}</FieldLabel>
            <Input
              value={form.name}
              onChange={(e) => form.setName(e.target.value)}
              placeholder="scout"
            />
            {!form.nameAllowed && form.name.trim() && (
              <p className="text-destructive text-xs">{t('This Agent name is reserved')}</p>
            )}
          </Field>
          <Field>
            <FieldLabel>{t('Description (helps the agent pick this type)')}</FieldLabel>
            <Input
              value={form.description}
              onChange={(e) => form.setDescription(e.target.value)}
              placeholder={t('Fast read-only recon, returns compressed findings')}
            />
          </Field>
          <Field>
            <FieldLabel>{t('System prompt')}</FieldLabel>
            <Textarea
              value={form.systemPrompt}
              onChange={(e) => form.setSystemPrompt(e.target.value)}
              rows={5}
              className="font-mono text-xs"
              placeholder={t('You are a fast recon agent. Explore, never modify…')}
            />
          </Field>
          <Field>
            <FieldLabel>{t('Model selection')}</FieldLabel>
            <Select
              items={[
                {
                  value: 'agent_pick',
                  label: `${t('Must be picked by main agent')}${
                    !hasSubagentModels ? ` (${t('Follows the conversation model')})` : ''
                  }`,
                },
                { value: 'follow', label: t('Follow conversation') },
                { value: 'fixed', label: t('Fixed model') },
              ]}
              value={form.modelMode}
              onValueChange={(value) => form.setModelMode(value as AgentTypeModelMode)}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup zIndex={Z_INDEX.DROPDOWN_IN_MODAL}>
                <SelectItem value="agent_pick">
                  {t('Must be picked by main agent')}
                  {!hasSubagentModels ? ` (${t('Follows the conversation model')})` : ''}
                </SelectItem>
                <SelectItem value="follow">{t('Follow conversation')}</SelectItem>
                <SelectItem value="fixed">{t('Fixed model')}</SelectItem>
              </SelectPopup>
            </Select>
          </Field>
          {form.modelMode === 'fixed' && (
            <Field>
              <FieldLabel>{t('Model')}</FieldLabel>
              <ModelPicker
                providers={candidates}
                virtualModels={virtualModels}
                providerId={form.providerId}
                modelId={form.modelId}
                modelCapabilityOverrides={form.pickerCapabilityOverrides}
                reasoningMode={
                  form.thinking === 'inherit' ? 'follow' : form.thinking === 'off' ? 'off' : 'on'
                }
                reasoningEnabled={form.thinking !== 'inherit' && form.thinking !== 'off'}
                thinkingLevel={form.pickerThinkingLevel}
                onReasoningModeChange={(mode, level) =>
                  form.setThinking(mode === 'follow' ? 'inherit' : mode === 'off' ? 'off' : level)
                }
                onSelect={(nextProviderId, nextModelId) => {
                  form.setProviderId(nextProviderId);
                  form.setModelId(nextModelId);
                }}
                onReasoningChange={(enabled) =>
                  form.setThinking(enabled ? form.pickerThinkingLevel : 'off')
                }
                onThinkingChange={(level) => form.setThinking(level)}
                side="bottom"
                triggerClassName={MODEL_PICKER_DIALOG_TRIGGER_CLASS}
                zIndex={Z_INDEX.DROPDOWN_IN_MODAL}
              />
            </Field>
          )}
          {form.modelMode === 'follow' && (
            <Field>
              <FieldLabel>{t('Thinking level')}</FieldLabel>
              <Select
                items={thinkingSelectItems}
                value={form.thinking}
                onValueChange={(value) => {
                  const hit = thinkingSelectItems.find((item) => item.value === value);
                  if (hit) form.setThinking(hit.value);
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup zIndex={Z_INDEX.DROPDOWN_IN_MODAL}>
                  {thinkingSelectItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
          )}
          <Field>
            <FieldLabel>{t('Toolset')}</FieldLabel>
            <Select
              items={[
                { value: 'all', label: t('All tools (bash/edit/write)') },
                { value: 'readonly', label: t('Read-only (read/grep/find/ls + bound MCP)') },
              ]}
              value={form.tools}
              onValueChange={(value) => form.setTools(value as 'all' | 'readonly')}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup zIndex={Z_INDEX.DROPDOWN_IN_MODAL}>
                <SelectItem value="all">{t('All tools (bash/edit/write)')}</SelectItem>
                <SelectItem value="readonly">
                  {t('Read-only (read/grep/find/ls + bound MCP)')}
                </SelectItem>
              </SelectPopup>
            </Select>
          </Field>
          <PickList
            title={t('Skills')}
            emptyText={t('No skills yet')}
            items={skills}
            getName={(s) => s.name}
            getSource={(s) => s.source}
            isChecked={(s) => form.skillIds.includes(s.id)}
            onToggle={(s) => form.setSkillIds((list) => toggleListId(list, s.id))}
            onSetFiltered={(ids, selected) =>
              form.setSkillIds((list) => setFilteredIds(list, ids, selected))
            }
            placeholder={t('Filter skills...')}
            renderDetail={(s) => (
              <DetailRows
                rows={[
                  [t('Source'), s.source],
                  [t('Path'), s.path],
                  [t('Description'), s.description],
                ]}
              />
            )}
          />
          <PickList
            title={t('MCP Servers')}
            emptyText={t('No MCP servers yet')}
            items={mcpServers}
            getName={(m) => m.name}
            getSource={(m) => m.source}
            isChecked={(m) => form.mcpServerIds.includes(m.id)}
            onToggle={(m) => form.setMcpServerIds((list) => toggleListId(list, m.id))}
            onSetFiltered={(ids, selected) =>
              form.setMcpServerIds((list) => setFilteredIds(list, ids, selected))
            }
            placeholder={t('Filter MCP servers...')}
            renderDetail={(m) => (
              <DetailRows
                rows={[
                  [t('Source'), m.source],
                  ['Transport', m.transport],
                  ['Command', [m.command, ...(m.args ?? [])].filter(Boolean).join(' ')],
                  ['URL', m.url],
                ]}
              />
            )}
          />
          <div className="h-2" />
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button onClick={() => form.save(() => onClose())} disabled={form.isSaveDisabled}>
            {t('Save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
