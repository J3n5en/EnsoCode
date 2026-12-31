import { ChevronRight, Image as ImageIcon, ZoomIn } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EnsoCard } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';
import { formatBytes } from '@/lib/toolCards/render';
import {
  type ImageViewFacts,
  parseImageViewFacts,
  type ToolImage,
  toolImageSrc,
} from '@/lib/toolImage';
import { useSettingsStore } from '@/stores/settings';
import { ImageViewBulkMenu } from './ImageViewBulkMenu';
import { ZoomableImage } from './ZoomableImage';

function baseName(target: string): string {
  const parts = target.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) ?? target;
}

/** image_view 结果收起时的紧凑占位信息：文件名、像素尺寸、文件大小 */
export function imageViewCollapsedInfo(
  output: string | null,
  fallback?: string
): { name: string; meta: string[]; title?: string } {
  const facts = parseImageViewFacts(output);
  const target = facts?.path ?? fallback ?? '';
  const meta: string[] = [];
  if (facts?.width && facts.height) meta.push(`${facts.width} × ${facts.height}`);
  if (facts?.size !== null && facts?.size !== undefined) meta.push(formatBytes(facts.size));
  return {
    name: target ? baseName(target) : '',
    meta,
    ...(facts?.path ? { title: facts.path } : {}),
  };
}

/** image_view 结果图的紧凑占位：保留元信息，点击展开看大图 */
export function ImageViewPlaceholder({
  name,
  meta = [],
  title,
  onExpand,
}: {
  name?: string;
  meta?: string[];
  title?: string;
  onExpand: () => void;
}) {
  const { t } = useI18n();
  return (
    <ImageViewBulkMenu>
      <EnsoCard variant="rail" accent="neutral" className="p-0">
        <button
          type="button"
          data-enso="image-view-placeholder"
          title={title}
          onClick={onExpand}
          className="flex min-h-8 w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ImageIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate font-mono font-medium text-foreground">
            {name || t('Not set')}
          </span>
          {meta.length > 0 ? (
            <span className="min-w-0 truncate tabular-nums text-[11px]">{meta.join(' · ')}</span>
          ) : null}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-[11px]">
            {t('Show image')}
            <ChevronRight className="h-3 w-3" />
          </span>
        </button>
      </EnsoCard>
    </ImageViewBulkMenu>
  );
}

/** 工具结果的缩略图：只在挂载（展开）时拼 data URL；没有图或加载失败显示文字，不出破图 */
export function ToolImagePreview({
  image,
  alt,
  glassFacts,
}: {
  image?: ToolImage;
  alt?: string;
  /** 历史 image_view 有时仅返回图片。null 时从已加载的图片读取尺寸。 */
  glassFacts?: ImageViewFacts | null;
}) {
  const { t } = useI18n();
  const src = useMemo(() => toolImageSrc(image), [image]);
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState('');
  if (!src || failed) {
    return (
      <p data-slot="tool-image-missing" className="text-xs text-muted-foreground">
        {t('Image unavailable')}
      </p>
    );
  }
  if (glassFacts !== undefined) {
    const reported =
      glassFacts?.width && glassFacts.height ? `${glassFacts.width} × ${glassFacts.height}` : '';
    const size = glassFacts?.size != null ? formatBytes(glassFacts.size) : '';
    return (
      <ZoomableImage src={src} title={t('Zoom in')} frameClassName="block w-full max-w-full">
        <img
          src={src}
          alt={alt ?? ''}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          onLoad={
            !reported
              ? (event) => {
                  const { naturalWidth, naturalHeight } = event.currentTarget;
                  setDimensions(`${naturalWidth} × ${naturalHeight}`);
                }
              : undefined
          }
        />
        <span data-ui-slot="tool-media-zoom">
          <span title={glassFacts?.path ?? undefined}>
            {[reported || dimensions, size].filter(Boolean).join(' · ')}
          </span>
          <span className="ml-auto inline-flex items-center gap-1">
            {t('Zoom in')}
            <ZoomIn aria-hidden="true" className="size-3.5" />
          </span>
        </span>
      </ZoomableImage>
    );
  }
  return (
    <ZoomableImage
      src={src}
      alt={alt}
      lazy
      onError={() => setFailed(true)}
      frameClassName="block max-w-full"
      className="block max-h-64 max-w-full rounded-lg border border-border/50 bg-muted/25 object-contain"
    />
  );
}

/** 普通会话 image_view 展开后的详情：缩略图 + 路径、像素尺寸、大小 */
export function ImageViewResult({
  image,
  output,
  fallbackPath,
}: {
  image?: ToolImage;
  output: string | null;
  fallbackPath?: string;
}) {
  const { t } = useI18n();
  const glass = useSettingsStore((s) => s.uiStyle === 'liquid-glass');
  const facts = useMemo(() => parseImageViewFacts(output), [output]);
  const rows: [string, string][] = [];
  if (facts?.path) rows.push([t('Path'), facts.path]);
  if (facts?.width && facts.height)
    rows.push([t('Dimensions'), `${facts.width} × ${facts.height}`]);
  if (facts?.size !== null && facts?.size !== undefined)
    rows.push([t('File size'), formatBytes(facts.size)]);
  return (
    <div data-slot="image-view" data-ui-slot="tool-media-frame" className="space-y-2 px-3 py-2">
      <ToolImagePreview
        image={image}
        alt={facts?.path ?? fallbackPath ?? ''}
        glassFacts={glass ? facts : undefined}
      />
      {rows.length > 0 ? (
        <dl data-ui-slot="tool-media-meta" className="space-y-0.5 text-xs">
          {rows.map(([label, value]) => (
            <div key={label} className="flex min-w-0 gap-2">
              <dt className="shrink-0 text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-all font-mono">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}
