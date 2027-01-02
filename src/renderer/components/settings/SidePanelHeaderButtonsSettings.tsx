import {
  pinSidePanelHeaderButton,
  reorderSidePanelHeaderButton,
  SIDE_PANEL_HEADER_BUILTIN_IDS,
  type SidePanelHeaderBuiltinId,
  type SidePanelHeaderButtonId,
  sidePanelPluginHeaderKey,
  unpinSidePanelHeaderButton,
} from '@shared/sidePanelHeaderButtons';
import { ChevronDown, ChevronUp, Pin, PinOff } from 'lucide-react';
import { type ReactNode, useEffect, useMemo } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import {
  pruneSidePanelHeaderButtons,
  updateSidePanelHeaderButtons,
  useSidePanelHeaderButtons,
} from '@/stores/settings/sidePanelHeaderButtonsStorage';
import { PluginIcon } from '../../plugins/PluginIcon';
import { type PluginViewRef, usePluginViews, usePluginViewsReady } from '../../plugins/viewBridge';
import { SIDE_PANEL_HEADER_BUILTIN_META } from '../sidepanel/sidePanelHeaderButtons';
import { SettingsRow } from './kit';

interface HeaderButtonRow {
  id: SidePanelHeaderButtonId;
  label: string;
  icon: ReactNode;
  pinned: boolean;
}

const iconButtonClass =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-35';

/** 设置页：把内置面板 / 插件视图 pin 成右侧面板顶栏图标按钮并调整顺序 */
export function SidePanelHeaderButtonsSettings() {
  const { t } = useI18n();
  const settings = useSidePanelHeaderButtons();
  const pluginViews = usePluginViews();
  const viewsReady = usePluginViewsReady();
  const availablePluginKeys = useMemo(
    () => new Set(pluginViews.map((view) => sidePanelPluginHeaderKey(view.pluginId, view.id))),
    [pluginViews]
  );

  useEffect(() => {
    if (!viewsReady) return;
    pruneSidePanelHeaderButtons(availablePluginKeys);
  }, [viewsReady, availablePluginKeys]);

  const persistKeys = viewsReady ? availablePluginKeys : undefined;
  const update = (updater: Parameters<typeof updateSidePanelHeaderButtons>[0]): void =>
    updateSidePanelHeaderButtons(updater, persistKeys);

  const pinnedSet = new Set<SidePanelHeaderButtonId>(settings.pinned);
  const pluginViewByKey = new Map<SidePanelHeaderButtonId, PluginViewRef>(
    pluginViews.map((view) => [sidePanelPluginHeaderKey(view.pluginId, view.id), view] as const)
  );

  const pinnedRows: HeaderButtonRow[] = [];
  for (const id of settings.pinned) {
    if (SIDE_PANEL_HEADER_BUILTIN_IDS.includes(id as SidePanelHeaderBuiltinId)) {
      const meta = SIDE_PANEL_HEADER_BUILTIN_META[id as SidePanelHeaderBuiltinId];
      const Icon = meta.Icon;
      pinnedRows.push({
        id,
        label: t(meta.labelKey),
        icon: <Icon className="h-3.5 w-3.5" />,
        pinned: true,
      });
      continue;
    }
    const view = pluginViewByKey.get(id);
    if (!view) continue;
    pinnedRows.push({
      id,
      label: view.title,
      icon: <PluginIcon pluginId={view.pluginId} className="h-3.5 w-3.5 object-contain" />,
      pinned: true,
    });
  }

  const unpinnedRows: HeaderButtonRow[] = [];
  for (const id of SIDE_PANEL_HEADER_BUILTIN_IDS) {
    if (pinnedSet.has(id)) continue;
    const meta = SIDE_PANEL_HEADER_BUILTIN_META[id];
    const Icon = meta.Icon;
    unpinnedRows.push({
      id,
      label: t(meta.labelKey),
      icon: <Icon className="h-3.5 w-3.5" />,
      pinned: false,
    });
  }
  for (const view of pluginViews) {
    const id = sidePanelPluginHeaderKey(view.pluginId, view.id);
    if (pinnedSet.has(id)) continue;
    unpinnedRows.push({
      id,
      label: view.title,
      icon: <PluginIcon pluginId={view.pluginId} className="h-3.5 w-3.5 object-contain" />,
      pinned: false,
    });
  }

  const moveVisiblePinnedRow = (visibleIndex: number, direction: -1 | 1): void => {
    const current = pinnedRows[visibleIndex];
    const neighbor = pinnedRows[visibleIndex + direction];
    if (!current || !neighbor) return;
    update((prev) => {
      const targetIndex = prev.pinned.indexOf(neighbor.id);
      return targetIndex === -1
        ? prev
        : reorderSidePanelHeaderButton(prev, current.id, targetIndex);
    });
  };

  return (
    <SettingsRow
      rowId="conversation.sidePanelHeaderButtons"
      label={t('Right panel header buttons')}
      description={t(
        'Pin panels and plugin views as icon buttons in the right panel header. Use the arrows to change their order; pinned buttons hide before the core buttons when the panel is narrow.'
      )}
      layout="stack"
    >
      <div data-side-panel-header-buttons-settings="" className="mt-1 flex flex-col gap-0.5">
        {pinnedRows.length === 0 ? (
          <p className="px-1.5 py-1 text-[12px] text-muted-foreground">
            {t('No header buttons pinned')}
          </p>
        ) : null}
        {[...pinnedRows, ...unpinnedRows].map((row, rowIndex) => (
          <div
            key={row.id}
            data-header-button-row={row.id}
            className="flex min-h-7 items-center gap-2 rounded-md px-1.5 py-0.5"
          >
            <span
              aria-hidden
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground"
            >
              {row.icon}
            </span>
            <span className="min-w-0 flex-1 truncate text-[12px]">{row.label}</span>
            {row.pinned ? (
              <>
                <button
                  type="button"
                  aria-label={t('Move up')}
                  title={t('Move up')}
                  disabled={rowIndex === 0}
                  onClick={() => moveVisiblePinnedRow(rowIndex, -1)}
                  className={iconButtonClass}
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={t('Move down')}
                  title={t('Move down')}
                  disabled={rowIndex === pinnedRows.length - 1}
                  onClick={() => moveVisiblePinnedRow(rowIndex, 1)}
                  className={iconButtonClass}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </>
            ) : null}
            <button
              type="button"
              aria-label={row.pinned ? t('Unpin from header') : t('Pin to header')}
              title={row.pinned ? t('Unpin from header') : t('Pin to header')}
              aria-pressed={row.pinned}
              onClick={() =>
                update((prev) =>
                  row.pinned
                    ? unpinSidePanelHeaderButton(prev, row.id)
                    : pinSidePanelHeaderButton(prev, row.id)
                )
              }
              className={cn(iconButtonClass, row.pinned && 'text-foreground')}
            >
              {row.pinned ? <Pin className="h-3.5 w-3.5" /> : <PinOff className="h-3.5 w-3.5" />}
            </button>
          </div>
        ))}
      </div>
    </SettingsRow>
  );
}
