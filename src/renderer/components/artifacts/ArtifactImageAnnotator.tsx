import type { ArtifactCommentThread, ArtifactSelection } from '@shared/artifacts';
import { useRef, useState } from 'react';
import { useI18n } from '@/i18n';

interface RectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function cropImageRegion(img: HTMLImageElement, rect: RectBox): string | undefined {
  try {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return undefined;
    const sx = Math.round(rect.x * nw);
    const sy = Math.round(rect.y * nh);
    const sw = Math.max(1, Math.round(rect.width * nw));
    const sh = Math.max(1, Math.round(rect.height * nh));
    const scale = Math.min(1, 480 / Math.max(sw, sh));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sw * scale));
    canvas.height = Math.max(1, Math.round(sh * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

export function ArtifactImageAnnotator({
  src,
  alt,
  threads,
  annotateMode,
  onSelectRegion,
}: {
  src: string;
  alt: string;
  threads: readonly ArtifactCommentThread[];
  annotateMode: boolean;
  onSelectRegion: (selection: Extract<ArtifactSelection, { kind: 'image' }>) => void;
}) {
  const { t } = useI18n();
  const imgRef = useRef<HTMLImageElement>(null);
  const [drag, setDrag] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const imageThreads = threads.filter(
    (
      item
    ): item is ArtifactCommentThread & {
      selection: Extract<ArtifactSelection, { kind: 'image' }>;
    } => item.selection.kind === 'image' && item.status !== 'resolved'
  );

  const toNormalized = (clientX: number, clientY: number) => {
    const el = imgRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (clientY - r.top) / r.height)),
    };
  };

  const dragRect: RectBox | null = drag
    ? {
        x: Math.min(drag.startX, drag.curX),
        y: Math.min(drag.startY, drag.curY),
        width: Math.abs(drag.curX - drag.startX),
        height: Math.abs(drag.curY - drag.startY),
      }
    : null;

  return (
    <div className="flex flex-col items-center justify-center gap-2 p-4">
      {annotateMode && (
        <div className="text-xs text-muted-foreground">
          {t('Drag on the image to select a region to comment')}
        </div>
      )}
      <div
        className={`relative inline-block max-w-full select-none ${annotateMode ? 'cursor-crosshair' : ''}`}
        onMouseDown={(e) => {
          if (!annotateMode || e.button !== 0) return;
          const pt = toNormalized(e.clientX, e.clientY);
          if (pt) setDrag({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
        }}
        onMouseMove={(e) => {
          if (!drag) return;
          const pt = toNormalized(e.clientX, e.clientY);
          if (pt) setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
        }}
        onMouseUp={() => {
          if (!drag || !dragRect) return;
          const rect = dragRect;
          setDrag(null);
          if (rect.width < 0.02 || rect.height < 0.02) return;
          const croppedDataUrl = imgRef.current ? cropImageRegion(imgRef.current, rect) : undefined;
          onSelectRegion({
            kind: 'image',
            ...rect,
            ...(croppedDataUrl ? { croppedDataUrl } : {}),
          });
        }}
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          draggable={false}
          className="block max-h-[70vh] max-w-full rounded-lg border border-border object-contain"
        />
        {imageThreads.map((thread, index) => (
          <div
            key={thread.id}
            title={thread.replies[0]?.body ?? ''}
            className="pointer-events-none absolute rounded border-2 border-primary bg-primary/15"
            style={{
              left: `${thread.selection.x * 100}%`,
              top: `${thread.selection.y * 100}%`,
              width: `${thread.selection.width * 100}%`,
              height: `${thread.selection.height * 100}%`,
            }}
          >
            <span className="absolute -top-2.5 -left-2.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground shadow">
              {index + 1}
            </span>
          </div>
        ))}
        {dragRect && (
          <div
            className="pointer-events-none absolute rounded border-2 border-dashed border-primary bg-primary/20"
            style={{
              left: `${dragRect.x * 100}%`,
              top: `${dragRect.y * 100}%`,
              width: `${dragRect.width * 100}%`,
              height: `${dragRect.height * 100}%`,
            }}
          />
        )}
      </div>
    </div>
  );
}
