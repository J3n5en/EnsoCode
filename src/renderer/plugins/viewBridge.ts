import { sanitizeTokens } from '@shared/theme/tokensCss';
import { useSyncExternalStore } from 'react';

/** 宿主同步给侧栏页面 / 文件查看器的语义 CSS 变量名单 */
export const VIEW_THEME_TOKENS = [
  '--canvas',
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--subtle-foreground',
  '--sunken',
  '--accent',
  '--accent-foreground',
  '--border',
  '--input',
  '--ring',
  '--brand',
  '--brand-foreground',
  '--destructive',
  '--destructive-foreground',
  '--destructive-text',
  '--success',
  '--success-foreground',
  '--warning',
  '--warning-foreground',
  '--info',
  '--info-foreground',
  '--elevation-surface',
  '--elevation-float',
  '--font-family-sans',
  '--font-family-mono',
  '--radius',
  '--ui-border-opacity',
  '--bg-panel-alpha',
  '--bg-popover-alpha',
  '--bg-code-alpha',
  '--bg-composer-alpha',
  '--color-background',
  '--color-card',
  '--color-popover',
  '--color-border',
  '--color-input',
] as const;

export interface ViewThemeSnapshot {
  theme: 'light' | 'dark';
  backgroundImage: boolean;
  tokens: Record<string, string>;
}

export type ViewThemePush = {
  type: 'enso-theme';
  theme: 'light' | 'dark';
  backgroundImage?: boolean;
  tokens?: Record<string, string>;
};

/** 从宿主样式读取允许透传的 CSS 变量并过滤不安全值 */
export function readViewThemeTokens(
  readProperty: (name: string) => string
): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const name of VIEW_THEME_TOKENS) {
    const value = readProperty(name).trim();
    if (value) raw[name] = value;
  }
  return sanitizeTokens(raw);
}

/** 比较两份主题快照是否完全一致，避免无关 DOM 变动重复推送 */
export function sameViewThemeSnapshot(a: ViewThemeSnapshot | null, b: ViewThemeSnapshot): boolean {
  if (!a || a.theme !== b.theme || a.backgroundImage !== b.backgroundImage) return false;
  const aKeys = Object.keys(a.tokens);
  const bKeys = Object.keys(b.tokens);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a.tokens[key] !== b.tokens[key]) return false;
  }
  return true;
}

export type ViewReply =
  | { id: string | number; ok: true; value: unknown }
  | {
      id: string | number;
      ok: false;
      error: string;
    };

/** 侧栏页面经 MessagePort 发来的 { id, method, args }，转成插件 renderer.call；坏消息返回 null */
export function createViewBridge(
  call: (method: string, args: unknown, gesture: boolean) => Promise<unknown>,
  activation: () => boolean = hostUserActivation
): (data: unknown) => Promise<ViewReply | null> {
  return async (data) => {
    if (typeof data !== 'object' || data === null) return null;
    const { id, method, args } = data as Record<string, unknown>;
    if (typeof id !== 'string' && typeof id !== 'number') return null;
    if (typeof method !== 'string' || method.length === 0 || method.length > 128) return null;
    try {
      return { id, ok: true, value: await call(method, args ?? null, activation()) };
    } catch (error) {
      return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
}

/**
 * 宿主页面此刻有没有用户激活。插件 iframe 里的真实点击、按键会激活祖先页面；
 * 页面脚本自己 dispatch 的事件、定时器、postMessage 都不会
 */
export function hostUserActivation(): boolean {
  return typeof navigator !== 'undefined' && navigator.userActivation?.isActive === true;
}

/** 和 Main 的 parseOwnerSubmit 同一上限；这里先拦，免得确认条显示一条注定被拒的提交 */
const OWNER_SUBMIT_SUMMARY_MAX_CHARS = 200;
const OWNER_SUBMIT_PAYLOAD_MAX_CHARS = 32 * 1024;

export interface ViewOwnerSubmit {
  id: string | number;
  formId?: string;
  summary: string;
  payload: unknown;
  /** 确认条里给用户看的数据 */
  payloadJson: string;
}

/**
 * 侧栏页面调 enso.submitAsOwner 发来的提交请求。不是这类消息返回 null；
 * 是但不合法时返回 error，由宿主直接拒绝，不弹确认条
 */
export function viewOwnerSubmit(
  data: unknown
): ViewOwnerSubmit | { id: string | number; error: string } | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== 'enso-owner-submit') return null;
  const id = record.id;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
  if (!summary || summary.length > OWNER_SUBMIT_SUMMARY_MAX_CHARS)
    return { id, error: `summary 须是 1-${OWNER_SUBMIT_SUMMARY_MAX_CHARS} 字的文本` };
  const formId = record.formId;
  if (formId !== undefined && formId !== null && (typeof formId !== 'string' || !formId))
    return { id, error: 'formId 不合法' };
  let payloadJson: string | undefined;
  try {
    payloadJson = JSON.stringify(record.payload ?? null);
  } catch {
    payloadJson = undefined;
  }
  if (typeof payloadJson !== 'string') return { id, error: 'payload 须能序列化为 JSON' };
  if (payloadJson.length > OWNER_SUBMIT_PAYLOAD_MAX_CHARS)
    return { id, error: 'payload 超过 32K 字符' };
  return {
    id,
    summary,
    payload: record.payload ?? null,
    payloadJson,
    ...(typeof formId === 'string' ? { formId } : {}),
  };
}

