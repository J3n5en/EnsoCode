import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * 侧栏面板 tab 的布局壳：flex 操作契约的唯一定义处。
 *
 * - 图标、标题、pin/unpin、× 全部参与 flex 布局，固定 gap 分隔，右侧操作不悬浮压字；
 * - 标题 min-w-0 截断，短标题也保留操作槽位，hover/focus 微交互只切透明度不改布局；
 * - 触屏没有 hover，overlay 永远点不到：sidepanel-dock.css 的 @media (pointer: coarse)
 *   按 [data-side-tab-overlay] 只让激活 tab 的 ×（操作组最后一个子节点）常显可点；
 * - ref/className/...rest 必须透传到根 div：`<ContextMenuTrigger render={...} />`
 *   靠它注入 onContextMenu、ref 与 data-slot，少转发任何一个右键菜单就会失效。
 */
export function SidePanelTabShell({
  panelId,
  active,
  pinned,
  icon,
  title,
  pinHoverButton,
  closeButton,
  tabRef,
  ref,
  className,
  ...rest
}: Omit<ComponentPropsWithRef<'div'>, 'title'> & {
  panelId: string;
  active: boolean;
  pinned: boolean;
  icon: ReactNode;
  title: ReactNode;
  /** hover/focus-visible 时露出的 pin/unpin 按钮；参与 flex 布局，不覆盖标题 */
  pinHoverButton?: ReactNode;
  closeButton: ReactNode;
  tabRef?: (node: HTMLDivElement | null) => void;
}) {
  return (
    <div
      ref={(node) => {
        tabRef?.(node);
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      }}
      data-side-tab
      data-panel-id={panelId}
      data-active={active || undefined}
      data-pinned={pinned || undefined}
      className={cn(
        'group/tab relative flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors',
        active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/50',
        className
      )}
      {...rest}
    >
      {icon}
      {title}
      <div data-side-tab-overlay className="flex shrink-0 items-center gap-1.5">
        {pinHoverButton}
        {closeButton}
      </div>
    </div>
  );
}
