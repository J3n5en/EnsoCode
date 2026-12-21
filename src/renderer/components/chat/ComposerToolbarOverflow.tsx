import {
  COMPOSER_TOOLBAR_MAX_SPACERS,
  type ComposerToolbarActionId,
  type ComposerToolbarItemId,
  type ComposerToolbarPluginExtras,
  type ComposerToolbarSpacerKey,
  insertComposerToolbarSpacer,
  isComposerToolbarPinned,
  isSpacerKey,
  materializeComposerToolbar,
  pinComposerToolbarItem,
  removeComposerToolbarSpacer,
  resolveComposerToolbarOrder,
  unpinComposerToolbarItem,
} from '@shared/composerToolbar';
import { Ellipsis, GripVertical, Pencil, Pin, PinOff, Plus, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useRef, useState } from 'react';
import { Popover, PopoverPopup, PopoverTrigger } from '@/components/ui/popover';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';

export const COMPOSER_TOOLBAR_ITEM_LABEL_KEYS: Record<ComposerToolbarItemId, string> = {
  preset: 'Preset',
  worktree: 'Worktree',
  'plan-mode': 'Plan',
  'approval-mode': 'Approval mode',
  model: 'Model',
  learn: 'Learn',
  'add-image': 'Add image',
};

type OverflowRow =
  | { kind: 'item'; id: ComposerToolbarActionId; node: ReactNode }
  | { kind: 'spacer'; id: ComposerToolbarSpacerKey };

const iconButtonClass =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-accent disabled:opacity-40';

/**
 * composer 工具行的「更多」popover：列出全部按钮（功能与 pin 在外面时一致），
 * 每行可 pin/unpin，拖动左侧把手排序。编辑模式可插入或删除弹性空白。
 * pin 状态不决定按钮是否可用——popover 里始终渲染完整按钮。
 */
