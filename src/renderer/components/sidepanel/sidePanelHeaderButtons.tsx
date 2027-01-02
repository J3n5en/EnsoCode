import {
  SIDE_PANEL_HEADER_BUILTIN_IDS,
  type SidePanelHeaderBuiltinId,
  type SidePanelHeaderButtonId,
  type SidePanelHeaderButtonsSettings,
  sidePanelPluginHeaderKey,
} from '@shared/sidePanelHeaderButtons';
import {
  FolderOpen,
  GitCompare,
  Globe,
  Layers,
  LayoutGrid,
  type LucideIcon,
  MessageCircle,
  SquareTerminal,
  Workflow,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { PluginIcon } from '../../plugins/PluginIcon';
import type { PluginViewRef } from '../../plugins/viewBridge';

export const SIDE_PANEL_HEADER_BUILTIN_META: Record<
  SidePanelHeaderBuiltinId,
  { labelKey: string; Icon: LucideIcon }
> = {
  terminal: { labelKey: 'Terminal', Icon: SquareTerminal },
  changes: { labelKey: 'Changes', Icon: GitCompare },
  files: { labelKey: 'Files', Icon: FolderOpen },
  artifacts: { labelKey: 'Artifacts', Icon: Layers },
  browser: { labelKey: 'Browser', Icon: Globe },
  btw: { labelKey: 'Side Question', Icon: MessageCircle },
  workflow: { labelKey: 'Workflow', Icon: Workflow },
  secretary: { labelKey: 'Secretary', Icon: LayoutGrid },
};

export interface SidePanelHeaderButtonOpeners {
  openTerminal: () => void;
  openChanges: () => void;
  openFiles: () => void;
  openArtifacts: () => void;
  openBrowser: () => void;
  openBtw: () => void;
  openWorkflow: () => void;
  openSecretary: () => void;
  openPluginView: (view: PluginViewRef) => void;
}

type BuiltinOpenerKey = Exclude<keyof SidePanelHeaderButtonOpeners, 'openPluginView'>;

const BUILTIN_OPENER_KEY: Record<SidePanelHeaderBuiltinId, BuiltinOpenerKey> = {
  terminal: 'openTerminal',
  changes: 'openChanges',
  files: 'openFiles',
  artifacts: 'openArtifacts',
  browser: 'openBrowser',
  btw: 'openBtw',
  workflow: 'openWorkflow',
  secretary: 'openSecretary',
};

export interface SidePanelHeaderButtonTarget {
  id: SidePanelHeaderButtonId;
  label: string;
  icon: ReactNode;
  onClick: () => void;
}

/**
 * 按配置顺序把 pin 的面板/插件视图解析成可渲染目标：
 * 当前会话不可用、或插件视图已卸载的条目直接跳过（默认 pinned 为空 → 不显示任何按钮）。
 */
export function buildPinnedSidePanelHeaderTargets({
  settings,
  t,
  availableBuiltins,
  pluginViews,
  openers,
  secretaryLabel,
}: {
  settings: SidePanelHeaderButtonsSettings;
  t: (key: string) => string;
  availableBuiltins: ReadonlySet<SidePanelHeaderBuiltinId>;
  pluginViews: readonly PluginViewRef[];
  openers: SidePanelHeaderButtonOpeners;
  secretaryLabel?: string;
}): SidePanelHeaderButtonTarget[] {
  const targets = new Map<SidePanelHeaderButtonId, Omit<SidePanelHeaderButtonTarget, 'id'>>();
  for (const id of SIDE_PANEL_HEADER_BUILTIN_IDS) {
    if (!availableBuiltins.has(id)) continue;
    const meta = SIDE_PANEL_HEADER_BUILTIN_META[id];
    const Icon = meta.Icon;
    targets.set(id, {
      label: id === 'secretary' && secretaryLabel ? secretaryLabel : t(meta.labelKey),
      icon: <Icon className="h-3.5 w-3.5" />,
      onClick: openers[BUILTIN_OPENER_KEY[id]],
    });
  }
  for (const view of pluginViews) {
    const id = sidePanelPluginHeaderKey(view.pluginId, view.id);
    targets.set(id, {
      label: view.title,
      icon: <PluginIcon pluginId={view.pluginId} className="h-3.5 w-3.5 object-contain" />,
      onClick: () => openers.openPluginView(view),
    });
  }
  const result: SidePanelHeaderButtonTarget[] = [];
  for (const id of settings.pinned) {
    const target = targets.get(id);
    if (!target) continue;
    result.push({ id, ...target });
  }
  return result;
}

/** 顶栏 pin 按钮：只显示图标，保留 Tooltip（title）与 aria-label */
export function SidePanelPinnedHeaderButton({
  id,
  label,
  icon,
  onClick,
}: {
  id: SidePanelHeaderButtonId;
  label: string;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-pinned-header-button={id}
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      <span aria-hidden className="inline-flex h-3.5 w-3.5 items-center justify-center">
        {icon}
      </span>
    </button>
  );
}
