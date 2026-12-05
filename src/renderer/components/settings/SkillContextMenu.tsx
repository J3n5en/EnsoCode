import type { ReactElement } from 'react';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import type { SkillMenuActionId, SkillMenuItem } from '@/lib/skillMenu';

/**
 * Skills 列表项的右键菜单。条目与顺序由 skillMenuItems 决定，这里只负责画；
 * Esc / 点外部关闭、回车触发都交给 context-menu 组件（与文件树右键同一套）。
 * 触发器只挂在列表行上，页面别处的右键仍走浏览器默认行为。
 *
 * 注意：触发器必须是吃 DOM 属性的元素，SettingsRow 不透传额外 props，
 * 所以这里统一套一层 display:contents 的元素当触发器，不影响行内布局。
 */
export function SkillContextMenu({
  entries,
  onAction,
  children,
}: {
  entries: SkillMenuItem[];
  onAction: (id: SkillMenuActionId) => void;
  children: ReactElement;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<div className="contents" />}>{children}</ContextMenuTrigger>
      <ContextMenuPopup className="min-w-52" data-skill-menu="">
        {entries.map((entry) => (
          <ContextMenuItem
            key={entry.id}
            data-skill-menu-action={entry.id}
            onClick={() => onAction(entry.id)}
          >
            {entry.label}
          </ContextMenuItem>
        ))}
      </ContextMenuPopup>
    </ContextMenu>
  );
}
