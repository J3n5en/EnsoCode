import { visibleBuiltinSkills } from '@shared/builtinSkills';
import { MAX_SKILL_CONFIG_BYTES } from '@shared/skillConfig';
import type { AssetOccupancyRow, SkillEntry } from '@shared/types';
import { formatTokens } from '@shared/usage/format';
import {
  ArrowLeft,
  Check,
  Copy,
  FolderOpen,
  HardDriveDownload,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { Markdown } from '@/components/chat/Markdown';
import { revealLabel } from '@/components/sidepanel/fileTreeMenu';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { copyText } from '@/lib/copyText';
import {
  runSkillMenuAction,
  type SkillMenuActionId,
  type SkillMenuNotice,
  type SkillMenuTarget,
  skillDocumentErrorText,
  skillMenuItems,
} from '@/lib/skillMenu';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsPage,
  SettingsRow,
  SettingsSearch,
  SettingsSection,
  SettingsSwitch,
} from './kit';
import { useVisibleSelection } from './ListFilterBar';
import { LocalAssetImportDialog } from './LocalAssetImportDialog';
import { NewSessionBadge } from './NewSessionBadge';
import {
  enabledOccupancyTotal,
  OccupancyEnabledTotal,
  OccupancyMark,
  useOccupancyRows,
} from './OccupancyMark';
import { SkillContextMenu } from './SkillContextMenu';
import {
  buildUnifiedSkills,
  captureSkillOrder,
  filterSkills,
  groupSkillsByCollection,
  resolveSelectedSkillId,
  SKILL_FILTER_SCOPES,
  type SkillDocumentState,
  type SkillFilterScope,
  skillScopeCounts,
  type UnifiedSkillItem,
} from './skillsWorkspaceModel';

function scopeLabel(scope: SkillFilterScope, t: (key: string) => string): string {
  switch (scope) {
    case 'all':
      return t('All');
    case 'enabled':
      return t('Enabled');
    case 'builtin':
      return t('Built-in');
    case 'external':
      return t('External');
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

function SkillListItem({
  skill,
  active,
  checked,
  anySelected,
  tokenLabel,
  onToggleCheck,
  onSelect,
}: {
  skill: UnifiedSkillItem;
  active: boolean;
  checked: boolean;
  anySelected: boolean;
  tokenLabel: string | null;
  onToggleCheck: (checked: boolean) => void;
  onSelect: () => void;
}) {
  const { t } = useI18n();

  return (
    <div
      role="button"
      tabIndex={0}
      data-settings-row={`skills.${skill.id}`}
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        'group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150',
        active ? 'bg-accent/80 text-foreground' : 'hover:bg-accent/40'
      )}
    >
      <div className="relative shrink-0">
        <span
          className={cn(
            'flex size-8 items-center justify-center rounded-lg bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
            skill.enabled ? 'text-foreground' : 'text-muted-foreground'
          )}
        >
          <Sparkles className="size-4" />
        </span>
        {skill.kind === 'external' && (
          <Checkbox
            className={cn(
              '-top-1.5 -left-1.5 absolute transition-opacity duration-150',
              checked || anySelected
                ? 'opacity-100'
                : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-0'
            )}
            checked={checked}
            aria-label={t('Select {{name}}', { name: skill.name })}
            onClick={(event) => event.stopPropagation()}
            onCheckedChange={(next) => onToggleCheck(next === true)}
          />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate font-medium text-[13px] leading-4',
            !skill.enabled && 'text-muted-foreground line-through'
          )}
        >
          {skill.name}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-muted-foreground leading-4">
          <span className="truncate">{skill.source}</span>
          {tokenLabel && (
            <span className="shrink-0 font-mono tabular-nums opacity-80">· {tokenLabel}</span>
          )}
        </span>
      </div>

      <span
        aria-hidden="true"
        className={cn(
          'size-1.5 shrink-0 rounded-full',
          skill.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/35'
        )}
      />
    </div>
  );
}

