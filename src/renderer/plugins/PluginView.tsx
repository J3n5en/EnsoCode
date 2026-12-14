import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { inlinePluginViewHtml } from './inlineAssets';
import { OwnerSubmitBar } from './OwnerSubmitBar';
import {
  createViewBridge,
  decodeUtf8Base64,
  type PluginViewSource,
  pluginViewSource,
  readViewThemeTokens,
  sameViewThemeSnapshot,
  shouldDeliverViewEvent,
  usePluginViews,
  type ViewOwnerSubmit,
  type ViewReply,
  type ViewThemeSnapshot,
  viewEventPush,
  viewFileEdit,
  viewFilePush,
  viewOwnerSubmit,
  viewSessionKind,
  viewSessionPush,
  viewStoragePatch,
  viewThemePush,
} from './viewBridge';

const SHELL = 'plugin-view.html';
const THEME_STYLE_IDS = new Set(['enso-theme-tokens', 'enso-theme-css', 'enso-user-css']);

function documentTheme(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function documentThemeSnapshot(): ViewThemeSnapshot {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  return {
    theme: documentTheme(),
    backgroundImage: root.classList.contains('bg-image-enabled'),
    tokens: readViewThemeTokens((name) => style.getPropertyValue(name)),
  };
}

function touchesThemeStyle(mutation: MutationRecord): boolean {
  const target = mutation.target;
  if (target instanceof HTMLStyleElement && THEME_STYLE_IDS.has(target.id)) return true;
  if (
    target.parentElement instanceof HTMLStyleElement &&
    THEME_STYLE_IDS.has(target.parentElement.id)
  )
    return true;
  for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
    if (node instanceof HTMLStyleElement && THEME_STYLE_IDS.has(node.id)) return true;
  }
  return false;
}

/**
 * 插件侧栏页面。外层 iframe 不加 sandbox：没有 allow-same-origin 的沙箱导航
 * 不经过 Service Worker，PWA 完整模式会向中继要壳页面并得到空文档。
 * 壳页面内部再用 sandbox="allow-scripts" 的 srcdoc iframe 跑插件页面（不同源、无 preload），
 * 页面只能经 MessagePort 调本插件的 renderer.call。
 * embed 页面不跑插件页面：壳页面直接嵌入声明的外部地址，子 frame 导航由 Main 按已同意的 origin 放行。
 */
export function PluginView({
  pluginId,
  viewId,
  sessionId,
}: {
  pluginId: string;
  viewId: string;
  sessionId: string | null;
}) {
  const { t } = useI18n();
  const view = usePluginViews().find((v) => v.pluginId === pluginId && v.id === viewId);
  if (!view)
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        {t('Plugin is not enabled')}
      </div>
    );
  return (
    <PluginFrame
      pluginId={pluginId}
      {...pluginViewSource(view)}
      title={view.title}
      sessionId={sessionId}
    />
  );
}

export interface PluginFrameFile {
  rel: string;
  text: string;
  onEdit(text: string): void;
}

/** 页面发来、还没回复的 submitAsOwner；会话在发起时钉住，切走就当取消 */
type PendingOwnerSubmit = ViewOwnerSubmit & { sessionId: string; reply(reply: ViewReply): void };

