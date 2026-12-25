import { nativeCaptionInsetCss } from '@shared/windowControls';
import { Code, Eye, ImageDown, Loader2, Maximize2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWindowChromeKind } from '@/components/app/WindowChrome';
import { addToast } from '@/components/ui/toast';
import { useColorScheme } from '@/hooks/useColorScheme';
import { useOverlayGuard } from '@/hooks/useOverlayGuard';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';
import { CodeBlock } from './CodeBlock';
import { CopyButton } from './CopyButton';
import { insertComposerText } from './composerMentionBridge';
import {
  buildHtmlVizDocument,
  nextVizState,
  parseVizFollowUpMessage,
  parseVizImageReply,
  parseVizMessage,
  VIZ_EXPORT_TIMEOUT_MS,
  VIZ_FOLLOWUP_EVENT,
  VIZ_INITIAL_STATE,
  VIZ_READY_TIMEOUT_MS,
  type VizFollowUpMessage,
  type VizImageReply,
  type VizMessage,
  type VizState,
  type VizTheme,
  vizSaveImageMessage,
  vizThemeMessage,
} from './htmlViz';
import { exportVizImage, vizBlockOrdinal } from './htmlVizExport';
import { downloadFile } from './mermaidExport';

/** 静态壳页面（public/html-viz.html）：主界面 CSP 禁内联脚本，srcdoc 直接挂会继承它 */
const SHELL = 'html-viz.html';

const ICON_BUTTON =
  'flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground';

/** 内层导出是异步的（要等 Image 解码），宿主侧按 id 等回包 */
interface VizFrameApi {
  requestImage: (id: number) => Promise<VizImageReply>;
}

/** 一次点击可能同时触发声明式属性和脚本 API，这段时间内只收第一条 */
const FOLLOW_UP_INTERVAL_MS = 1000;

/** 内层脚本随时能发消息：只收用户刚点进这个 iframe 之后的跟进，打开会话就自动冒出来的一律丢弃 */
function userIsActingIn(frame: HTMLIFrameElement): boolean {
  return document.activeElement === frame && navigator.userActivation?.isActive !== false;
}

interface PendingImage {
  resolve: (reply: VizImageReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 壳 → 内层 sandbox iframe；只认壳 window 发来的消息，内层直接 postMessage 给顶层会被丢弃 */
function VizFrame({
  srcdoc,
  theme,
  title,
  className,
  style,
  onMessage,
  onFollowUp,
  apiRef,
}: {
  srcdoc: string;
  theme: VizTheme;
  title: string;
  className?: string;
  style?: React.CSSProperties;
  onMessage: (msg: VizMessage) => void;
  onFollowUp?: (msg: VizFollowUpMessage) => void;
  apiRef?: React.MutableRefObject<VizFrameApi | null>;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;
  const onFollowUpRef = useRef(onFollowUp);
  onFollowUpRef.current = onFollowUp;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const pendingRef = useRef(new Map<number, PendingImage>());
  const lastFollowUpAtRef = useRef(Number.NEGATIVE_INFINITY);

  const requestImage = useCallback((id: number) => {
    return new Promise<VizImageReply>((resolve, reject) => {
      const win = frameRef.current?.contentWindow;
      if (!win) {
        reject(new Error('frame-unavailable'));
        return;
      }
      const timer = setTimeout(() => {
        pendingRef.current.delete(id);
        reject(new Error('export-timeout'));
      }, VIZ_EXPORT_TIMEOUT_MS);
      pendingRef.current.set(id, { resolve, reject, timer });
      win.postMessage(vizSaveImageMessage(id), '*');
    });
  }, []);

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = { requestImage };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, requestImage]);

  // 卸载时把等待中的导出全部失败掉，别让按钮一直转圈
  useEffect(() => {
    const pending = pendingRef.current;
    return () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('frame-unmounted'));
      }
      pending.clear();
    };
  }, []);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onWindowMessage = (event: MessageEvent) => {
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      if ((event.data as { type?: unknown } | null)?.type === 'enso-viz-ready') {
        frame.contentWindow.postMessage({ type: 'enso-viz-init', srcdoc }, '*');
        frame.contentWindow.postMessage(vizThemeMessage(themeRef.current), '*');
        return;
      }
      const reply = parseVizImageReply(event.data);
      if (reply) {
        const entry = pendingRef.current.get(reply.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRef.current.delete(reply.id);
          entry.resolve(reply);
        }
        return;
      }
      const followUp = parseVizFollowUpMessage(event.data);
      if (followUp) {
        const now = performance.now();
        if (!userIsActingIn(frame) || now - lastFollowUpAtRef.current < FOLLOW_UP_INTERVAL_MS)
          return;
        lastFollowUpAtRef.current = now;
        onFollowUpRef.current?.(followUp);
        return;
      }
      const msg = parseVizMessage(event.data);
      if (msg) onMessageRef.current(msg);
    };
    window.addEventListener('message', onWindowMessage);
    frame.src = new URL(SHELL, document.baseURI).href;
    return () => {
      window.removeEventListener('message', onWindowMessage);
      frame.removeAttribute('src');
    };
  }, [srcdoc]);

  // 切主题只发消息，不重载
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(vizThemeMessage(theme), '*');
  }, [theme]);

  return (
    <iframe
      ref={frameRef}
      title={title}
      referrerPolicy="no-referrer"
      className={cn('block w-full border-0', className)}
      style={style}
    />
  );
}

