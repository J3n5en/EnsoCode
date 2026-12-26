import { createContext, type ReactElement, useContext, useRef } from 'react';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useI18n } from '@/i18n';

export interface ImageViewBulkActions {
  canExpand: boolean;
  canCollapse: boolean;
  setAllCollapsed: (collapsed: boolean) => void;
}

/** 手机端由 MessageTimeline 提供；桌面端为 null，走浮动按钮 */
export const ImageViewBulkContext = createContext<ImageViewBulkActions | null>(null);

/** 手机上给 image_view 的占位条和标题行加长按菜单；其余情况原样返回 children */
export function ImageViewBulkMenu({
  enabled = true,
  children,
}: {
  enabled?: boolean;
  children: ReactElement<Record<string, unknown>>;
}) {
  const { t } = useI18n();
  const actions = useContext(ImageViewBulkContext);
  const openedByTouch = useRef(false);
  if (!enabled || !actions) return children;
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) openedByTouch.current = true;
      }}
    >
      <ContextMenuTrigger
        render={children}
        onContextMenu={(event) => event.stopPropagation()}
        onTouchStart={() => {
          openedByTouch.current = false;
        }}
        onTouchEnd={(event) => {
          // 长按已经弹出菜单：松手不再补发 click，否则会展开这一张或立刻关掉菜单
          if (openedByTouch.current) event.preventDefault();
        }}
      />
      <ContextMenuPopup className="min-w-36">
        {actions.canExpand && (
          <ContextMenuItem onClick={() => actions.setAllCollapsed(false)}>
            {t('Show all images')}
          </ContextMenuItem>
        )}
        {actions.canCollapse && (
          <ContextMenuItem onClick={() => actions.setAllCollapsed(true)}>
            {t('Hide all images')}
          </ContextMenuItem>
        )}
      </ContextMenuPopup>
    </ContextMenu>
  );
}
