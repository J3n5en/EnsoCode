import type { ArtifactSelection } from '@shared/artifacts';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useColorScheme } from '@/hooks/useColorScheme';
import { cn } from '@/lib/utils';
import { VIZ_EXPORT_TIMEOUT_MS, type VizTheme } from '../chat/htmlViz';
import {
  ARTIFACT_HTML_SHELL,
  type ArtifactImageFormat,
  type ArtifactImageReply,
  artifactSaveImageMessage,
  artifactThemeMessage,
  buildArtifactHtmlDocument,
  parseArtifactImageReply,
} from './artifactHtml';

/** 沙箱内层异步导出 PNG / SVG 的命令式接口 */
export interface ArtifactHtmlFrameApi {
  requestImage: (id: number, format: ArtifactImageFormat) => Promise<ArtifactImageReply>;
}

interface PendingArtifactImage {
  format: ArtifactImageFormat;
  sent: boolean;
  resolve: (reply: ArtifactImageReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ArtifactHtmlFrameProps {
  code: string;
  title: string;
  inline?: boolean;
  pickMode?: boolean;
  paramValues?: Readonly<Record<string, string>>;
  className?: string;
  apiRef?: React.MutableRefObject<ArtifactHtmlFrameApi | null>;
  onTextSelection?: (selection: Extract<ArtifactSelection, { kind: 'text' }>) => void;
  onElementPick?: (selection: Extract<ArtifactSelection, { kind: 'html_element' }>) => void;
  onError?: (message: string) => void;
}

export function ArtifactHtmlFrame({
  code,
  title,
  inline = false,
  pickMode = false,
  paramValues,
  className,
  apiRef,
  onTextSelection,
  onElementPick,
  onError,
}: ArtifactHtmlFrameProps) {
  const theme: VizTheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  const frameRef = useRef<HTMLIFrameElement>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const pickModeRef = useRef(pickMode);
  pickModeRef.current = pickMode;
  const paramsRef = useRef(paramValues);
  paramsRef.current = paramValues;
  const onTextRef = useRef(onTextSelection);
  onTextRef.current = onTextSelection;
  const onElementRef = useRef(onElementPick);
  onElementRef.current = onElementPick;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const pendingRef = useRef(new Map<number, PendingArtifactImage>());
  const shellReadyRef = useRef(false);

  const rejectAllPending = useCallback((reason: string) => {
    const pending = pendingRef.current;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  }, []);

  const requestImage = useCallback((id: number, format: ArtifactImageFormat) => {
    return new Promise<ArtifactImageReply>((resolve, reject) => {
      const win = frameRef.current?.contentWindow;
      if (!win) {
        reject(new Error('frame-unavailable'));
        return;
      }
      const timer = setTimeout(() => {
        pendingRef.current.delete(id);
        reject(new Error('export-timeout'));
      }, VIZ_EXPORT_TIMEOUT_MS);
      const sent = shellReadyRef.current;
      pendingRef.current.set(id, { format, sent, resolve, reject, timer });
      if (sent) {
        const targetOrigin =
          window.location.origin && window.location.origin !== 'null'
            ? window.location.origin
            : '*';
        win.postMessage(artifactSaveImageMessage(id, format), targetOrigin);
      }
    });
  }, []);

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = { requestImage };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, requestImage]);

  useEffect(() => () => rejectAllPending('frame-unmounted'), [rejectAllPending]);

