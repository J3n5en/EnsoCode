import {
  Archive,
  ArrowUpDown,
  CheckCheck,
  ChevronDown,
  Filter,
  Inbox,
  Info,
  Layers,
  Pin,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
} from 'lucide-react';
import { useState } from 'react';
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from '@/components/ui/menu';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import {
  BUILTIN_DECORATION_KEYS,
  type BuiltinDecorationKey,
  effectiveGroupBy,
  hasActiveSidebarCustomization,
  isInboxViewActive,
  isSortLocked,
  isSubtitleAvailable,
  type SidebarEnvironmentOption,
  subtitleOptionLabelKey,
} from '@/stores/sessions/sidebarCustomize';
import type {
  SidebarCustomizeState,
  SidebarGroupBy,
  SidebarInboxAutoResolveDays,
  SidebarLastActivityDays,
  SidebarSortBy,
} from '@/stores/settings/sidebarCustomizeStorage';

const GROUP_BY_LABEL: Record<SidebarGroupBy, string> = {
  project: 'Project',
  location: 'Environment',
  status: 'Status',
  none: 'No grouping',
};

const SORT_BY_LABEL: Record<SidebarSortBy, string> = {
  last_updated: 'Last Updated',
  last_prompt: 'Last Prompt',
  manual: 'Manual Order',
};

const DECORATION_LABEL: Record<BuiltinDecorationKey, string> = {
  worktree: 'Worktree branch',
  subagents: 'Subagent activity',
  backgroundTasks: 'Background tasks',
  reminders: 'Session reminders',
};

const LAST_ACTIVITY_OPTIONS: readonly SidebarLastActivityDays[] = [0, 7, 14, 21];
const AUTO_RESOLVE_OPTIONS: readonly SidebarInboxAutoResolveDays[] = [0, 3, 7, 14];

export interface CustomizeSidebarMenuProps {
  state: SidebarCustomizeState;
  environments: readonly SidebarEnvironmentOption[];
  hasWorktrees: boolean;
  knownBadgePlugins: readonly string[];
  unreadCount: number;
  onUpdate: (updater: (prev: SidebarCustomizeState) => SidebarCustomizeState) => void;
  onMarkAllAsRead: () => void;
}

