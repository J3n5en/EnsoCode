import { nativeCaptionInsetCss } from '@shared/windowControls';
import { Download, ImageDown, Maximize2, Minimize2, Minus, Plus, RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWindowChromeKind } from '@/components/app/WindowChrome';
import { addToast } from '@/components/ui/toast';
import { useColorScheme } from '@/hooks/useColorScheme';
import { useOverlayGuard } from '@/hooks/useOverlayGuard';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';
import {
  absolutizeEmTextPositions,
  downloadFile,
  exportMermaidPng,
  exportMermaidSvg,
  inlinePresentationAttrs,
  materializeMarkers,
  PRESENTATION_PROPS,
  rasterizeSvg,
  removeSvgStyleElements,
  resolveContextPaints,
  serializeSvgElement,
} from './mermaidExport';
import {
  decorateMermaidSvg,
  MERMAID_OFFSCREEN_HOST_STYLE,
  mermaidConfig,
  neutralizeMermaidLinks,
} from './mermaidSvg';

interface MermaidAPI {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, code: string, container?: Element) => Promise<{ svg: string }>;
}

let mermaidPromise: Promise<MermaidAPI> | null = null;
let mermaidInstance: MermaidAPI | null = null;
let renderLock: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

async function getMermaid(): Promise<MermaidAPI> {
  if (mermaidInstance) return mermaidInstance;
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => {
        mermaidInstance = mod.default as unknown as MermaidAPI;
        return mermaidInstance;
      })
      .catch((err) => {
        mermaidPromise = null; // 失败不缓存，允许重试
        throw err;
      });
  }
  return mermaidPromise;
}

function withRenderLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = renderLock.then(fn, fn);
  renderLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function readComputedPresentation(el: Element): Record<string, string> {
  const style = getComputedStyle(el);
  const out: Record<string, string> = {};
  for (const prop of PRESENTATION_PROPS) out[prop] = style.getPropertyValue(prop).trim();
  return out;
}

function readMarkerPlacement(el: Element, which: 'start' | 'end') {
  const geom = el as SVGGeometryElement;
  if (typeof geom.getTotalLength !== 'function' || typeof geom.getPointAtLength !== 'function')
    return null;
  let len = 0;
  try {
    len = geom.getTotalLength();
  } catch {
    return null;
  }
  if (!Number.isFinite(len) || len <= 0) return null;
  const eps = Math.min(1, len);
  const tipAt = which === 'end' ? len : 0;
  const sideAt = which === 'end' ? Math.max(0, len - eps) : Math.min(len, eps);
  const tip = geom.getPointAtLength(tipAt);
  const side = geom.getPointAtLength(sideAt);
  const dx = which === 'end' ? tip.x - side.x : side.x - tip.x;
  const dy = which === 'end' ? tip.y - side.y : side.y - tip.y;
  const mag = Math.hypot(dx, dy);
  if (!Number.isFinite(tip.x) || !Number.isFinite(tip.y)) return null;
  if (mag < 1e-6) return { x: tip.x, y: tip.y, dx: 1, dy: 0 };
  return { x: tip.x, y: tip.y, dx: dx / mag, dy: dy / mag };
}

/** 离屏 SVG 挂进文档后才能算出 <style> 里的颜色；算完再摘掉样式表，文件才能脱离浏览器 */
function inlineOffscreenSvg(svg: Element): void {
  svg.getBoundingClientRect();
  inlinePresentationAttrs(svg, readComputedPresentation);
  resolveContextPaints(svg, readComputedPresentation);
  absolutizeEmTextPositions(svg);
  materializeMarkers(svg, readMarkerPlacement);
  removeSvgStyleElements(svg);
}

/** 挂到 document.body 再画，避免 flowchart htmlLabels 读 firstChild 时空指针 */
async function renderMermaidSvg(
  code: string,
  theme: string,
  extraConfig: Record<string, unknown> = {},
  inline = false
): Promise<string> {
  return withRenderLock(async () => {
    const mermaid = await getMermaid();
    mermaid.initialize({ ...mermaidConfig(theme), ...extraConfig });

    const id = `ensoMermaid${++renderSeq}`;
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = MERMAID_OFFSCREEN_HOST_STYLE;
    document.body.appendChild(host);
    try {
      const { svg } = await mermaid.render(id, code, host);
      const markup = decorateMermaidSvg(neutralizeMermaidLinks(svg));
      if (!inline) return markup;
      host.innerHTML = markup;
      const svgEl = host.querySelector('svg');
      if (!svgEl) throw new Error('No svg');
      inlineOffscreenSvg(svgEl);
      return serializeSvgElement(svgEl);
    } finally {
      host.remove();
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    }
  });
}

const ZOOM_STEP = 0.1;
const PNG_BACKGROUND = { dark: '#1f2020', default: '#ffffff' } as const;
const MIN_ZOOM = 0.1;