/** 跑插件页面的沙箱 iframe；带 file 时是文件查看器，页面经 enso.file 读写当前文件 */
export function PluginFrame({
  pluginId,
  entry,
  embed,
  title,
  sessionId,
  file,
}: {
  pluginId: string;
  title: string;
  sessionId: string | null;
  file?: PluginFrameFile;
} & PluginViewSource) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const projectId = useSessionsStore((s) =>
    sessionId ? (s.conversations[sessionId]?.projectId ?? null) : null
  );
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const sessionKind = useSettingsStore((s) => viewSessionKind(s.projects, projectId));
  const kindRef = useRef(sessionKind);
  kindRef.current = sessionKind;
  const fileRef = useRef(file);
  fileRef.current = file;
  const channelRef = useRef<MessageChannel | null>(null);
  /** 查看器自己提交的内容，回推时跳过，避免把它刚写的又推回去 */
  const echoRef = useRef<string | null>(null);
  const submitRef = useRef<PendingOwnerSubmit | null>(null);
  const [submitBar, setSubmitBar] = useState<{
    summary: string;
    payloadJson: string;
    busy: boolean;
    error: string | null;
  } | null>(null);

  /** 关掉确认条；还在等回复的页面收到 { sent } */
  const closeSubmit = (sent: boolean) => {
    const pending = submitRef.current;
    submitRef.current = null;
    pending?.reply({ id: pending.id, ok: true, value: { sent } });
    setSubmitBar(null);
  };

  const sendSubmit = async () => {
    const pending = submitRef.current;
    if (!pending) return;
    setSubmitBar((bar) => bar && { ...bar, busy: true });
    const res = await window.electronAPI.extensionPlugins
      .submitAsOwner({
        pluginId,
        sessionId: pending.sessionId,
        summary: pending.summary,
        payload: pending.payload,
        ...(pending.formId ? { formId: pending.formId } : {}),
      })
      .catch((error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }));
    if (submitRef.current !== pending) return;
    if (res.ok) {
      closeSubmit(true);
      return;
    }
    submitRef.current = null;
    pending.reply({ id: pending.id, ok: false, error: res.error });
    setSubmitBar((bar) => bar && { ...bar, busy: false, error: res.error });
  };

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    setError(null);
    if (embed !== undefined) {
      // 外部页面：不取插件文件、不接桥，壳页面收到地址后自己嵌入
      const onEmbedReady = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || event.data?.type !== 'enso-view-ready') return;
        frame.contentWindow?.postMessage(
          { type: 'enso-view-init', embed, theme: documentTheme() },
          '*'
        );
      };
      const embedThemeObserver = new MutationObserver(() => {
        frame.contentWindow?.postMessage({ type: 'enso-shell-theme', theme: documentTheme() }, '*');
      });
      embedThemeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class'],
      });
      window.addEventListener('message', onEmbedReady);
      frame.src = new URL(SHELL, document.baseURI).href;
      return () => {
        embedThemeObserver.disconnect();
        window.removeEventListener('message', onEmbedReady);
        frame.removeAttribute('src');
      };
    }
    if (entry === undefined) return;
    let disposed = false;
    let channel: MessageChannel | null = null;
    let lastSnapshot: ViewThemeSnapshot | null = null;
    let themeFrame = 0;
    const pushTheme = () => {
      const snapshot = documentThemeSnapshot();
      if (sameViewThemeSnapshot(lastSnapshot, snapshot)) return;
      lastSnapshot = snapshot;
      try {
        frame.contentWindow?.postMessage({ type: 'enso-shell-theme', theme: snapshot.theme }, '*');
        channel?.port1.postMessage(
          viewThemePush(snapshot.theme, {
            backgroundImage: snapshot.backgroundImage,
            tokens: snapshot.tokens,
          })
        );
      } catch {
        /* 端口已关闭 */
      }
    };
    const schedulePushTheme = () => {
      if (themeFrame) return;
      themeFrame = requestAnimationFrame(() => {
        themeFrame = 0;
        if (!disposed) pushTheme();
      });
    };
    const themeObserver = new MutationObserver(schedulePushTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    const headObserver = new MutationObserver((mutations) => {
      if (mutations.some(touchesThemeStyle)) schedulePushTheme();
    });
    if (document.head) {
      headObserver.observe(document.head, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
    const unsubscribeViewEvent = window.electronAPI.extensionPlugins.onViewEvent((event) => {
      if (!shouldDeliverViewEvent(event, pluginId, sessionRef.current)) return;
      try {
        channel?.port1.postMessage(viewEventPush(event.name, event.data));
      } catch {
        /* 端口已关闭 */
      }
    });
    const handle = createViewBridge(async (method, args, gesture) => {
      const res = await window.electronAPI.extensionPlugins.call({
        pluginId,
        method: 'renderer.call',
        payload: { method, args },
        sessionId: sessionRef.current,
        gesture,
      });
      if (!res.ok) throw new Error(res.error);
      return res.value;
    });
    // iframe 被移出文档（拖到别的分组等）后会重新加载壳页面；壳页面每次加载发 ready，按 ready 重新握手。
    // 不能按 load 事件握手：壳页面 document.write 插件 HTML 后也会触发 load。
    const onReady = async (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.data?.type !== 'enso-view-ready') return;
      channel?.port1.close();
      const current = new MessageChannel();
      channel = current;
      channelRef.current = current;
      current.port1.onmessage = (event) => {
        const patch = viewStoragePatch(event.data);
        if (patch) {
          void window.electronAPI.extensionPlugins.viewStateSet(pluginId, patch);
          return;
        }
        const edit = viewFileEdit(event.data);
        if (edit !== null) {
          echoRef.current = edit;
          fileRef.current?.onEdit(edit);
          return;
        }
        const submit = viewOwnerSubmit(event.data);
        if (submit) {
          const reply = (value: ViewReply) => {
            if (!disposed && channel === current) current.port1.postMessage(value);
          };
          const sessionId = sessionRef.current;
          if ('error' in submit) reply({ id: submit.id, ok: false, error: submit.error });
          else if (!sessionId) reply({ id: submit.id, ok: false, error: '当前没有会话' });
          else if (submitRef.current)
            reply({ id: submit.id, ok: false, error: '已有一条提交在等你确认' });
          else {
            submitRef.current = { ...submit, sessionId, reply };
            setSubmitBar({
              summary: submit.summary,
              payloadJson: submit.payloadJson,
              busy: false,
              error: null,
            });
          }
          return;
        }
        void handle(event.data).then((reply) => {
          if (reply && !disposed && channel === current) current.port1.postMessage(reply);
        });
      };
      const [res, state] = await Promise.all([
        window.electronAPI.extensionPlugins.asset(pluginId, entry),
        window.electronAPI.extensionPlugins.viewStateGet(pluginId),
      ]);
      if (disposed || channel !== current) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      const html = await inlinePluginViewHtml(decodeUtf8Base64(res.base64), entry, async (rel) => {
        const asset = await window.electronAPI.extensionPlugins.asset(pluginId, rel);
        return asset.ok ? { mime: asset.mime, base64: asset.base64 } : null;
      });
      if (disposed || channel !== current) return;
      const doc = fileRef.current;
      const snapshot = documentThemeSnapshot();
      lastSnapshot = snapshot;
      frame.contentWindow?.postMessage(
        {
          type: 'enso-view-init',
          html,
          theme: snapshot.theme,
          backgroundImage: snapshot.backgroundImage,
          tokens: snapshot.tokens,
          storage: state.ok ? state.state : {},
          session: viewSessionPush(sessionRef.current, projectRef.current, kindRef.current),
          ...(doc ? { file: { rel: doc.rel, text: doc.text } } : {}),
        },
        '*',
        [current.port2]
      );
    };
    window.addEventListener('message', onReady);
    frame.src = new URL(SHELL, document.baseURI).href;
    return () => {
      disposed = true;
      if (themeFrame) cancelAnimationFrame(themeFrame);
      themeObserver.disconnect();
      headObserver.disconnect();
      unsubscribeViewEvent();
      window.removeEventListener('message', onReady);
      channel?.port1.close();
      channelRef.current = null;
      submitRef.current = null;
      setSubmitBar(null);
      frame.removeAttribute('src');
    };
  }, [pluginId, entry, embed]);

  // 全局页面跨会话常驻：当前会话变了告诉页面，不重载
  useEffect(() => {
    if (submitRef.current && submitRef.current.sessionId !== sessionId) {
      const pending = submitRef.current;
      submitRef.current = null;
      pending.reply({ id: pending.id, ok: true, value: { sent: false } });
      setSubmitBar(null);
    }
    try {
      channelRef.current?.port1.postMessage(viewSessionPush(sessionId, projectId, sessionKind));
    } catch {
      /* 端口已关闭 */
    }
  }, [sessionId, projectId, sessionKind]);

  const fileRel = file?.rel;
  const fileText = file?.text;
  useEffect(() => {
    if (fileRel === undefined || fileText === undefined) return;
    if (echoRef.current === fileText) {
      echoRef.current = null;
      return;
    }
    try {
      channelRef.current?.port1.postMessage(viewFilePush(fileRel, fileText));
    } catch {
      /* 端口已关闭 */
    }
  }, [fileRel, fileText]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {error && <div className="shrink-0 px-3 py-2 text-xs text-destructive">{error}</div>}
      {submitBar && (
        <OwnerSubmitBar
          {...submitBar}
          onSend={() => void sendSubmit()}
          onCancel={() => closeSubmit(false)}
        />
      )}
      <iframe
        ref={frameRef}
        title={title}
        className="min-h-0 w-full flex-1 border-0 bg-background"
      />
    </div>
  );
}