export function CustomizeSidebarMenu({
  state,
  environments,
  hasWorktrees,
  knownBadgePlugins,
  unreadCount,
  onUpdate,
  onMarkAllAsRead,
}: CustomizeSidebarMenuProps) {
  const { t } = useI18n();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const hasRemote = environments.length > 1;
  const activeGroupBy = effectiveGroupBy(state, hasRemote);
  const inboxActive = isInboxViewActive(state);
  const sortLocked = isSortLocked(state, hasRemote);
  const currentSortBy = activeGroupBy === 'project' ? state.projectSortBy : state.sortBy;
  const subtitleAvailable = isSubtitleAvailable(activeGroupBy, hasWorktrees);
  const hasCustom = hasActiveSidebarCustomization(state, hasRemote);

  const hiddenSet = new Set(state.hiddenDecorations);

  const toggleDecoration = (key: string) => {
    onUpdate((prev) => {
      const exists = prev.hiddenDecorations.includes(key);
      return {
        ...prev,
        hiddenDecorations: exists
          ? prev.hiddenDecorations.filter((item) => item !== key)
          : [...prev.hiddenDecorations, key],
      };
    });
  };

  const setSortBy = (value: SidebarSortBy) => {
    onUpdate((prev) =>
      activeGroupBy === 'project' ? { ...prev, projectSortBy: value } : { ...prev, sortBy: value }
    );
  };

  const lastActivityLabel =
    state.lastActivityDays === 0
      ? t('Any time')
      : t('Last {{n}} days', { n: state.lastActivityDays });

  const autoResolveLabel =
    state.inboxAutoResolveDays === 0
      ? t('Never')
      : t('{{n}} days', { n: state.inboxAutoResolveDays });

  const envLabel =
    state.environmentFilter === 'all'
      ? t('All')
      : (() => {
          const found = environments.find((env) => env.id === state.environmentFilter);
          return found ? (found.kind === 'local' ? t(found.label) : found.label) : t('All');
        })();

  const sortTrigger = (
    <MenuSubTrigger disabled={sortLocked}>
      <ArrowUpDown />
      <span className="flex-1">{t('Sort By')}</span>
      <span className="ml-2 text-xs text-muted-foreground">
        {sortLocked ? t('Last Updated') : t(SORT_BY_LABEL[currentSortBy])}
      </span>
    </MenuSubTrigger>
  );

  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            data-testid="customize-sidebar-button"
            data-enso="customize-sidebar-button"
            className={cn(
              'relative -my-0.5 flex size-5 shrink-0 items-center justify-center rounded-[5px] text-subtle-foreground transition-colors hover:bg-foreground/5 hover:text-foreground',
              hasCustom && 'text-foreground'
            )}
            title={t('Customize Sidebar')}
            aria-label={t('Customize Sidebar')}
          />
        }
      >
        <SlidersHorizontal className="size-3.25" />
        {hasCustom && (
          <span
            aria-hidden
            className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
          />
        )}
      </MenuTrigger>
      <MenuPopup align="end" side="bottom" className="w-64" data-enso="customize-sidebar-menu">
        {/* 顶层：Inbox Mode */}
        <MenuItem
          closeOnClick={false}
          disabled={state.archivedOnly}
          onClick={() =>
            onUpdate((prev) => ({
              ...prev,
              inboxMode: !prev.inboxMode,
            }))
          }
          className="justify-between"
        >
          <span className="flex items-center gap-2.5">
            <Inbox className="size-4 opacity-80" />
            <span>{t('Inbox Mode')}</span>
          </span>
          <Switch
            checked={inboxActive}
            disabled={state.archivedOnly}
            aria-label={t('Inbox Mode')}
            className="pointer-events-none"
          />
        </MenuItem>

        <MenuSeparator />

        {/* 1. 分组方式 */}
        <MenuSub>
          <MenuSubTrigger disabled={inboxActive}>
            <Layers />
            <span className="flex-1">{t('Group By')}</span>
            <span className="ml-2 text-xs text-muted-foreground">
              {inboxActive ? t('Status') : t(GROUP_BY_LABEL[activeGroupBy])}
            </span>
          </MenuSubTrigger>
          <MenuSubPopup className="min-w-40">
            <MenuRadioGroup
              value={activeGroupBy}
              onValueChange={(value) =>
                onUpdate((prev) => ({ ...prev, groupBy: value as SidebarGroupBy }))
              }
            >
              <MenuRadioItem value="project">{t('Project')}</MenuRadioItem>
              {hasRemote && <MenuRadioItem value="location">{t('Environment')}</MenuRadioItem>}
              <MenuRadioItem value="status">{t('Status')}</MenuRadioItem>
              <MenuRadioItem value="none">{t('No grouping')}</MenuRadioItem>
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>

        {/* 2. 排序方式 */}
        <MenuSub>
          {sortLocked ? (
            <Tooltip>
              <TooltipTrigger render={<div className="w-full" />}>{sortTrigger}</TooltipTrigger>
              <TooltipPopup side="right">{t('Locked while grouped by Status')}</TooltipPopup>
            </Tooltip>
          ) : (
            sortTrigger
          )}
          <MenuSubPopup className="min-w-40">
            <MenuRadioGroup
              value={currentSortBy}
              onValueChange={(value) => setSortBy(value as SidebarSortBy)}
            >
              <MenuRadioItem value="last_updated">{t('Last Updated')}</MenuRadioItem>
              <MenuRadioItem value="last_prompt">{t('Last Prompt')}</MenuRadioItem>
              <MenuRadioItem value="manual">{t('Manual Order')}</MenuRadioItem>
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>

        {/* 3. 仅已归档 */}
        <MenuItem
          closeOnClick={false}
          onClick={() =>
            onUpdate((prev) => ({
              ...prev,
              archivedOnly: !prev.archivedOnly,
            }))
          }
          className="justify-between"
        >
          <span className="flex items-center gap-2.5">
            <Archive className="size-4 opacity-80" />
            <span>{t('Archived Only')}</span>
          </span>
          <Switch
            checked={state.archivedOnly}
            aria-label={t('Archived Only')}
            className="pointer-events-none"
          />
        </MenuItem>

        <MenuSeparator />

        {/* 4. 高级折叠区 */}
        <button
          type="button"
          aria-expanded={advancedOpen}
          data-enso="customize-sidebar-advanced"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="flex min-h-7 w-full items-center justify-between rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
        >
          <span>{t('Advanced')}</span>
          <ChevronDown
            className={cn(
              'size-3.5 transition-transform duration-150',
              advancedOpen && 'rotate-180'
            )}
          />
        </button>

        {advancedOpen && (
          <div className="mt-0.5 flex flex-col">
            {/* Inbox Mode 专属项 */}
            {inboxActive && (
              <>
                <MenuItem
                  closeOnClick={false}
                  onClick={() =>
                    onUpdate((prev) => ({
                      ...prev,
                      inboxFoldWorking: !prev.inboxFoldWorking,
                    }))
                  }
                  className="justify-between"
                >
                  <span>{t('Working Section')}</span>
                  <Switch
                    checked={state.inboxFoldWorking}
                    aria-label={t('Working Section')}
                    className="pointer-events-none"
                  />
                </MenuItem>
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex-1">{t('Auto-Resolve')}</span>
                    <span className="ml-2 text-xs text-muted-foreground">{autoResolveLabel}</span>
                  </MenuSubTrigger>
                  <MenuSubPopup className="min-w-36">
                    <MenuRadioGroup
                      value={String(state.inboxAutoResolveDays)}
                      onValueChange={(value) =>
                        onUpdate((prev) => ({
                          ...prev,
                          inboxAutoResolveDays: Number(value) as SidebarInboxAutoResolveDays,
                        }))
                      }
                    >
                      {AUTO_RESOLVE_OPTIONS.map((days) => (
                        <MenuRadioItem key={days} value={String(days)}>
                          {days === 0 ? t('Never') : t('{{n}} days', { n: days })}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              </>
            )}

            {/* 筛选 */}
            <MenuSub>
              <MenuSubTrigger disabled={state.archivedOnly}>
                <Filter />
                <span className="flex-1">{t('Filters')}</span>
              </MenuSubTrigger>
              <MenuSubPopup className="min-w-48">
                <MenuSub>
                  <MenuSubTrigger>
                    <span className="flex-1">{t('Last Activity')}</span>
                    <span className="ml-2 text-xs text-muted-foreground">{lastActivityLabel}</span>
                  </MenuSubTrigger>
                  <MenuSubPopup className="min-w-36">
                    <MenuRadioGroup
                      value={String(state.lastActivityDays)}
                      onValueChange={(value) =>
                        onUpdate((prev) => ({
                          ...prev,
                          lastActivityDays: Number(value) as SidebarLastActivityDays,
                        }))
                      }
                    >
                      {LAST_ACTIVITY_OPTIONS.map((days) => (
                        <MenuRadioItem key={days} value={String(days)}>
                          {days === 0 ? t('Any time') : t('Last {{n}} days', { n: days })}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>

                {hasRemote && (
                  <MenuSub>
                    <MenuSubTrigger>
                      <span className="flex-1">{t('Environment')}</span>
                      <span className="ml-2 max-w-24 truncate text-xs text-muted-foreground">
                        {envLabel}
                      </span>
                    </MenuSubTrigger>
                    <MenuSubPopup className="min-w-40">
                      <MenuRadioGroup
                        value={state.environmentFilter}
                        onValueChange={(value) =>
                          onUpdate((prev) => ({ ...prev, environmentFilter: value }))
                        }
                      >
                        <MenuRadioItem value="all">{t('All')}</MenuRadioItem>
                        {environments.map((env) => (
                          <MenuRadioItem key={env.id} value={env.id}>
                            {env.kind === 'local' ? t(env.label) : env.label}
                          </MenuRadioItem>
                        ))}
                      </MenuRadioGroup>
                    </MenuSubPopup>
                  </MenuSub>
                )}

                <MenuSeparator />

                <MenuCheckboxItem
                  closeOnClick={false}
                  checked={state.showSecretary}
                  onCheckedChange={(checked) =>
                    onUpdate((prev) => ({ ...prev, showSecretary: checked }))
                  }
                >
                  {t('Show Secretary Dispatches')}
                </MenuCheckboxItem>
                <MenuCheckboxItem
                  closeOnClick={false}
                  checked={state.showScratch}
                  onCheckedChange={(checked) =>
                    onUpdate((prev) => ({ ...prev, showScratch: checked }))
                  }
                >
                  {t('Show Temporary Chats')}
                </MenuCheckboxItem>
              </MenuSubPopup>
            </MenuSub>

            {/* 副标题 */}
            {subtitleAvailable && (
              <MenuSub>
                <MenuSubTrigger>
                  <Subtitles />
                  <span className="flex-1">{t('Subtitle')}</span>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {state.showSubtitle
                      ? t(subtitleOptionLabelKey(activeGroupBy, hasWorktrees))
                      : t('Off')}
                  </span>
                </MenuSubTrigger>
                <MenuSubPopup className="min-w-40">
                  <MenuRadioGroup
                    value={state.showSubtitle ? 'on' : 'off'}
                    onValueChange={(value) =>
                      onUpdate((prev) => ({ ...prev, showSubtitle: value === 'on' }))
                    }
                  >
                    <MenuRadioItem value="off">{t('Off')}</MenuRadioItem>
                    <MenuRadioItem value="on">
                      {t(subtitleOptionLabelKey(activeGroupBy, hasWorktrees))}
                    </MenuRadioItem>
                  </MenuRadioGroup>
                </MenuSubPopup>
              </MenuSub>
            )}

            {/* 显示项 Decorations */}
            <MenuSub>
              <MenuSubTrigger>
                <Sparkles />
                <span className="flex-1">{t('Decorations')}</span>
              </MenuSubTrigger>
              <MenuSubPopup className="min-w-44">
                {BUILTIN_DECORATION_KEYS.map((key) => (
                  <MenuCheckboxItem
                    key={key}
                    closeOnClick={false}
                    checked={!hiddenSet.has(key)}
                    onCheckedChange={() => toggleDecoration(key)}
                  >
                    {t(DECORATION_LABEL[key])}
                  </MenuCheckboxItem>
                ))}
                {knownBadgePlugins.length > 0 && (
                  <>
                    <MenuSeparator />
                    {knownBadgePlugins.map((pluginId) => {
                      const key = `plugin:${pluginId}`;
                      return (
                        <MenuCheckboxItem
                          key={key}
                          closeOnClick={false}
                          checked={!hiddenSet.has(key)}
                          onCheckedChange={() => toggleDecoration(key)}
                        >
                          {pluginId}
                        </MenuCheckboxItem>
                      );
                    })}
                  </>
                )}
              </MenuSubPopup>
            </MenuSub>

            {/* 自动置顶（仅非 Inbox Mode 时显示） */}
            {!inboxActive && (
              <MenuItem
                closeOnClick={false}
                onClick={() => onUpdate((prev) => ({ ...prev, autoPin: !prev.autoPin }))}
                className="justify-between"
              >
                <span className="flex items-center gap-2.5">
                  <Pin className="size-4 opacity-80" />
                  <span>{t('Auto Pin')}</span>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="inline-flex text-subtle-foreground hover:text-foreground"
                          onClick={(e) => e.stopPropagation()}
                          aria-label={t('Auto Pin')}
                        />
                      }
                    >
                      <Info className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup side="right" className="max-w-56">
                      {t('Automatically pin conversations when you send a message')}
                    </TooltipPopup>
                  </Tooltip>
                </span>
                <Switch
                  checked={state.autoPin}
                  aria-label={t('Auto Pin')}
                  className="pointer-events-none"
                />
              </MenuItem>
            )}

            {/* 全部标为已读 */}
            <MenuItem disabled={unreadCount === 0} onClick={onMarkAllAsRead}>
              <CheckCheck />
              <span>{t('Mark All as Read')}</span>
            </MenuItem>
          </div>
        )}
      </MenuPopup>
    </Menu>
  );
}