export function decodeUtf8Base64(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
}

/** 侧栏壳经 MessagePort 提交的 localStorage / enso.storage 补丁；不是插件调用 */
export function viewStoragePatch(data: unknown): Record<string, string | null> | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== 'enso-storage' || typeof record.patch !== 'object' || record.patch === null)
    return null;
  if (Array.isArray(record.patch)) return null;
  const patch: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(record.patch as Record<string, unknown>)) {
    if (key.length === 0 || key.length > 256) return null;
    if (value === null) patch[key] = null;
    else if (typeof value === 'string') patch[key] = value;
    else return null;
  }
  return patch;
}

export function viewThemePush(
  theme: 'light' | 'dark',
  options?: { backgroundImage?: boolean; tokens?: Record<string, string> }
): ViewThemePush {
  if (!options) return { type: 'enso-theme', theme };
  return {
    type: 'enso-theme',
    theme,
    ...(options.backgroundImage !== undefined ? { backgroundImage: options.backgroundImage } : {}),
    ...(options.tokens !== undefined ? { tokens: options.tokens } : {}),
  };
}

/** 插件主进程推给自己侧栏页面的事件 */
export function viewEventPush(
  name: string,
  data: unknown
): { type: 'enso-view-event'; name: string; data: unknown } {
  return { type: 'enso-view-event', name, data };
}

/** 判断主进程推来的侧栏事件是否应投递给当前侧栏实例 */
export function shouldDeliverViewEvent(
  event: { pluginId: string; name: unknown; sessionId?: string },
  pluginId: string,
  currentSessionId: string | null
): event is { pluginId: string; name: string; sessionId?: string } {
  if (event.pluginId !== pluginId || typeof event.name !== 'string') return false;
  if (event.sessionId !== undefined && event.sessionId !== currentSessionId) return false;
  return true;
}

export type ViewSessionKind = 'normal' | 'secretary';

/** 会话所在项目是秘书项目就是秘书会话，与 Main 判定投递来源同一口径（看项目类型，不看开关） */
export function viewSessionKind(
  projects: readonly { id: string; kind?: string }[],
  projectId: string | null
): ViewSessionKind {
  return projectId && projects.some((p) => p.id === projectId && p.kind === 'secretary')
    ? 'secretary'
    : 'normal';
}

/** 全局页面换了当前会话时推给页面；会话页面打开时也带一次。kind 由宿主填，没有会话时为 null */
export function viewSessionPush(
  sessionId: string | null,
  projectId: string | null,
  kind: ViewSessionKind
): {
  type: 'enso-view-session';
  sessionId: string | null;
  projectId: string | null;
  kind: ViewSessionKind | null;
} {
  return { type: 'enso-view-session', sessionId, projectId, kind: sessionId ? kind : null };
}

/** 宿主推给文件查看器的当前文件内容 */
export function viewFilePush(
  rel: string,
  text: string
): { type: 'enso-file'; rel: string; text: string } {
  return { type: 'enso-file', rel, text };
}

/** 文件查看器提交的新内容；不是编辑消息时返回 null */
export function viewFileEdit(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  return record.type === 'enso-file-edit' && typeof record.text === 'string' ? record.text : null;
}

/** 宿主经端口推来的主题；不是主题消息时返回 null */
export function viewThemeNotice(data: unknown): 'light' | 'dark' | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== 'enso-theme') return null;
  return record.theme === 'dark' || record.theme === 'light' ? record.theme : null;
}

/** entry 是插件自带的页面，embed 是外部 http(s) 页面；两者恰有其一 */
export type PluginViewRef = {
  pluginId: string;
  pluginName: string;
  id: string;
  title: string;
  /** global：所有会话共用一个常驻实例 */
  scope?: 'global' | 'session';
} & PluginViewSource;

export type PluginViewSource = { entry: string; embed?: never } | { embed: string; entry?: never };

/** 只取页面来源，交给 PluginFrame */
export function pluginViewSource(view: PluginViewSource): PluginViewSource {
  return view.embed !== undefined ? { embed: view.embed } : { entry: view.entry };
}

let views: PluginViewRef[] = [];
/** 插件列表第一次到达前，侧栏不据此删减全局标签 */
let viewsReady = false;
const listeners = new Set<() => void>();

/** 已启用插件声明的侧栏页面，由 PluginUiHost 随插件列表刷新 */
export function setPluginViews(next: PluginViewRef[]): void {
  views = next;
  viewsReady = true;
  for (const listener of listeners) listener();
}

/** PluginUiHost 卸载时清空并重置就绪态，避免下游（如设置页）把未挂载当成所有插件已卸载 */
export function resetPluginViews(): void {
  views = [];
  viewsReady = false;
  for (const listener of listeners) listener();
}

export function subscribePluginViews(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => views;
const readySnapshot = () => viewsReady;

export const getPluginViews = (): PluginViewRef[] => views;
export const pluginViewsReady = (): boolean => viewsReady;

export function usePluginViews(): PluginViewRef[] {
  return useSyncExternalStore(subscribePluginViews, snapshot, snapshot);
}

export function usePluginViewsReady(): boolean {
  return useSyncExternalStore(subscribePluginViews, readySnapshot, readySnapshot);
}