/** 等一帧让切回预览后的布局生效；隐藏着的 iframe 内层视口宽度是 0，导不出图 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/** ```html-viz 围栏：流式中只显示源码（不执行脚本），写完后在沙箱 iframe 里渲染；导出走内层自己栅格化后回传 PNG */
export function HtmlVizRenderer({
  code,
  streaming = false,
  blockKey,
  onFollowUp,
}: {
  code: string;
  streaming?: boolean;
  /** 代码围栏在消息里的稳定身份，避免用整段 code 当 key 导致每个 token 重挂 */
  blockKey?: string | number;
  onFollowUp?: (message: VizFollowUpMessage) => void;
}) {
  if (streaming) return <CodeBlock code={code} language="html" streaming />;
  return <HtmlVizPreview key={blockKey} code={code} onFollowUp={onFollowUp} />;
}

function HtmlVizPreview({
  code,
  onFollowUp,
}: {
  code: string;
  onFollowUp?: (message: VizFollowUpMessage) => void;
}) {
  const { t } = useI18n();
  const theme: VizTheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  // 主题只用于首帧，之后靠消息切换；换主题不重建 srcdoc，iframe 不重载
  const [doc, setDoc] = useState(() => ({
    code,
    srcdoc: buildHtmlVizDocument({ code, theme }),
  }));
  const [viz, setViz] = useState<VizState>(VIZ_INITIAL_STATE);
  if (doc.code !== code) {
    setDoc({ code, srcdoc: buildHtmlVizDocument({ code, theme }) });
    setViz(VIZ_INITIAL_STATE);
  }
  const srcdoc = doc.srcdoc;
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  // Windows 原生窗口按钮压在 web 内容之上且吃掉点击，全屏顶栏要让出那块占位
  const windows = useWindowChromeKind() === 'windows';
  const [saving, setSaving] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const inlineApiRef = useRef<VizFrameApi | null>(null);
  const fullscreenApiRef = useRef<VizFrameApi | null>(null);
  useOverlayGuard(fullscreen && viz.failure === null);

  useEffect(() => {
    if (viz.failure !== null || viz.height !== null) return;
    const timer = setTimeout(
      () => setViz((s) => nextVizState(s, { type: 'enso-viz-timeout' })),
      VIZ_READY_TIMEOUT_MS
    );
    return () => clearTimeout(timer);
  }, [viz.failure, viz.height]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const onMessage = useCallback((msg: VizMessage) => setViz((s) => nextVizState(s, msg)), []);

  const onFollowUpRef = useRef(onFollowUp);
  onFollowUpRef.current = onFollowUp;

  const handleFollowUp = useCallback((followUp: VizFollowUpMessage) => {
    setFullscreen(false);
    if (onFollowUpRef.current) {
      onFollowUpRef.current(followUp);
      return;
    }
    // send 也只填入草稿：点击和焦点都能被内层脚本借用，由模型写的页面不能替用户把话发给 Agent
    if (insertComposerText(followUp.prompt)) {
      // 插入会带焦点到输入框：触发跟进的按键可能还没松开，留在那里它的重复事件会直接把草稿发出去
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
      window.dispatchEvent(new window.CustomEvent(VIZ_FOLLOWUP_EVENT, { detail: followUp }));
    }
  }, []);

  const saveImage = useCallback(async () => {
    // 源码视图下 iframe 是 display:none，内层量到的视口宽度是 0，先切回预览再等布局
    if (!fullscreen && showSource) {
      setShowSource(false);
      await nextFrame();
      await nextFrame();
    }
    const api = fullscreen ? fullscreenApiRef.current : inlineApiRef.current;
    // iframe 还没挂上就点了：也要给可见反馈，不能静默
    if (!api) {
      addToast({ type: 'error', title: t('Export failed') });
      return;
    }
    setSaving(true);
    try {
      const result = await exportVizImage({
        request: (id) => api.requestImage(id),
        ordinal: vizBlockOrdinal(blockRef.current),
        download: downloadFile,
      });
      if (result.kind === 'failed') addToast({ type: 'error', title: t('Export failed') });
      else if (result.kind === 'svg')
        addToast({
          type: 'warning',
          title:
            result.reason === 'too-large'
              ? t('Diagram is too large for PNG, exported SVG instead')
              : t('PNG export failed, exported SVG instead'),
        });
    } finally {
      setSaving(false);
    }
  }, [fullscreen, showSource, t]);

  const failed = viz.failure?.kind === 'error' ? viz.failure.message : null;
  const fallback = viz.failure !== null;
  // 脚本错误不再尝试渲染，卸载 iframe 杀掉它；超时只是占位，
  // 保持挂载、裁到 0 高度藏住，迟到的 height 上报后恢复成预览
  const frameAlive = viz.failure?.kind !== 'error';

  const title = t('Visualization preview');
  return (
    <div
      ref={blockRef}
      data-enso="html-viz"
      className="my-2 overflow-hidden rounded-lg border border-border"
    >
      {fallback ? (
        <details>
          <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground">
            {t('Visualization failed to render, showing source')}
            {failed && `: ${failed}`}
          </summary>
          <div className="px-2 pb-2">
            <CodeBlock code={code} language="html" />
          </div>
        </details>
      ) : (
        <>
          <div className="flex items-center justify-between border-b border-border bg-muted/30 px-2 py-1">
            <span className="font-mono text-xs text-muted-foreground">html-viz</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                className={ICON_BUTTON}
                onClick={() => setShowSource((v) => !v)}
                title={showSource ? t('Show preview') : t('Show source')}
              >
                {showSource ? <Eye className="h-3.5 w-3.5" /> : <Code className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                className={ICON_BUTTON}
                onClick={() => setFullscreen(true)}
                title={t('View fullscreen')}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className={ICON_BUTTON}
                onClick={() => void saveImage()}
                disabled={saving}
                title={t('Save image')}
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ImageDown className="h-3.5 w-3.5" />
                )}
              </button>
              <CopyButton text={code} className={ICON_BUTTON} />
            </div>
          </div>
          {showSource && (
            <div className="[&_[data-enso=code-block]>*]:my-0 [&_[data-enso=code-block]>*]:rounded-none [&_[data-enso=code-block]>*]:border-0">
              <CodeBlock code={code} language="html" />
            </div>
          )}
        </>
      )}
      {/* 切到源码只隐藏不卸载，保住可视化内部状态；超时降级也保活 iframe 以便迟到的 height 恢复 */}
      {frameAlive && (
        <VizFrame
          srcdoc={srcdoc}
          theme={theme}
          title={title}
          // fallback 时不能 hidden：iframe 宽度归零会让内容测出的高度失真，靠 height: 0 藏住即可
          className={cn(showSource && !fallback && 'hidden')}
          style={{ height: fallback ? 0 : (viz.height ?? 160) }}
          onMessage={onMessage}
          onFollowUp={handleFollowUp}
          apiRef={inlineApiRef}
        />
      )}
      {fullscreen && (
        <div
          className="fixed inset-0 flex flex-col bg-background"
          style={{ zIndex: Z_INDEX.TOAST }}
          data-enso-float=""
        >
          <div
            className="relative flex shrink-0 items-center justify-end border-b border-border bg-muted/30 px-4 py-2"
            style={windows ? { paddingRight: nativeCaptionInsetCss('1rem') } : undefined}
          >
            {/* 标题脱离文档流居中，左右等量留白让开右侧按钮；过长时省略而不是盖住按钮。
                Windows 上留白再加原生窗口按钮占位（3.5rem = 1rem 内边距 + 1.75rem 按钮 + 0.75rem 间距） */}
            <span
              className="pointer-events-none absolute inset-x-14 top-1/2 -translate-y-1/2 truncate text-center text-sm font-medium text-muted-foreground"
              style={
                windows
                  ? {
                      left: nativeCaptionInsetCss('3.5rem'),
                      right: nativeCaptionInsetCss('3.5rem'),
                    }
                  : undefined
              }
            >
              {title}
            </span>
            <button
              type="button"
              onClick={() => setFullscreen(false)}
              className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background/95 transition-colors hover:bg-accent hover:text-accent-foreground"
              title={t('Exit fullscreen')}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <VizFrame
            srcdoc={srcdoc}
            theme={theme}
            title={title}
            className="min-h-0 flex-1"
            onMessage={onMessage}
            onFollowUp={handleFollowUp}
            apiRef={fullscreenApiRef}
          />
        </div>
      )}
    </div>
  );
}
