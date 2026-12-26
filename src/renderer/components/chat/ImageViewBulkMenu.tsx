import { ChevronsDown, ChevronsUp } from 'lucide-react';
import { createContext, type ReactElement, useContext, useRef } from 'react';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useI18n } from '@/i18n';
import { useAnchoredToggle } from './timelineFollow';

export interface ImageViewBulkActions {
  canExpand: boolean;
  canCollapse: boolean;
  setAllCollapsed: (collapsed: boolean) => void;
}

/** 手机端由 MessageTimeline 提供；宽屏为 null，用图片下面的 ImageViewBulkButton */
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
  const anchoredToggle = useAnchoredToggle();
  const openedByTouch = useRef(false);
  /** 长按的那一行：占位条和组内标题会随切换卸载，行本身不会 */
  const row = useRef<HTMLElement | null>(null);
  if (!enabled || !actions) return children;
  const rememberRow = (trigger: HTMLElement) => {
    row.current = trigger.closest<HTMLElement>('[data-enso="tool-row"], [data-enso="tool-card"]');
  };
  const setAll = (collapsed: boolean) => {
    const update = () => actions.setAllCollapsed(collapsed);
    if (row.current) anchoredToggle(row.current, update);
    else update();
  };
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) openedByTouch.current = true;
      }}
    >
      <ContextMenuTrigger
        render={children}
        onContextMenu={(event) => {
          event.stopPropagation();
          rememberRow(event.currentTarget);
        }}
        onTouchStart={(event) => {
          rememberRow(event.currentTarget);
          openedByTouch.current = false;
        }}
        onTouchEnd={(event) => {
          // 长按已经弹出菜单：松手不再补发 click，否则会展开这一张或立刻关掉菜单
          if (openedByTouch.current) event.preventDefault();
        }}
      />
      <ContextMenuPopup className="min-w-36">
        {actions.canExpand && (
          <ContextMenuItem onClick={() => setAll(false)}>{t('Show all images')}</ContextMenuItem>
        )}
        {actions.canCollapse && (
          <ContextMenuItem onClick={() => setAll(true)}>{t('Hide all images')}</ContextMenuItem>
        )}
      </ContextMenuPopup>
    </ContextMenu>
  );
}

/** 宽屏：放在一组图片最后一张的下面，随内容滚动 */
export function ImageViewBulkButton({
  collapsed,
  setAllCollapsed,
  restoreRow,
}: {
  /** 它上面那张图是否收起 */
  collapsed: boolean;
  setAllCollapsed: (collapsed: boolean) => void;
  /** 上方图片一起展开会把这一行挤出渲染范围：滚回去，行底落在原来的视口位置 */
  restoreRow: (bottom: number) => void;
}) {
  const { t } = useI18n();
  const anchoredToggle = useAnchoredToggle();
  const toggle = (button: HTMLElement) => {
    const timeline = button.closest('[data-enso="timeline"]');
    const row = button.closest('[data-nav-key]');
    const key = row?.getAttribute('data-nav-key') ?? '';
    const bottom = row?.getBoundingClientRect().bottom ?? 0;
    let restored = false;
    anchoredToggle(
      button,
      () => setAllCollapsed(!collapsed),
      () => {
        const current = timeline?.querySelector<HTMLElement>(
          `[data-nav-key="${CSS.escape(key)}"] [data-enso="image-view-bulk"]`
        );
        if (current) return current;
        if (!restored) restoreRow(bottom);
        restored = true;
        return null;
      }
    );
  };
  const Icon = collapsed ? ChevronsDown : ChevronsUp;
  return (
    <button
      type="button"
      data-enso="image-view-bulk"
      data-quote-skip=""
      onClick={(event) => toggle(event.currentTarget)}
      className="ml-5 flex min-h-6 select-none items-center gap-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
    >
      <Icon className="h-3 w-3" />
      <span>{t(collapsed ? 'Show all images' : 'Hide all images')}</span>
    </button>
  );
}