export function MermaidRenderer({
  code,
  streaming = false,
  className,
}: {
  code: string;
  streaming?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  // Windows 原生窗口按钮压在 web 内容之上且吃掉点击，全屏顶栏要让出那块占位
  const windows = useWindowChromeKind() === 'windows';
  const containerRef = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  useOverlayGuard(isFullscreen);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const panStartRef = useRef({ x: 0, y: 0 });
  const svgContentRef = useRef<HTMLDivElement>(null);
  const hasDraggedRef = useRef(false);

  const resolvedTheme = useColorScheme();
  const mermaidTheme = resolvedTheme === 'dark' ? 'dark' : 'default';

  useEffect(() => {
    if (streaming) {
      setSvg(null);
      setError(null);
      return;
    }

    let cancelled = false;
    const renderDiagram = async () => {
      if (!code.trim()) {
        setSvg(null);
        setError(null);
        return;
      }
      try {
        const renderedSvg = await renderMermaidSvg(code, mermaidTheme);
        if (!cancelled) {
          setSvg(renderedSvg);
          setError(null);
          setZoom(1);
          setPan({ x: 0, y: 0 });
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Mermaid render failed');
          setSvg(null);
        }
      }
    };

    void renderDiagram();
    return () => {
      cancelled = true;
    };
  }, [code, mermaidTheme, streaming]);

  const handleZoomIn = useCallback(() => setZoom((prev) => prev + ZOOM_STEP), []);
  const handleZoomOut = useCallback(
    () => setZoom((prev) => Math.max(prev - ZOOM_STEP, MIN_ZOOM)),
    []
  );
  const handleReset = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);
  const handleExitFullscreen = useCallback(() => {
    setIsFullscreen(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleEnterFullscreen = useCallback(() => {
    setIsFullscreen(true);
    requestAnimationFrame(() => {
      const content = svgContentRef.current;
      const target = content?.firstElementChild as HTMLElement | null | undefined;
      if (!content || !target?.offsetWidth || !target.offsetHeight) return;
      const padding = 24;
      // offset 尺寸不含 transform，避免沿用内联视图的缩放导致适配偏大、长图顶部被裁
      const fitScale = Math.min(
        (content.clientWidth - padding * 2) / target.offsetWidth,
        (content.clientHeight - padding * 2) / target.offsetHeight
      );
      setZoom(Math.round(fitScale * 100) / 100);
      setPan({ x: 0, y: 0 });
    });
  }, []);

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      if (!isFullscreen) return;
      e.preventDefault();
      const delta = e.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP;
      setZoom((prev) => Math.round(Math.max(prev + delta, MIN_ZOOM) * 100) / 100);
    },
    [isFullscreen]
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (!isFullscreen || e.button !== 0) return;
      setIsDragging(true);
      hasDraggedRef.current = false;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      panStartRef.current = { ...pan };
    },
    [isFullscreen, pan]
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isDragging) return;
      const dx = e.clientX - dragStartRef.current.x;
      const dy = e.clientY - dragStartRef.current.y;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) hasDraggedRef.current = true;
      setPan({ x: panStartRef.current.x + dx, y: panStartRef.current.y + dy });
    },
    [isDragging]
  );

  const handleMouseUp = useCallback(() => setIsDragging(false), []);
  const handleFullscreenContentClick = useCallback((e: React.SyntheticEvent) => {
    e.stopPropagation();
  }, []);
  const handleFullscreenOverlayClick = useCallback(() => {
    if (!hasDraggedRef.current) handleExitFullscreen();
  }, [handleExitFullscreen]);

  const handleExportSvg = useCallback(async () => {
    const result = await exportMermaidSvg({
      currentSvg: () => {
        const svgEl = containerRef.current?.querySelector('svg');
        return svgEl ? serializeSvgElement(svgEl) : null;
      },
      rerender: async () => renderMermaidSvg(code, mermaidTheme, { htmlLabels: false }, true),
      download: downloadFile,
    });
    if (result.kind === 'failed') {
      addToast({ type: 'error', title: t('Export failed') });
    }
  }, [code, mermaidTheme, t]);

  const handleExportPng = useCallback(async () => {
    const result = await exportMermaidPng({
      currentSvg: () => {
        const svgEl = containerRef.current?.querySelector('svg');
        return svgEl ? serializeSvgElement(svgEl) : null;
      },
      rerender: async () => renderMermaidSvg(code, mermaidTheme, { htmlLabels: false }, true),
      rasterize: (markup, width, height, scale) =>
        rasterizeSvg(markup, width, height, scale, PNG_BACKGROUND[mermaidTheme]),
      download: downloadFile,
    });
    if (result.kind === 'failed') {
      addToast({ type: 'error', title: t('Export failed') });
    } else if (result.kind === 'svg') {
      addToast({
        type: 'warning',
        title:
          result.reason === 'too-large'
            ? t('Diagram is too large for PNG, exported SVG instead')
            : t('PNG export failed, exported SVG instead'),
      });
    }
  }, [code, mermaidTheme, t]);

  const zoomControls = (size: 'sm' | 'md') => {
    const box = size === 'sm' ? 'h-6 w-6' : 'h-7 w-7';
    const icon = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4';
    const pct = size === 'sm' ? 'h-6 min-w-[2.5rem]' : 'h-7 min-w-[3rem]';
    return (
      <div className="flex items-center gap-1 rounded-md border border-border bg-background/95 p-1 shadow-sm">
        <button
          type="button"
          onClick={handleZoomIn}
          className={cn(
            'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
            box
          )}
          title={t('Zoom in')}
        >
          <Plus className={icon} />
        </button>
        <button
          type="button"
          onClick={handleReset}
          className={cn(
            'flex items-center justify-center rounded text-xs transition-colors hover:bg-accent hover:text-accent-foreground',
            pct
          )}
          title={t('Reset zoom')}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={handleZoomOut}
          disabled={zoom <= MIN_ZOOM}
          className={cn(
            'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
            box,
            zoom <= MIN_ZOOM && 'cursor-not-allowed opacity-50'
          )}
          title={t('Zoom out')}
        >
          <Minus className={icon} />
        </button>
        {zoom !== 1 && (
          <button
            type="button"
            onClick={handleReset}
            className={cn(
              'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
              box
            )}
            title={t('Fit to original size')}
          >
            <RotateCcw className={icon} />
          </button>
        )}
        <div className="mx-0.5 h-4 w-px bg-border" />
        <button
          type="button"
          onClick={handleExportSvg}
          className={cn(
            'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
            box
          )}
          title={t('Export SVG')}
        >
          <Download className={icon} />
        </button>
        <button
          type="button"
          onClick={() => void handleExportPng()}
          className={cn(
            'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
            box
          )}
          title={t('Export PNG')}
        >
          <ImageDown className={icon} />
        </button>
        {isFullscreen ? (
          <button
            type="button"
            onClick={handleExitFullscreen}
            className={cn(
              'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
              box
            )}
            title={t('Exit fullscreen')}
          >
            <Minimize2 className={icon} />
          </button>
        ) : (
          <button
            type="button"
            onClick={handleEnterFullscreen}
            className={cn(
              'flex items-center justify-center rounded text-sm transition-colors hover:bg-accent hover:text-accent-foreground',
              box
            )}
            title={t('View fullscreen')}
          >
            <Maximize2 className={icon} />
          </button>
        )}
      </div>
    );
  };

  if (error) {
    return (
      <div className={cn('overflow-x-auto rounded-lg border border-destructive/50', className)}>
        <div className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span>{t('Mermaid render error')}</span>
        </div>
        <pre className="p-4 text-sm">
          <code className="block font-mono leading-relaxed text-muted-foreground">{code}</code>
        </pre>
        <div className="border-t border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {error}
        </div>
      </div>
    );
  }

  if (!svg) {
    return (
      <div
        className={cn(
          'flex items-center justify-center rounded-lg border border-border bg-muted/30 p-8',
          className
        )}
      >
        <div className="text-sm text-muted-foreground">{t('Loading Mermaid diagram...')}</div>
      </div>
    );
  }

  return (
    <div
      className={cn('relative rounded-lg border border-border bg-muted/30', className)}
      style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
    >
      <div
        ref={containerRef}
        className={cn(
          'max-h-[min(50vh,20rem)] overflow-hidden [overflow-anchor:none]',
          isFullscreen && (isDragging ? 'cursor-grabbing' : 'cursor-grab')
        )}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onDoubleClick={isFullscreen ? undefined : handleEnterFullscreen}
      >
        <div
          className="origin-center transition-transform duration-100 ease-out"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
        >
          <div
            className="p-4"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: mermaid 输出的 SVG
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>

      <div className="absolute right-2 bottom-2">{zoomControls('sm')}</div>

      {isFullscreen && (
        <div
          className="fixed inset-0 flex select-none flex-col bg-background"
          style={{ zIndex: Z_INDEX.TOAST }}
          data-enso-float=""
          onClick={handleFullscreenOverlayClick}
          onKeyDown={(e) => {
            if (e.key === 'Escape') handleExitFullscreen();
          }}
        >
          <div
            className="relative z-10 flex shrink-0 items-center justify-between border-b border-border bg-muted/30 px-4 py-2"
            style={windows ? { paddingRight: nativeCaptionInsetCss('1rem') } : undefined}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <span className="text-sm font-medium text-muted-foreground">
              {t('Mermaid preview')}
            </span>
            <button
              type="button"
              onClick={handleExitFullscreen}
              className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background/95 text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
              title={t('Exit fullscreen')}
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={svgContentRef}
              className={cn(
                'flex min-h-0 flex-1 select-none overflow-hidden',
                isDragging ? 'cursor-grabbing' : 'cursor-grab'
              )}
              onWheel={handleWheel}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
              onClick={handleFullscreenContentClick}
              onKeyDown={handleFullscreenContentClick}
            >
              <div
                className="m-auto origin-center transition-transform duration-100 ease-out"
                style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
              >
                <div
                  className="p-4"
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: mermaid 输出的 SVG
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              </div>
            </div>
            <div className="absolute right-4 bottom-4">{zoomControls('md')}</div>
          </div>
        </div>
      )}
    </div>
  );
}