  const [height, setHeight] = useState<number>(inline ? 220 : 0);
  const [doc, setDoc] = useState(() => ({
    code,
    inline,
    srcdoc: buildArtifactHtmlDocument({ code, theme, inline }),
  }));
  if (doc.code !== code || doc.inline !== inline) {
    setDoc({ code, inline, srcdoc: buildArtifactHtmlDocument({ code, theme, inline }) });
  }

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const expectedOrigin =
      window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
    const onMessage = (event: MessageEvent) => {
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      if (expectedOrigin !== '*' && event.origin !== expectedOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      const imageReply = parseArtifactImageReply(data);
      if (imageReply) {
        const entry = pendingRef.current.get(imageReply.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRef.current.delete(imageReply.id);
          entry.resolve(imageReply);
        }
        return;
      }
      switch (data.type) {
        case 'enso-artifact-ready':
          shellReadyRef.current = true;
          frame.contentWindow.postMessage(
            { type: 'enso-artifact-init', srcdoc: doc.srcdoc, theme: themeRef.current },
            expectedOrigin
          );
          frame.contentWindow.postMessage(artifactThemeMessage(themeRef.current), expectedOrigin);
          frame.contentWindow.postMessage(
            { type: 'enso-artifact-pick-mode', enabled: pickModeRef.current },
            expectedOrigin
          );
          if (paramsRef.current) {
            frame.contentWindow.postMessage(
              { type: 'enso-artifact-params', values: paramsRef.current },
              expectedOrigin
            );
          }
          for (const [id, entry] of pendingRef.current) {
            if (entry.sent) continue;
            entry.sent = true;
            frame.contentWindow.postMessage(
              artifactSaveImageMessage(id, entry.format),
              expectedOrigin
            );
          }
          break;
        case 'enso-artifact-height':
          if (typeof data.height === 'number' && Number.isFinite(data.height)) {
            setHeight(Math.min(1200, Math.max(100, Math.ceil(data.height))));
          }
          break;
        case 'enso-artifact-error':
          if (typeof data.message === 'string') onErrorRef.current?.(data.message);
          break;
        case 'enso-artifact-selection':
          if (typeof data.quote === 'string' && data.quote.trim()) {
            onTextRef.current?.({ kind: 'text', quote: data.quote.trim() });
          }
          break;
        case 'enso-artifact-element':
          if (typeof data.tagName === 'string' && typeof data.selector === 'string') {
            onElementRef.current?.({
              kind: 'html_element',
              tagName: data.tagName,
              selector: data.selector,
              quote: typeof data.quote === 'string' ? data.quote : '',
              ...(typeof data.sourceOffset === 'number' ? { sourceOffset: data.sourceOffset } : {}),
              ...(typeof data.sourceLine === 'number' ? { sourceLine: data.sourceLine } : {}),
              ...(Array.isArray(data.extraOffsets) && data.extraOffsets.length > 0
                ? {
                    extraOffsets: data.extraOffsets.filter(
                      (v): v is number => typeof v === 'number' && Number.isInteger(v)
                    ),
                  }
                : {}),
            });
          }
          break;
      }
    };
    window.addEventListener('message', onMessage);
    shellReadyRef.current = false;
    const shellUrl = new URL(ARTIFACT_HTML_SHELL, document.baseURI);
    shellUrl.searchParams.set('theme', themeRef.current);
    frame.src = shellUrl.href;
    return () => {
      shellReadyRef.current = false;
      window.removeEventListener('message', onMessage);
      rejectAllPending('frame-reloaded');
      frame.removeAttribute('src');
    };
  }, [doc.srcdoc, rejectAllPending]);

  useEffect(() => {
    const targetOrigin =
      window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
    frameRef.current?.contentWindow?.postMessage(artifactThemeMessage(theme), targetOrigin);
  }, [theme]);

  useEffect(() => {
    const targetOrigin =
      window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
    frameRef.current?.contentWindow?.postMessage(
      { type: 'enso-artifact-pick-mode', enabled: pickMode },
      targetOrigin
    );
  }, [pickMode]);

  useEffect(() => {
    if (!paramValues) return;
    const targetOrigin =
      window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
    frameRef.current?.contentWindow?.postMessage(
      { type: 'enso-artifact-params', values: paramValues },
      targetOrigin
    );
  }, [paramValues]);

  return (
    <iframe
      ref={frameRef}
      title={title}
      referrerPolicy="no-referrer"
      className={cn('block w-full border-0 bg-transparent', inline ? '' : 'h-full', className)}
      style={inline ? { height, colorScheme: theme } : { colorScheme: theme }}
    />
  );
}
