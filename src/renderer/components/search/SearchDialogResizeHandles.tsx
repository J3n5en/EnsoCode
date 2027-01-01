import type { MouseEvent as ReactMouseEvent } from 'react';
import { cn } from '@/lib/utils';
import type {
  SearchDialogResizeEdge,
  SearchDialogSize,
  SearchDialogViewport,
} from './searchDialogSize';

const CURSOR_BY_EDGE: Record<SearchDialogResizeEdge, string> = {
  n: 'cursor-ns-resize',
  s: 'cursor-ns-resize',
  e: 'cursor-ew-resize',
  w: 'cursor-ew-resize',
  ne: 'cursor-nesw-resize',
  sw: 'cursor-nesw-resize',
  nw: 'cursor-nwse-resize',
  se: 'cursor-nwse-resize',
};

const HANDLES: ReadonlyArray<{ edge: SearchDialogResizeEdge; className: string }> = [
  { edge: 'n', className: '-top-1.5 right-3 left-3 h-2' },
  { edge: 's', className: '-bottom-1.5 right-3 left-3 h-2' },
  { edge: 'w', className: 'top-3 bottom-3 -left-1.5 w-2' },
  { edge: 'e', className: 'top-3 bottom-3 -right-1.5 w-2' },
  { edge: 'nw', className: '-top-1.5 -left-1.5 size-3' },
  { edge: 'ne', className: '-top-1.5 -right-1.5 size-3' },
  { edge: 'sw', className: '-bottom-1.5 -left-1.5 size-3' },
  { edge: 'se', className: '-bottom-1.5 -right-1.5 size-3' },
];

export function SearchDialogResizeHandles({
  size,
  viewport,
  activeEdge,
  onStart,
  onReset,
}: {
  size: SearchDialogSize;
  viewport: SearchDialogViewport;
  activeEdge: SearchDialogResizeEdge | null;
  onStart: (event: ReactMouseEvent<HTMLDivElement>, edge: SearchDialogResizeEdge) => void;
  onReset: () => void;
}) {
  // 弹窗在视口里水平/垂直居中；手柄层与弹窗同级，避免被弹窗自身的 overflow:hidden 裁剪。
  const left = Math.max(0, (viewport.width - size.width) / 2);
  const top = Math.max(0, (viewport.height - size.height) / 2);
  return (
    <>
      <div
        aria-hidden="true"
        data-search-dialog-resize-layer=""
        className="pointer-events-none fixed z-[60]"
        style={{ left, top, width: size.width, height: size.height }}
      >
        {HANDLES.map(({ edge, className }) => (
          <div
            key={edge}
            data-search-dialog-resize={edge}
            className={cn('pointer-events-auto absolute', CURSOR_BY_EDGE[edge], className)}
            onMouseDown={(event) => onStart(event, edge)}
            onDoubleClick={onReset}
          />
        ))}
      </div>
      {activeEdge && (
        <div
          aria-hidden="true"
          data-search-dialog-resize-overlay=""
          className={cn('fixed inset-0 z-[70]', CURSOR_BY_EDGE[activeEdge])}
        />
      )}
    </>
  );
}