function SkillInspectorPane({
  skill,
  docState,
  previewHidden,
  occupancyRow,
  occupancyPending,
  onToggleEnabled,
  onReveal,
  onRequestRemove,
  onShowPreview,
  onHidePreview,
  onMobileBack,
}: {
  skill: UnifiedSkillItem;
  docState: SkillDocumentState;
  previewHidden: boolean;
  occupancyRow?: AssetOccupancyRow;
  occupancyPending: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onReveal: () => void;
  onRequestRemove: (entry: SkillEntry) => void;
  onShowPreview: () => void;
  onHidePreview: () => void;
  onMobileBack: () => void;
}) {
  const { t } = useI18n();
  const [commandCopied, setCommandCopied] = React.useState(false);
  const [bodyCopied, setBodyCopied] = React.useState(false);
  const [config, setConfig] = React.useState('');
  const [configLoading, setConfigLoading] = React.useState(true);
  const [configSaving, setConfigSaving] = React.useState(false);
  const [configDirty, setConfigDirty] = React.useState(false);
  const [configSaved, setConfigSaved] = React.useState(false);
  const [configError, setConfigError] = React.useState<string | null>(null);
  const translateRef = React.useRef(t);
  translateRef.current = t;

  React.useEffect(() => {
    let cancelled = false;
    setConfigLoading(true);
    setConfigError(null);
    setConfigDirty(false);
    setConfigSaved(false);
    void window.electronAPI.assets
      .readSkillConfig(skill.id)
      .then((result) => {
        if (cancelled) return;
        if (result.ok) setConfig(result.content);
        else setConfigError(translateRef.current('Could not load skill configuration'));
      })
      .catch(() => {
        if (!cancelled) setConfigError(translateRef.current('Could not load skill configuration'));
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [skill.id]);

  React.useEffect(() => {
    if (!commandCopied) return;
    const timer = setTimeout(() => setCommandCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [commandCopied]);

  React.useEffect(() => {
    if (!bodyCopied) return;
    const timer = setTimeout(() => setBodyCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [bodyCopied]);

  const handleCopyCommand = () => {
    void copyText(`/${skill.name}`).then((ok) => {
      if (ok) {
        setCommandCopied(true);
        addToast({ type: 'success', title: t('Copied') });
      } else {
        addToast({ type: 'error', title: t('Copy failed') });
      }
    });
  };

  const loadedBody = docState.kind === 'loaded' ? docState.body : null;
  const handleCopyBody = () => {
    if (!loadedBody) return;
    void copyText(loadedBody).then((ok) => {
      if (ok) {
        setBodyCopied(true);
        addToast({ type: 'success', title: t('Copied') });
      } else {
        addToast({ type: 'error', title: t('Copy failed') });
      }
    });
  };

  const configBytes = React.useMemo(() => new TextEncoder().encode(config).length, [config]);
  const configTooLarge = configBytes > MAX_SKILL_CONFIG_BYTES;
  const handleSaveConfig = () => {
    if (configTooLarge || configSaving) return;
    setConfigSaving(true);
    setConfigError(null);
    void window.electronAPI.assets
      .writeSkillConfig(skill.id, config)
      .then((result) => {
        if (result.ok) {
          setConfigDirty(false);
          setConfigSaved(true);
        } else {
          setConfigError(
            result.error === 'too-large' ? t('Configuration is too large') : t('Failed to save')
          );
        }
      })
      .catch(() => setConfigError(t('Failed to save')))
      .finally(() => setConfigSaving(false));
  };

  const referencePath =
    docState.kind === 'loaded' && docState.filePath
      ? docState.filePath
      : skill.kind === 'external'
        ? skill.path
        : t('Built-in');
  const occupancyText =
    occupancyPending && !occupancyRow
      ? '…'
      : occupancyRow?.tokens != null
        ? formatTokens(occupancyRow.tokens)
        : '—';
  const revealTitle = t(revealLabel());

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 border-border/50 border-b px-4 py-2 md:hidden">
        <SettingsButton size="xs" variant="ghost" onClick={onMobileBack}>
          <ArrowLeft className="size-3.5" />
          {t('Back to list')}
        </SettingsButton>
      </div>

      <div className="shrink-0 border-border/60 border-b px-7 pt-6 pb-4 max-sm:px-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div
              className={cn(
                'flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted/60 ring-1 ring-foreground/[0.06] ring-inset',
                skill.enabled ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              <Sparkles className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  className={cn(
                    'truncate font-semibold text-[17px] leading-6 tracking-[-0.015em]',
                    !skill.enabled && 'text-muted-foreground line-through'
                  )}
                >
                  {skill.name}
                </h2>
                <Badge variant="secondary" className="shrink-0 font-normal text-[11px]">
                  {skill.source}
                </Badge>
                <OccupancyMark row={occupancyRow} pending={occupancyPending && !occupancyRow} />
              </div>
              {skill.description && (
                <p className="mt-1 text-[13px] text-muted-foreground leading-relaxed">
                  {skill.description}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <SettingsButton
              size="sm"
              variant="ghost"
              aria-label={t('Copy command')}
              title={commandCopied ? t('Copied') : t('Copy command')}
              className="max-w-[200px] font-mono text-[12px] text-muted-foreground hover:text-foreground"
              onClick={handleCopyCommand}
            >
              {commandCopied ? (
                <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="size-3.5 shrink-0" />
              )}
              <span className="truncate">/{skill.name}</span>
            </SettingsButton>
            <SettingsButton
              size="icon"
              variant="ghost"
              aria-label={revealTitle}
              title={revealTitle}
              className="text-muted-foreground hover:text-foreground"
              onClick={onReveal}
            >
              <FolderOpen className="size-4" />
            </SettingsButton>
            {skill.kind === 'external' && (
              <SettingsButton
                size="icon"
                variant="ghost"
                aria-label={t('Delete')}
                title={t('Delete')}
                className="text-muted-foreground hover:text-destructive"
                onClick={() => onRequestRemove(skill.entry)}
              >
                <Trash2 className="size-4" />
              </SettingsButton>
            )}
            <div className="mx-1 h-5 w-px bg-border/70" />
            <SettingsSwitch checked={skill.enabled} onCheckedChange={onToggleEnabled} />
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-sm:px-4">
        <div className="max-w-3xl space-y-6">
          <dl className="divide-y divide-border/40 rounded-xl bg-muted/25 px-4">
            <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
              <dt className="text-[12px] text-muted-foreground">{t('Reference path')}</dt>
              <dd className="min-w-0 select-text break-all font-mono text-[12px] text-foreground/90">
                {referencePath}
              </dd>
            </div>
            <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
              <dt className="text-[12px] text-muted-foreground">{t('Context occupancy')}</dt>
              <dd
                className="min-w-0 text-[13px] text-foreground/90 tabular-nums"
                title={occupancyRow?.error || t('Estimate')}
              >
                {occupancyText}
              </dd>
            </div>
            <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
              <dt className="text-[12px] text-muted-foreground">{t('Registration')}</dt>
              <dd className="min-w-0 text-[13px] text-foreground/90">
                {skill.kind === 'builtin'
                  ? t('Built-in read-only skill')
                  : t('Referenced in place; original file stays untouched')}
              </dd>
            </div>
          </dl>

          <section className="space-y-2.5" data-enso="skill-config">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                {t('Skill configuration')}
              </h3>
              <SettingsButton
                size="xs"
                variant="default"
                data-skill-config-save=""
                disabled={configLoading || configSaving || !configDirty || configTooLarge}
                onClick={handleSaveConfig}
              >
                {configSaving ? t('Saving…') : t('Save configuration')}
              </SettingsButton>
            </div>
            <p className="text-[12px] text-muted-foreground leading-relaxed">
              {t(
                'Injected at the top when this skill is read. Skill updates will not overwrite it. Do not put secrets or tokens here.'
              )}
            </p>
            <p className="text-[11px] text-muted-foreground/80">
              {t('Changes apply to new sessions or after reload.')}
            </p>
            {configLoading ? (
              <div className="flex items-center justify-center rounded-xl bg-muted/25 py-6 text-muted-foreground">
                <Spinner className="size-4" />
              </div>
            ) : (
              <Textarea
                value={config}
                onChange={(event) => {
                  setConfig(event.target.value);
                  setConfigDirty(true);
                  setConfigSaved(false);
                  setConfigError(null);
                }}
                rows={8}
                className="font-mono text-xs"
                aria-label={t('Skill configuration')}
                data-skill-config-input=""
                aria-invalid={configTooLarge || undefined}
              />
            )}
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span
                className={cn(
                  'tabular-nums',
                  configTooLarge ? 'text-destructive' : 'text-muted-foreground'
                )}
              >
                {configTooLarge
                  ? t('Configuration exceeds the {{limit}}-byte limit', {
                      limit: MAX_SKILL_CONFIG_BYTES,
                    })
                  : t('{{bytes}} / {{limit}} bytes', {
                      bytes: configBytes,
                      limit: MAX_SKILL_CONFIG_BYTES,
                    })}
              </span>
              <span
                data-skill-config-status=""
                className={cn(
                  'text-[11px]',
                  configError ? 'text-destructive' : 'text-muted-foreground'
                )}
              >
                {configError ??
                  (configSaving
                    ? t('Saving…')
                    : configDirty
                      ? t('Unsaved changes')
                      : configSaved
                        ? t('Saved')
                        : '')}
              </span>
            </div>
          </section>

          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold text-[12px] text-foreground/80 tracking-tight">
                {t('SKILL.md documentation')}
              </h3>
              <div className="flex items-center gap-1">
                {!previewHidden && loadedBody !== null && loadedBody.trim().length > 0 && (
                  <SettingsButton size="xs" variant="ghost" onClick={handleCopyBody}>
                    {bodyCopied ? (
                      <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                    {bodyCopied ? t('Copied') : t('Copy full text')}
                  </SettingsButton>
                )}
                {previewHidden ? (
                  <SettingsButton size="xs" variant="ghost" onClick={onShowPreview}>
                    {t('Preview SKILL.md')}
                  </SettingsButton>
                ) : (
                  <SettingsButton
                    size="icon"
                    variant="ghost"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label={t('Close preview')}
                    title={t('Hide preview')}
                    onClick={onHidePreview}
                  >
                    <X className="size-3.5" />
                  </SettingsButton>
                )}
              </div>
            </div>

            {!previewHidden && (
              <div
                data-enso="skill-preview"
                className="rounded-xl bg-muted/25 px-5 py-4 text-[13px]"
              >
                {docState.kind === 'loading' ? (
                  <div className="flex items-center justify-center py-6 text-muted-foreground">
                    <Spinner className="size-4" />
                  </div>
                ) : docState.kind === 'error' ? (
                  <p className="text-[12px] text-muted-foreground">{docState.message}</p>
                ) : docState.body.trim() ? (
                  <Markdown text={docState.body} />
                ) : (
                  <p className="text-[12px] text-muted-foreground">{t('This SKILL.md is empty')}</p>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/** 挂在左栏的可搜索行：窄屏详情页会把左栏藏起来，内置分组还会被作用域与关键词筛掉 */
const LIST_COLUMN_ROWS: ReadonlySet<string> = new Set([
  'skills.built-in',
  'skills.load-local-skills',
  'skills.load-project-harness-assets',
  'skills.ungrouped',
]);

export function SkillsSettings({ revealRowId = null }: { revealRowId?: string | null } = {}) {
  const { t } = useI18n();
  const skills = useSettingsStore((state) => state.skills);
  const disabledBuiltinSkills = useSettingsStore((state) => state.disabledBuiltinSkills);
  const toggleBuiltinSkill = useSettingsStore((state) => state.toggleBuiltinSkill);
  const updateSkill = useSettingsStore((state) => state.updateSkill);
  const setSkillsEnabled = useSettingsStore((state) => state.setSkillsEnabled);
  const removeSkill = useSettingsStore((state) => state.removeSkill);
  const loadLocalSkills = useSettingsStore((state) => state.loadLocalSkills);
  const setLoadLocalSkills = useSettingsStore((state) => state.setLoadLocalSkills);
  const loadHarnessAssets = useSettingsStore((state) => state.loadHarnessAssets);
  const setLoadHarnessAssets = useSettingsStore((state) => state.setLoadHarnessAssets);

  const [importOpen, setImportOpen] = React.useState(false);
  const [pendingRemove, setPendingRemove] = React.useState<SkillEntry | null>(null);
  const [query, setQuery] = React.useState('');
  const [scope, setScope] = React.useState<SkillFilterScope>('all');
  const [selectedSkillId, setSelectedSkillId] = React.useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = React.useState(false);
  const [hiddenPreviewSkillId, setHiddenPreviewSkillId] = React.useState<string | null>(null);
  const [docState, setDocState] = React.useState<SkillDocumentState | null>(null);
  const prefetchedDocRef = React.useRef<{
    skillId: string;
    filePath: string;
    body: string;
  } | null>(null);
  const translateRef = React.useRef(t);
  translateRef.current = t;

  const builtinSkills = React.useMemo(
    () => visibleBuiltinSkills(skills.map((skill) => skill.name)),
    [skills]
  );
  const builtinLabel = t('Built-in');
  const allSkills = React.useMemo(
    () =>
      buildUnifiedSkills({
        builtins: builtinSkills,
        disabledBuiltinIds: disabledBuiltinSkills,
        externalSkills: skills,
        builtinSourceLabel: builtinLabel,
      }),
    [builtinSkills, disabledBuiltinSkills, skills, builtinLabel]
  );
  const counts = React.useMemo(() => skillScopeCounts(allSkills), [allSkills]);
  // 只在换筛选或重新挂载时重排，开关技能不让行跳走
  const [skillOrder, setSkillOrder] = React.useState(() => captureSkillOrder(allSkills));
  const filteredSkills = React.useMemo(
    () => filterSkills(allSkills, { scope, query, order: skillOrder }),
    [allSkills, scope, query, skillOrder]
  );
  const visibleBuiltins = React.useMemo(
    () =>
      filteredSkills.filter(
        (item): item is Extract<UnifiedSkillItem, { kind: 'builtin' }> => item.kind === 'builtin'
      ),
    [filteredSkills]
  );
  const visibleExternals = React.useMemo(
    () =>
      filteredSkills.filter(
        (item): item is Extract<UnifiedSkillItem, { kind: 'external' }> => item.kind === 'external'
      ),
    [filteredSkills]
  );
  const visibleExternalSections = React.useMemo(
    () => groupSkillsByCollection(visibleExternals),
    [visibleExternals]
  );

  const visibleExternalIds = visibleExternals.map((skill) => skill.id);
  const selection = useVisibleSelection(visibleExternalIds);
  const anySelected = selection.selectedIds.length > 0;

  // revealRowId 在定位后仍保留，只对新值动一次，之后用户可以再筛
  const revealedRowId = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (revealRowId === revealedRowId.current) return;
    revealedRowId.current = revealRowId;
    if (!revealRowId || !LIST_COLUMN_ROWS.has(revealRowId)) return;
    setMobileDetail(false);
    if (revealRowId === 'skills.built-in' && visibleBuiltins.length === 0) {
      setScope('all');
      setQuery('');
      setSkillOrder(captureSkillOrder(allSkills));
    }
  }, [revealRowId, visibleBuiltins.length, allSkills]);

  // 选中项因自身变化（停用）掉出筛选时详情仍停在它上面；只有主动换筛选才回落
  const resolvedSelectedId =
    selectedSkillId !== null && allSkills.some((item) => item.id === selectedSkillId)
      ? selectedSkillId
      : resolveSelectedSkillId(filteredSkills, null);
  const resolvedSelectedIdRef = React.useRef(resolvedSelectedId);
  resolvedSelectedIdRef.current = resolvedSelectedId;
  const selectedSkill = allSkills.find((item) => item.id === resolvedSelectedId) ?? null;
  const applyFilter = (next: { scope?: SkillFilterScope; query?: string }) => {
    const nextScope = next.scope ?? scope;
    const nextQuery = next.query ?? query;
    const nextOrder = captureSkillOrder(allSkills);
    setScope(nextScope);
    setQuery(nextQuery);
    setSkillOrder(nextOrder);
    setSelectedSkillId(
      resolveSelectedSkillId(
        filterSkills(allSkills, { scope: nextScope, query: nextQuery, order: nextOrder }),
        resolvedSelectedId
      )
    );
  };
  const previewHidden = resolvedSelectedId !== null && hiddenPreviewSkillId === resolvedSelectedId;
  const mobileShowDetail = mobileDetail && selectedSkill !== null;

  const totalCount = counts.all;
  const enabledCount = counts.enabled;
  const skillIds = allSkills.map((skill) => skill.id);
  const occupancy = useOccupancyRows(skillIds, (ids) =>
    window.electronAPI.assets.skillOccupancy(ids)
  );
  const enabledTokens = enabledOccupancyTotal(
    allSkills.filter((skill) => skill.enabled).map((skill) => skill.id),
    occupancy.rows
  );

  React.useEffect(() => {
    if (!resolvedSelectedId) return;
    if (prefetchedDocRef.current?.skillId === resolvedSelectedId) {
      const prefetched = prefetchedDocRef.current;
      prefetchedDocRef.current = null;
      setDocState({
        kind: 'loaded',
        skillId: prefetched.skillId,
        filePath: prefetched.filePath,
        body: prefetched.body,
      });
      return;
    }
    let cancelled = false;
    setDocState({ kind: 'loading', skillId: resolvedSelectedId });
    void window.electronAPI.assets
      .readSkillDocument(resolvedSelectedId)
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setDocState({
            kind: 'loaded',
            skillId: resolvedSelectedId,
            filePath: result.filePath,
            body: result.body,
          });
        } else {
          setDocState({
            kind: 'error',
            skillId: resolvedSelectedId,
            message: skillDocumentErrorText(result.error, translateRef.current),
          });
        }
      })
      .catch(() => {
        if (cancelled) return;
        setDocState({
          kind: 'error',
          skillId: resolvedSelectedId,
          message: skillDocumentErrorText('unreadable', translateRef.current),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedSelectedId]);

  const noticeToast = (notice: SkillMenuNotice) => {
    switch (notice.kind) {
      case 'copied':
        return { type: 'success' as const, title: t('Copied') };
      case 'copy-failed':
        return { type: 'error' as const, title: t('Copy failed') };
      case 'document-error':
        return { type: 'error' as const, title: skillDocumentErrorText(notice.error, t) };
      default:
        return { type: 'error' as const, title: t('Could not show the file') };
    }
  };

  const runSkillAction = (skill: SkillMenuTarget, action: SkillMenuActionId) => {
    if (action === 'preview' && resolvedSelectedId === skill.id && !previewHidden) {
      setHiddenPreviewSkillId(skill.id);
      return;
    }
    let loadedFilePath = '';
    void runSkillMenuAction(action, skill, {
      copy: copyText,
      readDocument: async (id) => {
        const result = await window.electronAPI.assets.readSkillDocument(id);
        if (result.ok) loadedFilePath = result.filePath;
        return result;
      },
      reveal: (id, rel) => window.electronAPI.assets.revealSkillFile(id, rel),
      notify: (notice) => addToast(noticeToast(notice)),
      openPreview: (target, body) => {
        if (target.id !== resolvedSelectedIdRef.current) {
          prefetchedDocRef.current = { skillId: target.id, filePath: loadedFilePath, body };
        } else {
          prefetchedDocRef.current = null;
        }
        setDocState({
          kind: 'loaded',
          skillId: target.id,
          filePath: loadedFilePath,
          body,
        });
        setHiddenPreviewSkillId(null);
        setSelectedSkillId(target.id);
        setMobileDetail(true);
      },
    }).catch(() => {
      addToast({ type: 'error', title: t('Could not complete the skill action') });
    });
  };

  const menuProps = (skill: SkillMenuTarget) => ({
    entries: skillMenuItems({
      t,
      revealLabel: t(revealLabel()),
      previewOpen: resolvedSelectedId === skill.id && !previewHidden,
    }),
    onAction: (action: SkillMenuActionId) => runSkillAction(skill, action),
  });

  const renderSkillRow = (skill: UnifiedSkillItem) => {
    const tokens = occupancy.rows[skill.id]?.tokens;
    const tokenLabel = tokens != null ? formatTokens(tokens) : null;
    return (
      <SkillContextMenu key={skill.id} {...menuProps(skill)}>
        <SkillListItem
          skill={skill}
          active={resolvedSelectedId === skill.id}
          checked={skill.kind === 'external' && selection.isSelected(skill.id)}
          anySelected={anySelected}
          tokenLabel={tokenLabel}
          onToggleCheck={(checked) => selection.toggleOne(skill.id, checked)}
          onSelect={() => {
            setSelectedSkillId(skill.id);
            if (hiddenPreviewSkillId === skill.id) setHiddenPreviewSkillId(null);
            setMobileDetail(true);
          }}
        />
      </SkillContextMenu>
    );
  };

  const activeDocState: SkillDocumentState =
    selectedSkill && docState && docState.skillId === selectedSkill.id
      ? docState
      : { kind: 'loading', skillId: selectedSkill?.id ?? '' };

  const toggleSkillEnabled = (skill: UnifiedSkillItem, enabled: boolean) => {
    if (skill.kind === 'builtin') toggleBuiltinSkill(skill.id, enabled);
    else updateSkill(skill.id, { enabled });
  };

  return (
    <SettingsPage
      fullBleed
      rowId="skills.root"
      title={t('Skills')}
      badge={
        <>
          <NewSessionBadge
            note={t(
              'The / menu updates right away, but open sessions keep the skills they loaded. Start a new session to load the change.'
            )}
          />
          {totalCount > 0 && (
            <span className="font-normal text-muted-foreground text-xs tabular-nums">
              {t('{{enabled}}/{{total}} enabled', {
                enabled: enabledCount,
                total: totalCount,
              })}
              <OccupancyEnabledTotal tokens={enabledTokens} />
            </span>
          )}
        </>
      }
      description={t('Skills registered by reference; files stay in their original location')}
      actions={
        <SettingsButton onClick={() => setImportOpen(true)}>
          <HardDriveDownload className="size-3.5" />
          {t('Import from local apps')}
        </SettingsButton>
      }
    >
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[300px_minmax(0,1fr)] md:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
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
              placeholder={t('Filter skills...')}
            />
            <nav aria-label={t('Skills')} className="flex flex-wrap items-center gap-1">
              {SKILL_FILTER_SCOPES.map((item) => {
                const isActive = scope === item;
                return (
                  <button
                    key={item}
                    type="button"
                    data-skill-scope={item}
                    aria-pressed={isActive}
                    onClick={() => applyFilter({ scope: item })}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-5 transition-colors duration-150',
                      isActive
                        ? 'bg-accent font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                    )}
                  >
                    <span className="whitespace-nowrap">{scopeLabel(item, t)}</span>
                    <span className="text-[10px] tabular-nums opacity-65">{counts[item]}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {filteredSkills.length === 0 ? (
              <p className="px-2.5 py-8 text-center text-[12px] text-muted-foreground">
                {allSkills.length === 0 ||
                (scope === 'external' && skills.length === 0 && query.trim() === '')
                  ? t('No skills yet')
                  : t('No results')}
              </p>
            ) : (
              <>
                {visibleBuiltins.length > 0 && (
                  <SettingsSection
                    bare
                    flush
                    srOnlyTitle
                    rowId="skills.built-in"
                    title={t('Built-in')}
                  >
                    <div className="flex flex-col gap-0.5">
                      {visibleBuiltins.map((skill) => renderSkillRow(skill))}
                    </div>
                  </SettingsSection>
                )}
                {/* 只有一组时分组标题没有区分作用，保持原来的平铺列表 */}
                {visibleExternalSections.length === 1 && (
                  <div
                    className={cn('flex flex-col gap-0.5', visibleBuiltins.length > 0 && 'mt-0.5')}
                  >
                    {visibleExternals.map((skill) => renderSkillRow(skill))}
                  </div>
                )}
                {visibleExternalSections.length > 1 && (
                  <div
                    className={cn('flex flex-col gap-1', visibleBuiltins.length > 0 && 'mt-0.5')}
                    data-skill-collections=""
                  >
                    {visibleExternalSections.map((section) =>
                      section.collection === null ? (
                        <SettingsSection
                          key={section.id}
                          bare
                          flush
                          rowId="skills.ungrouped"
                          title={t('Ungrouped')}
                          description={t(
                            'Installed directly under a skills root, not from a collection'
                          )}
                        >
                          <div className="flex flex-col gap-0.5">
                            {section.items.map((skill) => renderSkillRow(skill))}
                          </div>
                        </SettingsSection>
                      ) : (
                        <SettingsSection
                          key={section.id}
                          bare
                          flush
                          rowId="skills.collection"
                          title={section.collection}
                        >
                          <div className="flex flex-col gap-0.5">
                            {section.items.map((skill) => renderSkillRow(skill))}
                          </div>
                        </SettingsSection>
                      )
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="shrink-0 border-border/60 border-t">
            {selection.selectedIds.length > 0 && (
              <div
                data-skills-batch-bar=""
                className="flex flex-wrap items-center justify-between gap-2 border-border/50 border-b bg-muted/35 px-3 py-2"
              >
                <span className="font-medium text-[11px] text-foreground tabular-nums">
                  {t('{{count}} selected', { count: selection.selectedIds.length })}
                </span>
                <div className="flex items-center gap-1">
                  <SettingsButton
                    size="xs"
                    variant="outline"
                    onClick={() => setSkillsEnabled(selection.selectedIds, true)}
                  >
                    {t('Enable')}
                  </SettingsButton>
                  <SettingsButton
                    size="xs"
                    variant="outline"
                    onClick={() => setSkillsEnabled(selection.selectedIds, false)}
                  >
                    {t('Disable')}
                  </SettingsButton>
                  <SettingsButton
                    size="xs"
                    variant="ghost"
                    onClick={() => selection.toggleAll(false)}
                  >
                    {t('Clear selection')}
                  </SettingsButton>
                </div>
              </div>
            )}
            <div className="divide-y divide-border/50">
              <SettingsRow
                compact
                rowId="skills.load-local-skills"
                label={t('Load local skills')}
                description={t(
                  'Let the agent auto-discover skills under .agents/skills and .pi/skills'
                )}
              >
                <SettingsSwitch checked={loadLocalSkills} onCheckedChange={setLoadLocalSkills} />
              </SettingsRow>
              <SettingsRow
                compact
                rowId="skills.load-project-harness-assets"
                label={t('Load project harness assets')}
                description={t(
                  'Also load skills from .claude/.codex/.cursor and rule files (.cursorrules, .cursor/rules, .claude/rules) in the project'
                )}
              >
                <SettingsSwitch
                  checked={loadHarnessAssets}
                  onCheckedChange={setLoadHarnessAssets}
                />
              </SettingsRow>
            </div>
          </div>
        </div>

        <div
          className={cn(
            'flex min-h-0 flex-col overflow-hidden bg-background',
            !mobileShowDetail && 'max-md:hidden'
          )}
        >
          {selectedSkill ? (
            <SkillInspectorPane
              key={selectedSkill.id}
              skill={selectedSkill}
              docState={activeDocState}
              previewHidden={previewHidden}
              occupancyRow={occupancy.rows[selectedSkill.id]}
              occupancyPending={occupancy.pending}
              onToggleEnabled={(enabled) => toggleSkillEnabled(selectedSkill, enabled)}
              onReveal={() => runSkillAction(selectedSkill, 'reveal')}
              onRequestRemove={(entry) => setPendingRemove(entry)}
              onShowPreview={() => {
                if (activeDocState.kind === 'error') {
                  runSkillAction(selectedSkill, 'preview');
                } else {
                  setHiddenPreviewSkillId(null);
                }
              }}
              onHidePreview={() => setHiddenPreviewSkillId(selectedSkill.id)}
              onMobileBack={() => setMobileDetail(false)}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center p-8">
              {allSkills.length === 0 ||
              (scope === 'external' && skills.length === 0 && query.trim() === '') ? (
                <SettingsEmptyState
                  icon={Sparkles}
                  title={t('No skills yet')}
                  description={t('Import skills from Claude Code, Codex or Cursor to get started')}
                  actions={
                    <SettingsButton variant="default" onClick={() => setImportOpen(true)}>
                      <HardDriveDownload className="size-3.5" />
                      {t('Import from local apps')}
                    </SettingsButton>
                  }
                />
              ) : filteredSkills.length === 0 ? (
                <SettingsEmptyState
                  icon={Sparkles}
                  title={t('No results')}
                  actions={
                    <SettingsButton
                      variant="ghost"
                      onClick={() => applyFilter({ scope: 'all', query: '' })}
                    >
                      {t('Clear filter')}
                    </SettingsButton>
                  }
                />
              ) : (
                <SettingsEmptyState icon={Sparkles} title={t('Select a skill to inspect')} />
              )}
            </div>
          )}
        </div>
      </div>

      <LocalAssetImportDialog kind="skill" open={importOpen} onOpenChange={setImportOpen} />
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={t('Delete skill?')}
        description={
          pendingRemove
            ? t('This removes "{{name}}" from your skills list.', { name: pendingRemove.name })
            : undefined
        }
        confirmLabel={t('Delete')}
        onConfirm={() => {
          if (pendingRemove) removeSkill(pendingRemove.id);
        }}
      />
    </SettingsPage>
  );
}
