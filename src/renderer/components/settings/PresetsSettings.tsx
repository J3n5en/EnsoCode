import { presetOverlayIds } from '@shared/extensionPlugins/preset';
import type { PresetImportDraft } from '@shared/presetImport';
import {
  DEFAULT_PRESET_ID,
  type InstructionEntry,
  type McpServerEntry,
  type Preset,
  type SkillEntry,
} from '@shared/types';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Eye,
  Layers,
  Link2,
  Loader2,
  Plus,
  Puzzle,
  Trash2,
  X,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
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
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useScrollChain } from '@/hooks/useScrollChain';
import { type TFunction, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { type PluginPresetOption, useEnabledPluginPresets } from '@/plugins/usePluginPresets';
import { useSettingsStore } from '@/stores/settings';
import { SettingsButton, SettingsEmptyState, SettingsPage, SettingsSearch } from './kit';
import { ListFilterBar, matchesFilter } from './ListFilterBar';
import { NewSessionBadge } from './NewSessionBadge';
import {
  availablePresetEditorTabs,
  buildPresetList,
  filterPresetList,
  groupPresetList,
  type PresetEditorTab,
  type PresetListItem,
  resolvePresetInspectorView,
  resolveSelectedPresetId,
} from './presetsWorkspaceModel';
import { useConfirmLeave, useSettingsLeaveGuard } from './settingsLeaveGuard';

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

function usePresetFormState({
  preset,
  draft,
}: {
  preset: Preset | null;
  draft?: PresetImportDraft | null;
}) {
  const { t } = useI18n();
  const addPreset = useSettingsStore((state) => state.addPreset);
  const updatePreset = useSettingsStore((state) => state.updatePreset);

  const [name, setName] = React.useState(draft?.name ?? preset?.name ?? '');
  const [skillIds, setSkillIds] = React.useState<string[]>(preset?.skillIds ?? []);
  const [mcpServerIds, setMcpServerIds] = React.useState<string[]>(preset?.mcpServerIds ?? []);
  const [instructionId, setInstructionId] = React.useState<string | undefined>(
    preset?.instructionId
  );
  const [pluginPresetIds, setPluginPresetIds] = React.useState<string[]>(() =>
    presetOverlayIds(preset ?? undefined)
  );
  const [customPrompt, setCustomPrompt] = React.useState(
    Boolean(preset?.systemPromptId) || Boolean(draft?.role)
  );
  const [customTail, setCustomTail] = React.useState(
    Boolean(preset?.systemPromptTailId) || Boolean(draft?.tail)
  );
  const [customBoost, setCustomBoost] = React.useState(
    Boolean(preset?.boostPromptId) || Boolean(draft?.boost)
  );
  const [refusalRetry, setRefusalRetry] = React.useState(
    Boolean(preset?.refusalRetry) || Boolean(draft?.refusalRetry)
  );

  const prompt = useSystemPromptContent(preset?.systemPromptId, draft?.role);
  const tail = useStoredPrompt(preset?.systemPromptTailId, draft?.tail);
  const boost = useStoredPrompt(preset?.boostPromptId, draft?.boost);
  const retryPrompt = useStoredPrompt(preset?.refusalRetryPromptId, draft?.refusalRetryPrompt);

  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState('');

  const prompts = [prompt, tail, boost, retryPrompt];
  const promptsBusy = prompts.some((item) => item.loading);
  const promptsFailed = prompts.some((item) => Boolean(item.error));
  const hasValidationIssue =
    promptsBusy ||
    promptsFailed ||
    (customPrompt && (Boolean(prompt.selectionError) || !prompt.content.trim())) ||
    (customTail && !tail.content.trim()) ||
    (customBoost && !boost.content.trim()) ||
    (refusalRetry && !retryPrompt.content.trim());

  const initialOverlays = presetOverlayIds(preset ?? undefined);
  const isDirty =
    preset === null ||
    name !== preset.name ||
    !sameStringList(skillIds, preset.skillIds) ||
    !sameStringList(mcpServerIds, preset.mcpServerIds) ||
    instructionId !== preset.instructionId ||
    !sameStringList(pluginPresetIds, initialOverlays) ||
    customPrompt !== Boolean(preset.systemPromptId) ||
    (customPrompt &&
      !prompt.loading &&
      !prompt.error &&
      prompt.content !== prompt.originalContent) ||
    customTail !== Boolean(preset.systemPromptTailId) ||
    (customTail && !tail.loading && !tail.error && tail.content !== tail.originalContent) ||
    customBoost !== Boolean(preset.boostPromptId) ||
    (customBoost && !boost.loading && !boost.error && boost.content !== boost.originalContent) ||
    refusalRetry !== Boolean(preset.refusalRetry) ||
    (refusalRetry &&
      !retryPrompt.loading &&
      !retryPrompt.error &&
      retryPrompt.content !== retryPrompt.originalContent);

  const save = async (onSaved: (savedId: string | null) => void) => {
    if (
      saving ||
      promptsBusy ||
      promptsFailed ||
      (customPrompt && prompt.selectionError) ||
      preset?.id === DEFAULT_PRESET_ID
    ) {
      return;
    }
    setSaving(true);
    setSaveError('');
    try {
      const persist = async (
        enabled: boolean,
        content: string,
        existingId: string | undefined,
        original: string
      ) => {
        if (!enabled) return undefined;
        if (!content.trim()) throw new Error(t('System prompt cannot be empty'));
        if (existingId && content === original) return existingId;
        const id = crypto.randomUUID();
        const result = await window.electronAPI.presets.writeSystemPrompt(id, content);
        if (!result.ok) throw new Error(result.error || t('Failed to save system prompt'));
        return id;
      };
      const systemPromptId = await persist(
        customPrompt,
        prompt.content,
        preset?.systemPromptId,
        prompt.originalContent
      );
      const systemPromptTailId = await persist(
        customTail,
        tail.content,
        preset?.systemPromptTailId,
        tail.originalContent
      );
      const boostPromptId = await persist(
        customBoost,
        boost.content,
        preset?.boostPromptId,
        boost.originalContent
      );
      const refusalRetryPromptId = await persist(
        refusalRetry,
        retryPrompt.content,
        preset?.refusalRetryPromptId,
        retryPrompt.originalContent
      );
      const payload = {
        name: name.trim() || t('Untitled'),
        skillIds,
        mcpServerIds,
        instructionId,
        systemPromptId,
        systemPromptTailId,
        boostPromptId,
        refusalRetry: refusalRetry || undefined,
        refusalRetryPromptId,
        pluginPresetIds: pluginPresetIds.length > 0 ? pluginPresetIds : undefined,
        pluginPresetId: pluginPresetIds[0],
      };
      if (preset) {
        updatePreset(preset.id, payload);
        setName(payload.name);
        onSaved(preset.id);
      } else {
        const created = addPreset(payload);
        onSaved(created?.id ?? null);
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return {
    name,
    setName,
    skillIds,
    setSkillIds,
    mcpServerIds,
    setMcpServerIds,
    instructionId,
    setInstructionId,
    pluginPresetIds,
    setPluginPresetIds,
    customPrompt,
    setCustomPrompt,
    customTail,
    setCustomTail,
    customBoost,
    setCustomBoost,
    refusalRetry,
    setRefusalRetry,
    prompt,
    tail,
    boost,
    retryPrompt,
    saving,
    saveError,
    promptsBusy,
    promptsFailed,
    hasValidationIssue,
    isDirty,
    save,
  };
}

export function PresetsSettings() {
  const { t } = useI18n();
  const presets = useSettingsStore((state) => state.presets);
  const removePreset = useSettingsStore((state) => state.removePreset);
  const defaultPresetId = useSettingsStore((state) => state.defaultPresetId);
  const setDefaultPresetId = useSettingsStore((state) => state.setDefaultPresetId);
  const pluginPresets = useEnabledPluginPresets();

  const [query, setQuery] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<string | null>(DEFAULT_PRESET_ID);
  const [creating, setCreating] = React.useState(false);
  const [draft, setDraft] = React.useState<PresetImportDraft | null>(null);
  const [draftNonce, setDraftNonce] = React.useState(0);
  const [discardNonce, setDiscardNonce] = React.useState(0);
  const [activeTab, setActiveTab] = React.useState<PresetEditorTab>('capabilities');
  const [mobileDetail, setMobileDetail] = React.useState(false);

  const [importUrl, setImportUrl] = React.useState('');
  const [importing, setImporting] = React.useState(false);
  const [importError, setImportError] = React.useState('');
  const [pendingRemove, setPendingRemove] = React.useState<Preset | null>(null);
  /** 内联编辑器里有未保存改动的预设；presetId 为 null 表示新建草稿 */
  const [unsaved, setUnsaved] = React.useState<{ presetId: string | null } | null>(null);
  const leaveMessage = unsaved
    ? t('Your edits to this preset have not been saved. Discard them?')
    : null;
  useSettingsLeaveGuard(leaveMessage);
  const { confirmLeave, leaveDialog } = useConfirmLeave();
  const reportDirty = React.useCallback((presetId: string | null, dirty: boolean) => {
    setUnsaved(dirty ? { presetId } : null);
  }, []);

  const builtinLabel = t('Global');
  const allItems = React.useMemo(
    () => buildPresetList(presets, pluginPresets, builtinLabel),
    [presets, pluginPresets, builtinLabel]
  );
  const filteredItems = React.useMemo(() => filterPresetList(allItems, query), [allItems, query]);
  const grouped = React.useMemo(() => groupPresetList(filteredItems), [filteredItems]);
  // 正在编辑且没保存的预设被筛选掉时仍留在详情里，否则编辑器会被换掉、改动丢失
  const pinnedItem =
    !creating && unsaved?.presetId
      ? allItems.find((item) => item.id === unsaved.presetId)
      : undefined;
  const resolvedSelectedId = pinnedItem?.id ?? resolveSelectedPresetId(filteredItems, selectedId);
  const selectedItem =
    pinnedItem ?? filteredItems.find((item) => item.id === resolvedSelectedId) ?? null;

  const hasOverlaysTab =
    pluginPresets.length > 0 ||
    (!creating &&
      selectedItem?.kind === 'custom' &&
      presetOverlayIds(selectedItem.preset).length > 0);
  const inspectorView = resolvePresetInspectorView({
    creating,
    draft,
    selectedItem,
    tab: activeTab,
    hasOverlays: hasOverlaysTab,
  });

  const mobileShowDetail = mobileDetail || creating;

  const startCreate = (nextDraft: PresetImportDraft | null) => {
    setDraft(nextDraft);
    setDraftNonce((value) => value + 1);
    setCreating(true);
    setActiveTab('capabilities');
    setMobileDetail(true);
  };

  const selectPreset = (id: string) => {
    setCreating(false);
    setDraft(null);
    setSelectedId(id);
    setMobileDetail(true);
  };

  /** 换掉当前编辑器前，有未保存改动先确认 */
  const leaveEditor = (action: () => void) => {
    confirmLeave(leaveMessage, () => {
      setUnsaved(null);
      action();
    });
  };

  const requestSelect = (id: string) => {
    if (!creating && id === resolvedSelectedId) selectPreset(id);
    else leaveEditor(() => selectPreset(id));
  };

  const importFromUrl = async () => {
    const url = importUrl.trim();
    if (!url || importing) return;
    setImporting(true);
    setImportError('');
    try {
      const result = await window.electronAPI.presets.fetchImport(url);
      if (!result.ok) {
        setImportError(result.error);
        return;
      }
      leaveEditor(() => startCreate(result.draft));
      setImportUrl('');
    } finally {
      setImporting(false);
    }
  };

  const handleMobileBack = () => {
    if (!creating) {
      setMobileDetail(false);
      return;
    }
    leaveEditor(() => {
      setCreating(false);
      setDraft(null);
      setMobileDetail(false);
    });
  };

  const renderInspector = () => {
    if (inspectorView === null) {
      return (
        <div className="flex flex-1 items-center justify-center p-8">
          <SettingsEmptyState
            icon={Layers}
            title={query.trim() ? t('No results') : t('Select a preset to inspect')}
            actions={
              query.trim() ? (
                <SettingsButton variant="ghost" onClick={() => setQuery('')}>
                  {t('Clear filter')}
                </SettingsButton>
              ) : undefined
            }
          />
        </div>
      );
    }
    switch (inspectorView.kind) {
      case 'builtin':
        return (
          <BuiltinPresetInspector
            isDefault={defaultPresetId === DEFAULT_PRESET_ID}
            onSetDefault={() => setDefaultPresetId(DEFAULT_PRESET_ID)}
            onMobileBack={handleMobileBack}
          />
        );
      case 'plugin':
        return (
          <PluginPresetInspector
            preset={inspectorView.preset}
            isDefault={defaultPresetId === inspectorView.preset.id}
            onSetDefault={() => setDefaultPresetId(inspectorView.preset.id)}
            onMobileBack={handleMobileBack}
          />
        );
      case 'create':
        return (
          <CustomPresetInspector
            key={`create:${draftNonce}`}
            preset={null}
            draft={inspectorView.draft}
            tab={inspectorView.tab}
            pluginPresets={pluginPresets}
            isDefault={false}
            onTabChange={setActiveTab}
            onSetDefault={() => {}}
            onDirtyChange={reportDirty}
            onSaved={(createdId) => {
              setCreating(false);
              setDraft(null);
              if (createdId) {
                setQuery('');
                setSelectedId(createdId);
              }
            }}
            onDiscard={() => {
              setCreating(false);
              setDraft(null);
              setMobileDetail(false);
            }}
            onRequestDelete={() => {}}
            onMobileBack={handleMobileBack}
          />
        );
      case 'custom':
        return (
          <CustomPresetInspector
            key={`custom:${inspectorView.preset.id}:${discardNonce}`}
            preset={inspectorView.preset}
            draft={null}
            tab={inspectorView.tab}
            pluginPresets={pluginPresets}
            isDefault={defaultPresetId === inspectorView.preset.id}
            onTabChange={setActiveTab}
            onSetDefault={() => setDefaultPresetId(inspectorView.preset.id)}
            onDirtyChange={reportDirty}
            onSaved={() => {}}
            onDiscard={() => setDiscardNonce((value) => value + 1)}
            onRequestDelete={(target) => setPendingRemove(target)}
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
      rowId="presets.root"
      title={t('Presets')}
      badge={<NewSessionBadge />}
      description={t(
        'Role descriptions, skills, MCP servers and instruction files, chosen per conversation'
      )}
      actions={
        <>
          <div className="flex items-center gap-1.5">
            <InputGroup className="w-[200px] transition-[width] duration-150 focus-within:w-[268px] sm:w-[228px]">
              <InputGroupAddon>
                <Link2 className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                value={importUrl}
                disabled={importing}
                placeholder={t('https://example.com/preset.json')}
                onChange={(event) => setImportUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void importFromUrl();
                }}
              />
            </InputGroup>
            <SettingsButton
              disabled={importing || !importUrl.trim()}
              onClick={() => void importFromUrl()}
            >
              {importing ? <Spinner /> : t('Import URL')}
            </SettingsButton>
          </div>
          <div className="hidden h-4 w-px bg-border/60 sm:block" />
          <SettingsButton variant="default" onClick={() => leaveEditor(() => startCreate(null))}>
            <Plus className="size-3.5" />
            {t('New preset')}
          </SettingsButton>
        </>
      }
    >
      {importError && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-destructive/20 border-b bg-destructive/6 px-6 py-2 text-[12px] text-destructive max-sm:px-4"
        >
          <span>{importError}</span>
          <button
            type="button"
            aria-label={t('Close')}
            onClick={() => setImportError('')}
            className="text-destructive/70 transition-colors hover:text-destructive"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[296px_minmax(0,1fr)] md:overflow-hidden xl:grid-cols-[316px_minmax(0,1fr)]">
        <div
          className={cn(
            'flex min-h-0 flex-col bg-muted/20 md:border-border/60 md:border-r',
            mobileShowDetail && 'max-md:hidden'
          )}
        >
          <div className="shrink-0 border-border/50 border-b px-3 py-2.5">
            <SettingsSearch
              value={query}
              onValueChange={setQuery}
              placeholder={t('Filter presets...')}
            />
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 py-2.5">
            {filteredItems.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
                <p className="text-[12px] text-muted-foreground">{t('No results')}</p>
                {query.trim() && (
                  <SettingsButton size="xs" variant="ghost" onClick={() => setQuery('')}>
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
                        <PresetMasterRow
                          key={item.id}
                          item={item}
                          selected={!creating && resolvedSelectedId === item.id}
                          isDefault={defaultPresetId === item.id}
                          onSelect={() => requestSelect(item.id)}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {grouped.custom.length > 0 && (
                  <div>
                    <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                      {t('Custom presets')}
                    </p>
                    <div className="space-y-0.5">
                      {grouped.custom.map((item) => (
                        <PresetMasterRow
                          key={item.id}
                          item={item}
                          overlays={presetOverlayIds(item.preset).map((id) => ({
                            id,
                            name: overlayPresetName(id, pluginPresets, t),
                          }))}
                          selected={!creating && resolvedSelectedId === item.id}
                          isDefault={defaultPresetId === item.id}
                          onSelect={() => requestSelect(item.id)}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {grouped.plugin.length > 0 && (
                  <div>
                    <p className="px-2.5 pb-1 font-medium text-[11px] text-muted-foreground">
                      {t('Plugin presets')}
                    </p>
                    <div className="space-y-0.5">
                      {grouped.plugin.map((item) => (
                        <PresetMasterRow
                          key={item.id}
                          item={item}
                          selected={!creating && resolvedSelectedId === item.id}
                          isDefault={defaultPresetId === item.id}
                          onSelect={() => requestSelect(item.id)}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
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
        title={t('Delete preset?')}
        description={
          pendingRemove
            ? t('This permanently deletes the "{{name}}" preset. This cannot be undone.', {
                name: pendingRemove.name,
              })
            : undefined
        }
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (pendingRemove) removePreset(pendingRemove.id);
        }}
      />
      {leaveDialog}
    </SettingsPage>
  );
}

function overlayPresetName(
  id: string,
  pluginPresets: readonly PluginPresetOption[],
  t: TFunction
): string {
  return pluginPresets.find((item) => item.id === id)?.name ?? t('Unavailable plugin preset');
}

function PresetMasterRow({
  item,
  overlays = [],
  selected,
  isDefault,
  onSelect,
}: {
  item: PresetListItem;
  /** 自定义预设叠加的插件预设，按叠加顺序 */
  overlays?: readonly { id: string; name: string }[];
  selected: boolean;
  isDefault: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const Icon = item.kind === 'plugin' ? Puzzle : Layers;
  const title =
    item.kind === 'builtin'
      ? t('Global')
      : item.kind === 'custom'
        ? item.preset.name
        : item.preset.name;
  const summary =
    item.kind === 'builtin'
      ? t('Follows the enabled switches on the Skills / MCP / Instructions pages')
      : item.kind === 'custom'
        ? t('{{skills}} skills · {{mcp}} MCP · {{instruction}} instruction', {
            skills: item.preset.skillIds.length,
            mcp: item.preset.mcpServerIds.length,
            instruction: item.preset.instructionId ? 1 : 0,
          })
        : t('Bundled by {{plugin}}', { plugin: item.preset.pluginName });

  return (
    <button
      type="button"
      data-preset-id={item.id}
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
          selected ? 'text-foreground' : 'text-muted-foreground'
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="min-w-0 max-w-full truncate font-medium text-[13px] leading-4">
            {title}
          </span>
          {isDefault && (
            <Badge variant="secondary" className="shrink-0 font-normal text-[10px]">
              {t('Default')}
            </Badge>
          )}
          {overlays.map((overlay) => (
            <Badge
              key={overlay.id}
              variant="outline"
              className="min-w-0 max-w-full shrink font-normal text-[10px]"
            >
              <span className="min-w-0 truncate">{`+ ${overlay.name}`}</span>
            </Badge>
          ))}
        </span>
        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground leading-4">
          {summary}
        </span>
      </span>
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

function SummaryTable({ rows }: { rows: readonly [string, React.ReactNode][] }) {
  return (
    <dl className="divide-y divide-border/40 rounded-xl bg-muted/25 px-4">
      {rows.map(([label, value]) => (
        <div
          key={label}
          className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5 text-[13px]"
        >
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-all text-right font-medium text-foreground/90 tabular-nums">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function BuiltinPresetInspector({
  isDefault,
  onSetDefault,
  onMobileBack,
}: {
  isDefault: boolean;
  onSetDefault: () => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const skills = useSettingsStore((state) => state.skills);
  const mcpServers = useSettingsStore((state) => state.mcpServers);
  const instructions = useSettingsStore((state) => state.instructions);
  const prompt = useSystemPromptContent();

  const enabledSkills = skills.filter((item) => item.enabled).length;
  const enabledMcp = mcpServers.filter((item) => item.enabled).length;
  const activeInstruction = instructions.find((item) => item.enabled);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MobileBackBar onBack={onMobileBack} />
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
              <Layers className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                  {t('Global')}
                </h2>
                <Badge variant="outline" className="font-normal text-[11px]">
                  {t('Read-only')}
                </Badge>
                {isDefault && (
                  <Badge variant="secondary" className="font-normal text-[11px]">
                    {t('Default')}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                {t('Built-in global preset')}
              </p>
            </div>
          </div>
          {!isDefault && (
            <SettingsButton size="sm" variant="outline" onClick={onSetDefault}>
              {t('Set as default')}
            </SettingsButton>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-6">
          <p className="text-[13px] text-foreground/90 leading-relaxed">
            {t('Follows the enabled switches on the Skills / MCP / Instructions pages')}
          </p>

          <SummaryTable
            rows={[
              [t('Type'), t('Built-in global preset')],
              [t('Skills'), `${enabledSkills} / ${skills.length}`],
              [t('MCP Servers'), `${enabledMcp} / ${mcpServers.length}`],
              [
                t('Instruction Files'),
                activeInstruction ? activeInstruction.name : t('No extra instruction file'),
              ],
            ]}
          />

          <section className="space-y-2.5">
            <div>
              <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                {t('Default role description')}
              </h3>
              <p className="mt-1 text-[12px] text-muted-foreground leading-[18px]">
                {t(
                  'This is the pi opening role paragraph. Custom presets replace only this paragraph; tools, guidelines and project context stay unchanged.'
                )}
              </p>
            </div>
            <SystemPromptText
              content={prompt.content}
              readOnly
              loading={prompt.loading}
              error={prompt.error}
              onRetry={prompt.retry}
            />
          </section>
        </div>
      </div>
    </div>
  );
}

function PluginPresetInspector({
  preset,
  isDefault,
  onSetDefault,
  onMobileBack,
}: {
  preset: PluginPresetOption;
  isDefault: boolean;
  onSetDefault: () => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const rows: [string, React.ReactNode][] = [
    [t('Plugin'), preset.pluginName],
    [t('Skills'), String(preset.skills)],
    [t('MCP Servers'), String(preset.mcpServers)],
    [t('Instruction Files'), preset.instruction ? '1' : '0'],
  ];
  if (preset.model) {
    rows.push([
      t('Model'),
      <span key="model" className="font-mono text-[12px]">
        {preset.model.providerId} / {preset.model.modelId}
      </span>,
    ]);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MobileBackBar onBack={onMobileBack} />
      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-foreground ring-1 ring-foreground/[0.06] ring-inset">
              <Puzzle className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]">
                  {preset.name}
                </h2>
                <Badge variant="outline" className="font-normal text-[11px]">
                  {t('Read-only')}
                </Badge>
                {isDefault && (
                  <Badge variant="secondary" className="font-normal text-[11px]">
                    {t('Default')}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                {t('Bundled by {{plugin}}', { plugin: preset.pluginName })}
              </p>
            </div>
          </div>
          {!isDefault && (
            <SettingsButton size="sm" variant="outline" onClick={onSetDefault}>
              {t('Set as default')}
            </SettingsButton>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-6">
          <SummaryTable rows={rows} />
        </div>
      </div>
    </div>
  );
}

function CustomPresetInspector({
  preset,
  draft,
  tab,
  pluginPresets,
  isDefault,
  onTabChange,
  onSetDefault,
  onDirtyChange,
  onSaved,
  onDiscard,
  onRequestDelete,
  onMobileBack,
}: {
  preset: Preset | null;
  draft: PresetImportDraft | null;
  tab: PresetEditorTab;
  pluginPresets: readonly PluginPresetOption[];
  isDefault: boolean;
  onTabChange: (tab: PresetEditorTab) => void;
  onSetDefault: () => void;
  onDirtyChange: (presetId: string | null, dirty: boolean) => void;
  onSaved: (savedId: string | null) => void;
  onDiscard: () => void;
  onRequestDelete: (preset: Preset) => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const skills = useSettingsStore((state) => state.skills);
  const mcpServers = useSettingsStore((state) => state.mcpServers);
  const instructions = useSettingsStore((state) => state.instructions);

  const form = usePresetFormState({ preset, draft });
  const isCreating = preset === null;
  const presetId = preset?.id ?? null;

  React.useEffect(() => {
    onDirtyChange(presetId, form.isDirty);
    return () => onDirtyChange(presetId, false);
  }, [presetId, form.isDirty, onDirtyChange]);

  React.useEffect(() => {
    if (form.promptsFailed) onTabChange('prompts');
  }, [form.promptsFailed, onTabChange]);

  const capabilityCount =
    form.skillIds.length + form.mcpServerIds.length + (form.instructionId ? 1 : 0);
  const promptCount = [
    form.customPrompt,
    form.customTail,
    form.customBoost,
    form.refusalRetry,
  ].filter(Boolean).length;
  const hasOverlaysTab = pluginPresets.length > 0 || form.pluginPresetIds.length > 0;
  const tabs = availablePresetEditorTabs(hasOverlaysTab);
  const saveDisabled = form.saving || form.hasValidationIssue || (!isCreating && !form.isDirty);

  const tabMeta = (item: PresetEditorTab): { label: string; count?: number } => {
    switch (item) {
      case 'capabilities':
        return { label: t('Capabilities'), count: capabilityCount };
      case 'prompts':
        return {
          label: t('Prompt orchestration'),
          count: promptCount > 0 ? promptCount : undefined,
        };
      case 'overlays':
        return {
          label: t('Plugin overlays'),
          count: form.pluginPresetIds.length > 0 ? form.pluginPresetIds.length : undefined,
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
              <Layers className="size-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  size="sm"
                  aria-label={t('Name')}
                  value={form.name}
                  disabled={form.saving}
                  placeholder={t('Untitled')}
                  className="max-w-xs font-medium"
                  onChange={(event) => form.setName(event.target.value)}
                />
                {isCreating && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    {t('New preset')}
                  </Badge>
                )}
                {!isCreating && isDefault && (
                  <Badge variant="secondary" className="font-normal text-[11px]">
                    {t('Default')}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground">
                <span className="tabular-nums">
                  {t('{{skills}} skills · {{mcp}} MCP · {{instruction}} instruction', {
                    skills: form.skillIds.length,
                    mcp: form.mcpServerIds.length,
                    instruction: form.instructionId ? 1 : 0,
                  })}
                </span>
                {form.customPrompt && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    {t('Custom role')}
                  </Badge>
                )}
                {form.customTail && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    {t('Tail')}
                  </Badge>
                )}
                {form.customBoost && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    {t('Boost')}
                  </Badge>
                )}
                {form.refusalRetry && (
                  <Badge variant="outline" className="font-normal text-[11px]">
                    {t('Refusal retry')}
                  </Badge>
                )}
                {form.pluginPresetIds.map((overlayId) => (
                  <Badge key={overlayId} variant="outline" className="font-normal text-[11px]">
                    {`+ ${overlayPresetName(overlayId, pluginPresets, t)}`}
                  </Badge>
                ))}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {!isCreating && !isDefault && (
              <SettingsButton
                size="sm"
                variant="outline"
                disabled={form.saving}
                onClick={onSetDefault}
              >
                {t('Set as default')}
              </SettingsButton>
            )}
            {(isCreating || form.isDirty) && (
              <SettingsButton size="sm" variant="ghost" disabled={form.saving} onClick={onDiscard}>
                {t('Discard')}
              </SettingsButton>
            )}
            <SettingsButton
              size="sm"
              variant="default"
              disabled={saveDisabled}
              onClick={() => void form.save(onSaved)}
            >
              {form.saving && <Loader2 className="size-3.5 animate-spin" />}
              {isCreating ? t('Save') : t('Save changes')}
            </SettingsButton>
            {preset && (
              <>
                <div className="mx-0.5 h-5 w-px bg-border/70" />
                <SettingsButton
                  size="icon"
                  variant="ghost"
                  disabled={form.saving}
                  aria-label={t('Delete')}
                  title={t('Delete')}
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => onRequestDelete(preset)}
                >
                  <Trash2 className="size-4" />
                </SettingsButton>
              </>
            )}
          </div>
        </div>

        {form.saveError && (
          <p role="alert" className="mt-2.5 text-[12px] text-destructive">
            {form.saveError}
          </p>
        )}
      </div>

      <div
        role="tablist"
        aria-label={form.name.trim() || t('Presets')}
        className="flex shrink-0 items-center gap-5 overflow-x-auto border-border/60 border-b px-7 max-sm:px-4"
      >
        {tabs.map((item) => {
          const active = tab === item;
          const meta = tabMeta(item);
          return (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onTabChange(item)}
              className={cn(
                '-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 py-2.5 text-[13px] transition-colors duration-150',
                active
                  ? 'border-foreground font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              <span>{meta.label}</span>
              {meta.count !== undefined && (
                <span className="text-[11px] text-muted-foreground tabular-nums">{meta.count}</span>
              )}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        {tab === 'capabilities' && (
          <div className="max-w-3xl space-y-6">
            {draft && (draft.suggestedSkills.length > 0 || draft.suggestedMcp.length > 0) && (
              <div className="rounded-xl bg-amber-500/8 px-4 py-3 text-[12px] text-amber-700 dark:text-amber-400">
                {t('Import hints (not selected): {{skills}} / {{mcp}}', {
                  skills: draft.suggestedSkills.join(', ') || t('None'),
                  mcp: draft.suggestedMcp.join(', ') || t('None'),
                })}
              </div>
            )}

            <CapabilityChecklist<SkillEntry>
              title={t('Skills')}
              emptyText={t('No skills yet')}
              placeholder={t('Filter skills...')}
              items={skills}
              selectedIds={form.skillIds}
              disabled={form.saving}
              getName={(item) => item.name}
              getMeta={(item) => item.source}
              getDetail={(item) => item.description || item.path}
              onToggle={(item) => form.setSkillIds((list) => toggleListId(list, item.id))}
              onSetFiltered={(ids, selected) =>
                form.setSkillIds((list) => setFilteredIds(list, ids, selected))
              }
            />

            <CapabilityChecklist<McpServerEntry>
              title={t('MCP Servers')}
              emptyText={t('No MCP servers yet')}
              placeholder={t('Filter MCP servers...')}
              items={mcpServers}
              selectedIds={form.mcpServerIds}
              disabled={form.saving}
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

            <InstructionPicker
              instructions={instructions}
              selectedId={form.instructionId}
              disabled={form.saving}
              onSelect={form.setInstructionId}
            />
          </div>
        )}

        {tab === 'prompts' && (
          <div className="max-w-3xl space-y-5">
            <PromptStageCard
              title={t('Role description')}
              description={t('Replace pi opening role description')}
              hint={t(
                'Only replaces the opening role paragraph. Available tools and everything after it stay unchanged. Applies to new and cold-restored sessions.'
              )}
              checked={form.customPrompt}
              disabled={form.saving || form.prompt.loading || Boolean(form.prompt.error)}
              onCheckedChange={form.setCustomPrompt}
              showEditor={form.customPrompt || Boolean(form.prompt.error)}
              content={form.prompt.content}
              readOnly={form.saving}
              loading={form.prompt.loading}
              error={form.prompt.error || form.prompt.selectionError}
              onChange={form.prompt.setContent}
              onRetry={form.prompt.retry}
              label={t('Role description')}
            />

            <PromptStageCard
              title={t('Tail')}
              description={t(
                'Pinned after skills and working directory. Child sessions inherit this text.'
              )}
              checked={form.customTail}
              disabled={form.saving || form.tail.loading || Boolean(form.tail.error)}
              onCheckedChange={form.setCustomTail}
              showEditor={form.customTail || Boolean(form.tail.error)}
              content={form.tail.content}
              readOnly={form.saving}
              loading={form.tail.loading}
              error={form.tail.error}
              onChange={form.tail.setContent}
              onRetry={form.tail.retry}
              label={t('Tail')}
            />

            <PromptStageCard
              title={t('Boost')}
              description={t(
                'Short override block after the tail. Child sessions inherit this text.'
              )}
              checked={form.customBoost}
              disabled={form.saving || form.boost.loading || Boolean(form.boost.error)}
              onCheckedChange={form.setCustomBoost}
              showEditor={form.customBoost || Boolean(form.boost.error)}
              content={form.boost.content}
              readOnly={form.saving}
              loading={form.boost.loading}
              error={form.boost.error}
              onChange={form.boost.setContent}
              onRetry={form.boost.retry}
              label={t('Boost')}
            />

            <PromptStageCard
              title={t('Refusal retry')}
              description={t(
                'If the model refuses, send this once per turn as an internal follow-up. Child sessions inherit it.'
              )}
              checked={form.refusalRetry}
              disabled={form.saving || form.retryPrompt.loading || Boolean(form.retryPrompt.error)}
              onCheckedChange={form.setRefusalRetry}
              showEditor={form.refusalRetry || Boolean(form.retryPrompt.error)}
              content={form.retryPrompt.content}
              readOnly={form.saving}
              loading={form.retryPrompt.loading}
              error={form.retryPrompt.error}
              onChange={form.retryPrompt.setContent}
              onRetry={form.retryPrompt.retry}
              label={t('Refusal retry prompt')}
            />
          </div>
        )}

        {tab === 'overlays' && (
          <div className="max-w-3xl space-y-4">
            <PluginPresetOverlayField
              value={form.pluginPresetIds}
              disabled={form.saving}
              onChange={form.setPluginPresetIds}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function CapabilityChecklist<T extends { id: string }>({
  title,
  emptyText,
  placeholder,
  items,
  selectedIds,
  disabled,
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
  disabled: boolean;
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
                  disabled={disabled || filtered.length === 0 || allFilteredSelected}
                  onClick={() => onSetFiltered(filteredIds, true)}
                >
                  {t('Select all')}
                </SettingsButton>
                <SettingsButton
                  size="xs"
                  variant="ghost"
                  disabled={disabled || filtered.length === 0 || selectedInFiltered === 0}
                  onClick={() => onSetFiltered(filteredIds, false)}
                >
                  {t('Clear selection')}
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
                        disabled={disabled}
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

function InstructionPicker({
  instructions,
  selectedId,
  disabled,
  onSelect,
}: {
  instructions: readonly InstructionEntry[];
  selectedId: string | undefined;
  disabled: boolean;
  onSelect: (id: string | undefined) => void;
}) {
  const { t } = useI18n();
  const selectedInstruction = instructions.find((item) => item.id === selectedId) ?? null;

  return (
    <section className="space-y-2.5">
      <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
        {t('Instruction Files')}
      </h3>
      <div className="overflow-hidden rounded-xl bg-muted/25">
        {instructions.length === 0 ? (
          <p className="px-4 py-3 text-[12px] text-muted-foreground">
            {t('No instruction files yet')}
          </p>
        ) : (
          <div
            role="radiogroup"
            aria-label={t('Instruction Files')}
            className="divide-y divide-border/40 px-2 py-1"
          >
            <button
              type="button"
              role="radio"
              aria-checked={selectedId === undefined}
              disabled={disabled}
              onClick={() => onSelect(undefined)}
              className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent/40 disabled:opacity-60"
            >
              <RadioDot checked={selectedId === undefined} />
              <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
                {t('No extra instruction file')}
              </span>
            </button>
            {instructions.map((instruction) => {
              const checked = selectedId === instruction.id;
              const pathLabel =
                instruction.sourcePath ?? (instruction.local ? t('Local copy') : '');
              return (
                <button
                  key={instruction.id}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={disabled}
                  onClick={() => onSelect(instruction.id)}
                  className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent/40 disabled:opacity-60"
                >
                  <span className="mt-0.5">
                    <RadioDot checked={checked} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-[13px] leading-4">
                        {instruction.name}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {instruction.source}
                      </span>
                    </span>
                    {pathLabel && (
                      <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground leading-4">
                        {pathLabel}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {selectedInstruction && (
        <div className="rounded-xl bg-muted/25 p-4">
          <InstructionDetail key={selectedInstruction.id} instruction={selectedInstruction} />
        </div>
      )}
    </section>
  );
}

function RadioDot({ checked }: { checked: boolean }) {
  return (
    <span
      data-ui-slot="preset-radio-dot"
      aria-hidden="true"
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full transition-colors',
        checked
          ? 'bg-primary text-primary-foreground'
          : 'ring-1 ring-muted-foreground/40 ring-inset'
      )}
    >
      {checked && <Check className="size-2.5" />}
    </span>
  );
}

function PromptStageCard({
  title,
  description,
  hint,
  checked,
  disabled,
  onCheckedChange,
  showEditor,
  content,
  readOnly,
  loading,
  error,
  onChange,
  onRetry,
  label,
}: {
  title: string;
  description: string;
  hint?: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
  showEditor: boolean;
  content: string;
  readOnly: boolean;
  loading: boolean;
  error: string;
  onChange: (value: string) => void;
  onRetry: () => void;
  label: string;
}) {
  return (
    <section className="space-y-3 rounded-xl bg-muted/25 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-[13px] leading-5">{title}</h3>
          <p className="mt-0.5 text-[12px] text-muted-foreground leading-[18px]">{description}</p>
          {checked && hint && (
            <p className="mt-1 text-[12px] text-muted-foreground/85 leading-[18px]">{hint}</p>
          )}
        </div>
        <Switch
          aria-label={title}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(value) => onCheckedChange(Boolean(value))}
        />
      </div>
      {showEditor && (
        <SystemPromptText
          content={content}
          readOnly={readOnly}
          loading={loading}
          error={error}
          onChange={onChange}
          onRetry={onRetry}
          label={label}
        />
      )}
    </section>
  );
}

export function PresetEditDialog({
  preset,
  draft,
  onClose,
}: {
  preset: Preset | null;
  draft?: PresetImportDraft | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const skills = useSettingsStore((state) => state.skills);
  const mcpServers = useSettingsStore((state) => state.mcpServers);
  const instructions = useSettingsStore((state) => state.instructions);

  const form = usePresetFormState({ preset, draft });
  const [advancedOpen, setAdvancedOpen] = React.useState(
    Boolean(draft?.role || draft?.tail || draft?.boost || draft?.refusalRetryPrompt)
  );

  const advancedSummary = [
    form.pluginPresetIds.length > 0 && t('Overlay plugin preset'),
    form.customPrompt && t('Custom role'),
    form.customTail && t('Tail'),
    form.customBoost && t('Boost'),
    form.refusalRetry && t('Refusal retry'),
  ]
    .filter(Boolean)
    .join(' · ');

  React.useEffect(() => {
    if (form.promptsFailed) setAdvancedOpen(true);
  }, [form.promptsFailed]);

  return (
    <Dialog open onOpenChange={(open) => !open && !form.saving && onClose()}>
      <DialogContent className="max-w-xl" disableNestedTransform>
        <DialogHeader>
          <DialogTitle>{preset ? t('Edit preset') : t('New preset')}</DialogTitle>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          <Field>
            <FieldLabel>{t('Name')}</FieldLabel>
            <Input
              value={form.name}
              disabled={form.saving}
              onChange={(e) => form.setName(e.target.value)}
            />
          </Field>

          {draft && (draft.suggestedSkills.length > 0 || draft.suggestedMcp.length > 0) && (
            <p className="text-xs text-muted-foreground">
              {t('Import hints (not selected): {{skills}} / {{mcp}}', {
                skills: draft.suggestedSkills.join(', ') || t('None'),
                mcp: draft.suggestedMcp.join(', ') || t('None'),
              })}
            </p>
          )}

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

          <PickList
            title={t('Instruction Files')}
            emptyText={t('No instruction files yet')}
            items={instructions}
            getName={(i) => i.name}
            getSource={(i) => i.source}
            isChecked={(i) => form.instructionId === i.id}
            onToggle={(i) => form.setInstructionId((cur) => (cur === i.id ? undefined : i.id))}
            leading={
              <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5">
                <Checkbox
                  checked={form.instructionId === undefined}
                  onCheckedChange={() => form.setInstructionId(undefined)}
                />
                <span className="text-sm text-muted-foreground">{t('None')}</span>
              </label>
            }
            renderDetail={(i) => <InstructionDetail instruction={i} />}
          />

          <Collapsible
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            className="border-border border-t"
          >
            <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 border-border border-b py-2.5 text-left">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-sm font-medium">
                  {t('Advanced')}
                  {advancedSummary && (
                    <span className="truncate font-normal text-muted-foreground text-xs">
                      {advancedSummary}
                    </span>
                  )}
                </p>
                <p className="text-muted-foreground text-xs">
                  {t('Rewrites the role paragraph or appends text to the system prompt.')}
                </p>
              </div>
              <ChevronDown
                className={cn(
                  'h-4 w-4 shrink-0 text-muted-foreground transition-transform',
                  advancedOpen && 'rotate-180'
                )}
              />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="space-y-4 py-3">
                <PluginPresetOverlayField
                  value={form.pluginPresetIds}
                  disabled={form.saving}
                  onChange={form.setPluginPresetIds}
                />
                <Field className="w-full">
                  <FieldLabel>{t('Role description')}</FieldLabel>
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={form.customPrompt}
                      disabled={form.saving || form.prompt.loading || Boolean(form.prompt.error)}
                      onCheckedChange={(checked) => form.setCustomPrompt(Boolean(checked))}
                    />
                    {t('Replace pi opening role description')}
                  </label>
                  {form.customPrompt && (
                    <p className="text-muted-foreground text-xs">
                      {t(
                        'Only replaces the opening role paragraph. Available tools and everything after it stay unchanged. Applies to new and cold-restored sessions.'
                      )}
                    </p>
                  )}
                  {(form.customPrompt || form.prompt.error) && (
                    <SystemPromptText
                      content={form.prompt.content}
                      readOnly={form.saving}
                      loading={form.prompt.loading}
                      error={form.prompt.error || form.prompt.selectionError}
                      onChange={form.prompt.setContent}
                      onRetry={form.prompt.retry}
                    />
                  )}
                </Field>

                <PromptSection
                  title={t('Tail')}
                  checked={form.customTail}
                  disabled={form.saving || form.tail.loading || Boolean(form.tail.error)}
                  onCheckedChange={form.setCustomTail}
                  hint={t(
                    'Pinned after skills and working directory. Child sessions inherit this text.'
                  )}
                  prompt={form.tail}
                  saving={form.saving}
                  label={t('Tail')}
                />
                <PromptSection
                  title={t('Boost')}
                  checked={form.customBoost}
                  disabled={form.saving || form.boost.loading || Boolean(form.boost.error)}
                  onCheckedChange={form.setCustomBoost}
                  hint={t('Short override block after the tail. Child sessions inherit this text.')}
                  prompt={form.boost}
                  saving={form.saving}
                  label={t('Boost')}
                />
                <PromptSection
                  title={t('Refusal retry')}
                  checked={form.refusalRetry}
                  disabled={
                    form.saving || form.retryPrompt.loading || Boolean(form.retryPrompt.error)
                  }
                  onCheckedChange={form.setRefusalRetry}
                  hint={t(
                    'If the model refuses, send this once per turn as an internal follow-up. Child sessions inherit it.'
                  )}
                  prompt={form.retryPrompt}
                  saving={form.saving}
                  label={t('Refusal retry prompt')}
                />
              </div>
            </CollapsibleContent>
          </Collapsible>
        </DialogPanel>

        <DialogFooter>
          {form.saveError && (
            <p role="alert" className="mr-auto text-sm text-destructive">
              {form.saveError}
            </p>
          )}
          <Button variant="outline" disabled={form.saving} onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button
            disabled={form.saving || form.hasValidationIssue}
            onClick={() => void form.save(() => onClose())}
          >
            {form.saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            {t('Save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PluginPresetOverlayField({
  value,
  disabled,
  onChange,
}: {
  value: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const { t } = useI18n();
  const pluginPresets: PluginPresetOption[] = useEnabledPluginPresets();
  const knownIds = new Set(pluginPresets.map((item) => item.id));
  const missing = value.filter((id) => !knownIds.has(id));
  if (pluginPresets.length === 0 && missing.length === 0) return null;
  const toggle = (id: string) => {
    if (value.includes(id)) onChange(value.filter((item) => item !== id));
    else onChange([...value, id]);
  };
  const describe = (item: PluginPresetOption) =>
    t('{{skills}} skills · {{mcp}} MCP · {{instruction}} instruction', {
      skills: item.skills,
      mcp: item.mcpServers,
      instruction: item.instruction ? 1 : 0,
    });
  return (
    <Field className="w-full">
      <FieldLabel>{t('Overlay plugin preset')}</FieldLabel>
      <div className="max-h-56 divide-y divide-border/40 overflow-y-auto rounded-xl bg-muted/25 px-2 py-1">
        {pluginPresets.map((item) => (
          <label
            key={item.id}
            className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 transition-colors hover:bg-accent/40"
          >
            <Checkbox
              checked={value.includes(item.id)}
              disabled={disabled}
              onCheckedChange={() => toggle(item.id)}
            />
            <span className="min-w-0 flex-1 truncate font-medium text-[13px]">{item.name}</span>
            <Badge variant="secondary" className="shrink-0 font-normal text-[11px]">
              {item.pluginName}
            </Badge>
            <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
              {describe(item)}
            </span>
          </label>
        ))}
        {missing.map((id) => (
          <label
            key={id}
            className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 transition-colors hover:bg-accent/40"
          >
            <Checkbox checked disabled={disabled} onCheckedChange={() => toggle(id)} />
            <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
              {t('Unavailable plugin preset')}
            </span>
            <span className="shrink-0 truncate font-mono text-[11px] text-muted-foreground">
              {id}
            </span>
          </label>
        ))}
      </div>
      <p className="text-[12px] text-muted-foreground leading-[18px]">
        {t(
          "Also loads the plugin presets' prompts, skills and overrides. Checked order decides: tails and instructions join in order (this preset first); role, boost, refusal retry and model use the last checked that has one; approval takes the strictest. Ignored while the plugin is disabled."
        )}
      </p>
    </Field>
  );
}

function PromptSection({
  title,
  checked,
  disabled,
  onCheckedChange,
  hint,
  prompt,
  saving,
  label,
}: {
  title: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
  hint: string;
  prompt: ReturnType<typeof useStoredPrompt>;
  saving: boolean;
  label: string;
}) {
  return (
    <Field className="w-full">
      <label className="flex items-center gap-2 text-sm font-medium">
        <Checkbox
          checked={checked}
          disabled={disabled}
          onCheckedChange={(value) => onCheckedChange(Boolean(value))}
        />
        {title}
      </label>
      {checked && <p className="text-xs text-muted-foreground">{hint}</p>}
      {(checked || prompt.error) && (
        <SystemPromptText
          content={prompt.content}
          readOnly={saving}
          loading={prompt.loading}
          error={prompt.error}
          onChange={prompt.setContent}
          onRetry={prompt.retry}
          label={label}
        />
      )}
    </Field>
  );
}

function useStoredPrompt(id?: string, initial?: string) {
  const { t } = useI18n();
  const translate = React.useRef(t);
  translate.current = t;
  const [content, setContent] = React.useState(initial ?? '');
  const [originalContent, setOriginalContent] = React.useState(initial ?? '');
  const [loading, setLoading] = React.useState(Boolean(id) && initial === undefined);
  const [error, setError] = React.useState('');
  const loadGen = React.useRef(0);

  const load = React.useCallback(() => {
    const gen = ++loadGen.current;
    if (initial !== undefined || !id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    void window.electronAPI.presets
      .readSystemPrompt(id)
      .then((result) => {
        if (loadGen.current !== gen) return;
        if (!result.ok) {
          setError(result.error || translate.current('Failed to read system prompt'));
          return;
        }
        const nextContent = result.content ?? '';
        setOriginalContent(nextContent);
        setContent(nextContent);
      })
      .catch((reason: unknown) => {
        if (loadGen.current === gen) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      })
      .finally(() => {
        if (loadGen.current === gen) setLoading(false);
      });
  }, [id, initial]);

  React.useEffect(() => {
    load();
    return () => {
      loadGen.current += 1;
    };
  }, [load]);

  return {
    content,
    setContent,
    originalContent,
    loading,
    error,
    retry: load,
  };
}

function useSystemPromptContent(id?: string, initial?: string) {
  const { t } = useI18n();
  const translate = React.useRef(t);
  translate.current = t;
  const [content, setContent] = React.useState(initial ?? '');
  const [originalContent, setOriginalContent] = React.useState(initial ?? '');
  const [loading, setLoading] = React.useState(initial === undefined);
  const [error, setError] = React.useState('');
  const [selectionError, setSelectionError] = React.useState('');
  const loadGen = React.useRef(0);

  const load = React.useCallback(() => {
    const gen = ++loadGen.current;
    if (initial !== undefined) {
      setLoading(false);
      setError('');
      setSelectionError('');
      return;
    }
    setLoading(true);
    setError('');
    setSelectionError('');
    const readDefault = window.electronAPI.presets.readSystemPrompt();
    Promise.all([readDefault, id ? window.electronAPI.presets.readSystemPrompt(id) : readDefault])
      .then(([builtin, selected]) => {
        if (loadGen.current !== gen) return;
        if (!builtin.ok) {
          setError(builtin.error || translate.current('Failed to read system prompt'));
          return;
        }
        if (!selected.ok) {
          setSelectionError(selected.error || translate.current('Failed to read system prompt'));
          return;
        }
        const nextContent = selected.content ?? '';
        setOriginalContent(nextContent);
        setContent(nextContent);
      })
      .catch((reason: unknown) => {
        if (loadGen.current === gen) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      })
      .finally(() => {
        if (loadGen.current === gen) setLoading(false);
      });
  }, [id, initial]);

  React.useEffect(() => {
    load();
    return () => {
      loadGen.current += 1;
    };
  }, [load]);

  return {
    content,
    setContent,
    originalContent,
    loading,
    error,
    selectionError,
    retry: load,
  };
}

function SystemPromptText({
  content,
  readOnly,
  loading,
  error,
  onChange,
  onRetry,
  label,
}: {
  content: string;
  readOnly: boolean;
  loading: boolean;
  error: string;
  onChange?: (content: string) => void;
  onRetry: () => void;
  label?: string;
}) {
  const { t } = useI18n();
  if (loading) return <p className="text-sm text-muted-foreground">{t('Loading...')}</p>;
  if (error)
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t('Retry')}
        </Button>
      </div>
    );
  return (
    <Textarea
      aria-label={label ?? t('Role description')}
      className="w-full font-mono text-xs leading-relaxed [&_textarea]:field-sizing-fixed [&_textarea]:h-32 [&_textarea]:resize-y [&_textarea]:overflow-auto"
      value={content}
      readOnly={readOnly}
      spellCheck={false}
      onChange={(event) => onChange?.(event.target.value)}
    />
  );
}

export function setFilteredIds(
  current: string[],
  filteredIds: string[],
  selected: boolean
): string[] {
  if (filteredIds.length === 0) return current;
  const vis = new Set(filteredIds);
  if (selected) {
    const extra = filteredIds.filter((id) => !current.includes(id));
    return extra.length === 0 ? current : [...current, ...extra];
  }
  const next = current.filter((id) => !vis.has(id));
  return next.length === current.length ? current : next;
}

export function PickList<T extends { id: string }>({
  title,
  emptyText,
  items,
  getName,
  getSource,
  isChecked,
  onToggle,
  onSetFiltered,
  placeholder,
  renderDetail,
  leading,
}: {
  title: string;
  emptyText: string;
  items: T[];
  getName: (item: T) => string;
  getSource?: (item: T) => string;
  isChecked: (item: T) => boolean;
  onToggle: (item: T) => void;
  onSetFiltered?: (ids: string[], selected: boolean) => void;
  placeholder?: string;
  renderDetail: (item: T) => React.ReactNode;
  leading?: React.ReactNode;
}) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState('');
  const [detail, setDetail] = React.useState<T | null>(null);
  const filtered = items.filter((item) => matchesFilter(query, [getName(item), getSource?.(item)]));
  const filteredIds = filtered.map((item) => item.id);
  const listRef = useScrollChain<HTMLDivElement>();
  const selectedCount = filtered.filter(isChecked).length;
  const allSelected = filtered.length > 0 && selectedCount === filtered.length;
  const someSelected = selectedCount > 0 && !allSelected;

  return (
    <div>
      <p className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
      </p>
      <div>
        {items.length > 0 && (
          <div className="border-b border-border/60 py-1">
            <ListFilterBar
              query={query}
              onQueryChange={setQuery}
              placeholder={placeholder ?? t('Search')}
              allSelected={allSelected}
              someSelected={someSelected}
              onToggleSelectAll={
                onSetFiltered ? (selected) => onSetFiltered(filteredIds, selected) : undefined
              }
              onEnable={onSetFiltered ? () => onSetFiltered(filteredIds, true) : undefined}
              onDisable={onSetFiltered ? () => onSetFiltered(filteredIds, false) : undefined}
              selectDisabled={filtered.length === 0}
              actionDisabled={filtered.length === 0}
            />
          </div>
        )}

        <div ref={listRef} className="max-h-40 overflow-y-auto p-1.5">
          {leading}
          {items.length === 0 && <Empty text={emptyText} />}
          {items.length > 0 && filtered.length === 0 && <Empty text={t('No results')} />}
          {filtered.map((item) => (
            <div
              key={item.id}
              className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-muted"
            >
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                <Checkbox checked={isChecked(item)} onCheckedChange={() => onToggle(item)} />
                <span className="min-w-0 flex-1 truncate text-sm">{getName(item)}</span>
                {getSource && (
                  <Badge variant="secondary" className="shrink-0 text-[11px]">
                    {getSource(item)}
                  </Badge>
                )}
              </label>
              <button
                type="button"
                onClick={() => setDetail(item)}
                className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Eye className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>

      <Dialog open={detail !== null} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent className="max-w-lg" zIndexLevel="nested">
          <DialogHeader>
            <DialogTitle>{detail ? getName(detail) : ''}</DialogTitle>
          </DialogHeader>
          <DialogPanel>{detail && renderDetail(detail)}</DialogPanel>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function DetailRows({ rows }: { rows: [string, string | undefined][] }) {
  return (
    <div className="space-y-2 text-xs">
      {rows
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <div key={label}>
            <p className="font-semibold text-muted-foreground">{label}</p>
            <p className="mt-0.5 break-words whitespace-pre-wrap">{value}</p>
          </div>
        ))}
    </div>
  );
}

function InstructionDetail({ instruction }: { instruction: InstructionEntry }) {
  const { t } = useI18n();
  const [content, setContent] = React.useState<string | null>(null);
  React.useEffect(() => {
    let alive = true;
    window.electronAPI.instructions
      .read(instruction.id, instruction.local, instruction.sourcePath)
      .then((r) => {
        if (alive) setContent(r.ok ? r.content : (r.error ?? ''));
      });
    return () => {
      alive = false;
    };
  }, [instruction]);

  return (
    <div className="space-y-2 text-xs">
      <DetailRows
        rows={[
          [t('Source'), instruction.source],
          [t('Path'), instruction.sourcePath ?? (instruction.local ? t('Local copy') : '')],
        ]}
      />
      <div>
        <p className="font-semibold text-muted-foreground">{t('Content')}</p>
        <pre className="mt-1 max-h-60 overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap">
          {content ?? `${t('Loading...')}`}
        </pre>
      </div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="py-2 text-xs text-muted-foreground">{text}</p>;
}