export function ComposerToolbarOverflow({
  renderItem,
  pluginExtras,
}: {
  /** 按 id 渲染按钮本体；不可用的项（如子会话的预设锁、无 Plan 能力、未启用的插件）返回 null，该行隐藏 */
  renderItem: (id: ComposerToolbarActionId) => ReactNode;
  pluginExtras?: ComposerToolbarPluginExtras;
}) {
  const { t } = useI18n();
  const composerToolbar = useSettingsStore((state) => state.composerToolbar);
  const setComposerToolbar = useSettingsStore((state) => state.setComposerToolbar);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropGap, setDropGap] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const effectiveOrder = resolveComposerToolbarOrder(composerToolbar, pluginExtras);
  const rows: OverflowRow[] = [];
  for (const entry of effectiveOrder) {
    if (isSpacerKey(entry)) {
      rows.push({ kind: 'spacer', id: entry });
      continue;
    }
    const node = renderItem(entry);
    if (node === null || node === undefined || node === false) continue;
    rows.push({ kind: 'item', id: entry, node });
  }
  if (rows.length === 0) return null;

  const canInsertSpacer = effectiveOrder.filter(isSpacerKey).length < COMPOSER_TOOLBAR_MAX_SPACERS;

  const commitDrop = (targetIndex: number) => {
    if (dragIndex === null) return;
    const id = rows[dragIndex]?.id;
    if (id) {
      const base = materializeComposerToolbar(composerToolbar, pluginExtras);
      const targetRow = targetIndex < rows.length ? rows[targetIndex] : undefined;
      const order = base.order.filter((entry) => entry !== id);
      // 拖到自己这一行上方时保持原位，不能因为目标项已被过滤掉就甩到末尾
      const insertAt =
        targetRow === undefined
          ? order.length
          : targetRow.id === id
            ? Math.min(Math.max(base.order.indexOf(id), 0), order.length)
            : order.indexOf(targetRow.id);
      order.splice(insertAt === -1 ? order.length : insertAt, 0, id);
      setComposerToolbar({ ...base, order });
    }
    setDragIndex(null);
    setDropGap(null);
  };

  const insertAfter = (id: OverflowRow['id']) => {
    const base = materializeComposerToolbar(composerToolbar, pluginExtras);
    const at = base.order.indexOf(id);
    if (at === -1) return;
    setComposerToolbar(insertComposerToolbarSpacer(base, at + 1));
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setEditing(false);
          setDragIndex(null);
          setDropGap(null);
        }
      }}
    >
      <PopoverTrigger
        aria-label={t('More toolbar buttons')}
        title={t('More toolbar buttons')}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground max-md:size-[32px]"
      >
        <Ellipsis className="h-3.5 w-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" className="w-64 [&_[data-slot=popover-viewport]]:p-1">
        <div className="px-2 pb-1 pt-1.5 text-[11px] text-muted-foreground">
          {editing
            ? t('Edit mode: drag to reorder, insert or remove spacers')
            : t('Pin buttons to the toolbar, drag to reorder')}
        </div>
        <div ref={listRef} data-composer-toolbar-overflow="">
          {rows.map((row, index) => (
            <div key={row.id}>
              {dragIndex !== null && dropGap === index && (
                <div className="mx-2 my-0.5 h-0.5 rounded-full bg-primary" />
              )}
              {row.kind === 'spacer' && !editing ? (
                <div className="flex h-5 items-center" aria-hidden>
                  <div className="mx-2 w-full border-t border-dashed" />
                </div>
              ) : (
                <div
                  onDragOver={(event) => {
                    if (dragIndex === null) return;
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const before = event.clientY < rect.top + rect.height / 2;
                    setDropGap(before ? index : index + 1);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    commitDrop(dropGap ?? index);
                  }}
                  className={cn(
                    'flex items-center gap-1 rounded-md px-1 py-0.5',
                    dragIndex === index && 'opacity-40'
                  )}
                >
                  <span
                    role="button"
                    tabIndex={-1}
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', row.id);
                      setDragIndex(index);
                    }}
                    onDragEnd={() => {
                      setDragIndex(null);
                      setDropGap(null);
                    }}
                    aria-label={t('Drag to reorder')}
                    className="shrink-0 cursor-grab text-muted-foreground/50 hover:text-foreground active:cursor-grabbing"
                  >
                    <GripVertical className="h-3.5 w-3.5" />
                  </span>
                  <div className="flex min-w-0 flex-1 items-center [&_[data-slot=popover-trigger]]:w-full">
                    {row.kind === 'spacer' ? (
                      <div className="mx-2 flex h-5 min-w-0 flex-1 items-center justify-center rounded border border-dashed border-muted-foreground/40 text-[11px] text-muted-foreground">
                        {t('Flexible space')}
                      </div>
                    ) : (
                      row.node
                    )}
                  </div>
                  {editing && row.kind === 'item' && (
                    <button
                      type="button"
                      aria-label={t('Insert flexible space')}
                      title={t('Insert flexible space')}
                      disabled={!canInsertSpacer}
                      onClick={() => insertAfter(row.id)}
                      className={cn(iconButtonClass, 'text-muted-foreground')}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {row.kind === 'item' ? (
                    <button
                      type="button"
                      aria-label={
                        isComposerToolbarPinned(composerToolbar, row.id)
                          ? t('Unpin from toolbar')
                          : t('Pin to toolbar')
                      }
                      title={
                        isComposerToolbarPinned(composerToolbar, row.id)
                          ? t('Unpin from toolbar')
                          : t('Pin to toolbar')
                      }
                      data-pin-item={row.id}
                      data-pinned={
                        isComposerToolbarPinned(composerToolbar, row.id) ? 'true' : 'false'
                      }
                      onClick={() =>
                        setComposerToolbar(
                          isComposerToolbarPinned(composerToolbar, row.id)
                            ? unpinComposerToolbarItem(composerToolbar, row.id, pluginExtras)
                            : pinComposerToolbarItem(composerToolbar, row.id, pluginExtras)
                        )
                      }
                      className={cn(
                        iconButtonClass,
                        isComposerToolbarPinned(composerToolbar, row.id)
                          ? 'text-foreground'
                          : 'text-muted-foreground/50'
                      )}
                    >
                      {isComposerToolbarPinned(composerToolbar, row.id) ? (
                        <Pin className="h-3.5 w-3.5" />
                      ) : (
                        <PinOff className="h-3.5 w-3.5" />
                      )}
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={t('Remove flexible space')}
                      title={t('Remove flexible space')}
                      onClick={() =>
                        setComposerToolbar(removeComposerToolbarSpacer(composerToolbar, row.id))
                      }
                      className={cn(iconButtonClass, 'text-muted-foreground')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
          {dragIndex !== null && dropGap === rows.length && (
            <div className="mx-2 my-0.5 h-0.5 rounded-full bg-primary" />
          )}
        </div>
        <div className="flex justify-end px-1 pt-1 pb-0.5">
          <button
            type="button"
            onClick={() => setEditing((value) => !value)}
            className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Pencil className="h-3 w-3" />
            {editing ? t('Done editing') : t('Edit toolbar layout')}
          </button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
