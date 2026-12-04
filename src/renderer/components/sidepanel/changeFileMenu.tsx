import type { ReactElement } from 'react';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import type { ChangeFileActionId, ChangeFileMenuEntry } from '@/lib/changeFileActions';

/**
 * Changes 会话列表文件头的右键菜单。条目和顺序由 changeFileMenuItems 决定，
 * 这里只负责画；Esc / 点外部关闭交给 context-menu 组件（与文件树右键同一套）。
 */
export function ChangeFileMenu({
  entries,
  onAction,
  children,
}: {
  entries: ChangeFileMenuEntry[];
  onAction: (id: ChangeFileActionId) => void;
  children: ReactElement;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger render={children as ReactElement<Record<string, unknown>>} />
      <ContextMenuPopup className="min-w-52" data-change-file-menu="">
        {entries.map((entry, index) =>
          entry === 'separator' ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: 分隔线没有身份，位置就是身份
            <ContextMenuSeparator key={`separator-${index}`} />
          ) : (
            <ContextMenuItem
              key={entry.id}
              data-change-file-action={entry.id}
              variant={entry.variant ?? 'default'}
              onClick={() => onAction(entry.id)}
            >
              {entry.label}
            </ContextMenuItem>
          )
        )}
      </ContextMenuPopup>
    </ContextMenu>
  );
}
