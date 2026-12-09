import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  app,
  clipboard,
  hostKind,
  notification,
  pluginHostPath,
  shell,
  utilityProcess,
} from '@platform';
import type { ExtensionPluginManifest } from '@shared/extensionPlugins/manifest';
import type { PluginHostCapabilities, PluginSessionKind } from '@shared/extensionPlugins/protocol';
import { isHeadlessRun } from '@shared/headlessRun';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { readSettings } from '../../ipc/settings';
import { type NotifyDesktop, notifyDesktop } from '../desktopHooks';
import { setNativeAgentTypeSource } from '../pluginRuntime';
import type { PushPayload } from '../pushNotifier';
import { remoteLeaderId } from '../remoteRenderer/senders';
import { broadcastToRenderers, localMainContents, rendererById } from '../renderers';
import { isSessionMuted } from '../sessionMuteGate';
import { BUILTIN_MARKET } from './builtinMarket';
import { DraftBroker } from './draftBroker';
import type { GateDeps, PluginNotification, PluginNotifyTarget } from './gate';
import type { GithubPollAudit } from './githubPollQuiet';
import type { OwnerBindings } from './injectTrust';
import { envMarketSources, marketPublicKeys, PluginMarket } from './market';
import { pluginError } from './process';
import { pluginQuitDrainStep } from './quitDrain';
import { ExtensionPluginService, type PluginSessionBridge } from './service';

export type { PluginSessionBridge };

/** 宿主 MCP 由 agentHost 注入（经 worker 执行），避免这里反向依赖 agentHost */
export type PluginMcpBridge = Pick<GateDeps, 'mcpTools' | 'mcpCall'>;

let service: ExtensionPluginService | null = null;
let mcpBridge: PluginMcpBridge | null = null;
let draftBroker: DraftBroker | null = null;
let sessionBridge: PluginSessionBridge | null = null;
let sessionDirectory: PluginSessionDirectory | null = null;
let contactBridge: PluginContactBridge | null = null;
let ownerBindingsProbe: (() => OwnerBindings) | null = null;
let quietAudit: ((entry: GithubPollAudit) => boolean | undefined) | null = null;

/** 秘书联系方式由 secretary 模块接上；没接上时插件调 contact.* 报不支持 */
export type PluginContactBridge = NonNullable<GateDeps['contact']>;

export function setPluginContactBridge(bridge: PluginContactBridge | null): void {
  contactBridge = bridge;
}

export function setPluginOwnerBindingsProbe(probe: (() => OwnerBindings) | null): void {
  ownerBindingsProbe = probe;
}

let sessionKindProbe: ((sessionId: string) => PluginSessionKind) | null = null;

/** 会话类型由持有会话权威记录的 agent IPC 注入；没接上时一律按普通会话 */
export function setPluginSessionKindProbe(
  probe: ((sessionId: string) => PluginSessionKind) | null
): void {
  sessionKindProbe = probe;
}

/** 插件调用上下文里的会话类型；子会话由调用方先换成所属主会话 id */
export function pluginSessionKind(sessionId: string): PluginSessionKind {
  return sessionKindProbe?.(sessionId) ?? 'normal';
}

let projectRemoteProbe: ((sessionId: string) => boolean | undefined) | null = null;

/** 会话项目是否在远端（SSH）由持有会话权威记录的 agent IPC 注入；没接上或解析不到归属时为 undefined */
export function setPluginProjectRemoteProbe(
  probe: ((sessionId: string) => boolean | undefined) | null
): void {
  projectRemoteProbe = probe;
}

/** 插件调用上下文里的 projectRemote；子会话由调用方先换成所属主会话 id */
export function pluginSessionProjectRemote(sessionId: string): boolean | undefined {
  return projectRemoteProbe?.(sessionId);
}

/** 秘书把 GitHub 轮询静音记进 audit.jsonl。没接上时插件服务改记插件日志 */
export function setPluginQuietAudit(
  audit: ((entry: GithubPollAudit) => boolean | undefined) | null
): void {
  quietAudit = audit;
}

const EMPTY_OWNER_BINDINGS: OwnerBindings = {
  telegramOwnerIds: new Set(),
  telegramPrivateChatIds: new Set(),
};

export function pluginOwnerBindings(): OwnerBindings {
  return ownerBindingsProbe?.() ?? EMPTY_OWNER_BINDINGS;
}

const noContact = () => pluginError('UNSUPPORTED', '秘书联系方式还没就绪');

export function setPluginSessionBridge(bridge: PluginSessionBridge | null): void {
  sessionBridge = bridge;
}

export type PluginSessionDirectory = Required<NonNullable<GateDeps['sessions']>>;

/** 会话列表与状态由持有权威记录的 agent IPC 注入，避免这里反向依赖它 */
export function setPluginSessionDirectory(directory: PluginSessionDirectory | null): void {
  sessionDirectory = directory;
}

/** Main 侧恢复会话；不归 Main 恢复的会话返回 null */
export type PluginSessionResume = (
  sessionId: string
) => Promise<{ ok: boolean; error?: string } | null>;

let sessionResume: PluginSessionResume | null = null;

export function setPluginSessionResume(resume: PluginSessionResume | null): void {
  sessionResume = resume;
}

/** 替用户回答提问由持有会话的 agent IPC 注入 */
export type PluginAskAnswerer = NonNullable<GateDeps['answerAsk']>;

let askAnswerer: PluginAskAnswerer | null = null;

export function setPluginAskAnswerer(answerer: PluginAskAnswerer | null): void {
  askAnswerer = answerer;
}

/** 推给离线或在后台的手机；由持有配对连接的 agent IPC 注入 */
export type PluginPhonePush = (payload: PushPayload) => void;

let phonePush: PluginPhonePush | null = null;

export function setPluginPhonePush(push: PluginPhonePush | null): void {
  phonePush = push;
}

/**
 * 插件通知分发到桌面与手机。key 落成通知 tag：同 key 的新通知替换旧的；
 * 没有 key 的手机通知各占一条。手机载荷的 sessionId 恒为空、目标放 openSessionId：
 * 旧 SW 只认 sessionId 当 tag，这样插件通知在旧手机上也绝不会和会话审批通知同组。
 * 有推送通道就算送达，哪怕此刻没有在后台的手机。
 */
export function deliverPluginNotification(
  input: PluginNotification,
  out: {
    desktop: NotifyDesktop['notifyPlugin'];
    phone: PluginPhonePush | null;
    open: (pluginId: string, target: PluginNotifyTarget) => Promise<void>;
  }
): boolean {
  const { pluginId, title, body, open } = input;
  const tag = input.key !== undefined ? `plugin:${pluginId}:${input.key}` : undefined;
  const desktop = out.desktop({
    title,
    body,
    ...(tag ? { tag } : {}),
    ...(open
      ? {
          onClick: () =>
            void out.open(pluginId, open).catch((error) => {
              console.warn('[plugins] notification open failed', error);
            }),
        }
      : {}),
  });
  if (!input.phone || !out.phone) return desktop;
  out.phone({
    title,
    body,
    sessionId: '',
    pending: false,
    tag: tag ?? `plugin:${pluginId}:${randomUUID()}`,
    ...(open?.sessionId ? { openSessionId: open.sessionId } : {}),
  });
  return true;
}

/** 点开时再查一次：插件已停用、没了 ui.view 或清单里没了这个页面，返回 null（只切会话） */
export function pluginViewOnOpen(
  manifest: ExtensionPluginManifest | null | undefined,
  target: PluginNotifyTarget
): { viewId: string; title: string } | null {
  if (!target.view || !manifest?.permissions.includes('ui.view')) return null;
  const viewId = target.view.viewId;
  const view = manifest.contributes.views.find((v) => v.id === viewId);
  return view ? { viewId: view.id, title: view.title } : null;
}

/** 点开插件通知：先切到会话，再打开本插件的侧栏页面 */
async function openPluginNotification(pluginId: string, target: PluginNotifyTarget): Promise<void> {
  await notifyDesktop().focusSession(target.sessionId);
  const view = pluginViewOnOpen(service?.enabledManifest(pluginId), target);
  if (!view) return;
  await getDraftBroker().request(
    localMainContents()?.id ?? null,
    target.sessionId,
    'openPluginView',
    { pluginId, ...view },
    SESSION_UI_TIMEOUT_MS
  );
}

/**
 * 先让窗口拉起会话；窗口里没有它（如没打开的秘书会话）就退到 Main 侧恢复。
 * Main 不接手的会话照报窗口的原因。
 */
export async function wakePluginSession(input: {
  ensure: () => Promise<unknown>;
  resume?: () => Promise<{ ok: boolean; error?: string } | null>;
}): Promise<void> {
  try {
    await input.ensure();
  } catch (error) {
    const resumed = await input.resume?.();
    if (!resumed) throw error;
    if (!resumed.ok) throw new Error(resumed.error ?? '恢复会话失败');
  }
}

/** 新建会话要等权威记录创建完成，比草稿操作慢 */
const SESSION_UI_TIMEOUT_MS = 15_000;

/** 服务端的剪贴板和外链是空操作，capabilities 按宿主种类如实报告 */
export function pluginHostCapabilities(input: {
  host: 'desktop' | 'server';
  hostVersion: string;
  notify: boolean;
  clipboard: boolean;
  openExternal: boolean;
}): PluginHostCapabilities {
  const desktop = input.host === 'desktop';
  return {
    host: input.host,
    hostVersion: input.hostVersion,
    notify: input.notify,
    mcp: true,
    clipboard: desktop && input.clipboard,
    openExternal: desktop && input.openExternal,
    composer: true,
  };
}

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'windir',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
];

/** 插件进程不继承 Main 的环境变量，只给运行 Node 必需的几项和代理设置 */
export function pluginHostEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

export function getDraftBroker(): DraftBroker {
  draftBroker ??= new DraftBroker({
    channel: IPC_CHANNELS.EXTENSION_PLUGINS_DRAFT_REQUEST,
    find: rendererById,
  });
  return draftBroker;
}

export function setPluginMcpBridge(bridge: PluginMcpBridge | null): void {
  mcpBridge = bridge;
}

const noMcp = () => Promise.reject(pluginError('UNSUPPORTED', '当前环境无法调用 MCP'));

/** 只取已创建的实例：订阅与可见范围都在实例里，没创建就无需通知或清理 */
export function peekExtensionPlugins(): ExtensionPluginService | null {
  return service;
}

export function getExtensionPlugins(): ExtensionPluginService {
  if (service) return service;
  const capabilities = pluginHostCapabilities({
    host: hostKind,
    hostVersion: app.getVersion(),
    notify: notification.isSupported(),
    clipboard: typeof clipboard.writeText === 'function',
    openExternal: typeof shell.openExternal === 'function',
  });
  service = new ExtensionPluginService({
    root: join(app.getPath('userData'), 'extension-plugins'),
    hostVersion: app.getVersion(),
    hostPath: pluginHostPath,
    env: pluginHostEnv(process.env),
    sourceEnv: process.env,
    capabilities,
    sessionBridge: () => sessionBridge,
    sessionKind: pluginSessionKind,
    projectRemote: pluginSessionProjectRemote,
    fork: (modulePath, args, options) => utilityProcess.fork(modulePath, args, options),
    // 开发时插件 stdout 也照常出现在终端；打包后只进日志
    mirrorPluginOutput: !app.isPackaged,
    autoUpdatePlugins: () => {
      const persisted = readSettings()?.['enso-settings'] as
        | { state?: { pluginAutoUpdate?: unknown } }
        | undefined;
      return persisted?.state?.pluginAutoUpdate !== false;
    },
    quietAudit: (entry) => quietAudit?.(entry),
    pluginLoggingEnabled: () => {
      const persisted = readSettings()?.['enso-settings'] as
        | { state?: { pluginLoggingEnabled?: unknown } }
        | undefined;
      return persisted?.state?.pluginLoggingEnabled === true;
    },
    market: new PluginMarket({
      root: join(app.getPath('userData'), 'extension-plugins'),
      fetch: (url, init) => fetch(url, init),
      hostVersion: app.getVersion(),
      publicKeys: marketPublicKeys(process.env),
      builtin: BUILTIN_MARKET,
      ...(envMarketSources(process.env)
        ? { sources: () => envMarketSources(process.env) ?? [] }
        : {}),
    }),
    gate: {
      fetch: (url, init) => fetch(url, init),
      contact: {
        register: (pluginId, channelId, caps) => {
          if (!contactBridge) throw noContact();
          contactBridge.register(pluginId, channelId, caps);
        },
        inbound: (pluginId, channelId, input) => {
          if (!contactBridge) throw noContact();
          contactBridge.inbound(pluginId, channelId, input);
        },
        setStatus: (pluginId, channelId, input) => {
          if (!contactBridge) throw noContact();
          contactBridge.setStatus(pluginId, channelId, input);
        },
      },
      notify: (input) =>
        deliverPluginNotification(input, {
          desktop: (options) => notifyDesktop().notifyPlugin(options),
          phone: phonePush,
          open: openPluginNotification,
        }),
      sessionMuted: (sessionId) => isSessionMuted(sessionId),
      answerAsk: (sessionId, requestId, answer) =>
        askAnswerer
          ? askAnswerer(sessionId, requestId, answer)
          : { ok: false, error: '当前环境不能回答提问' },
      viewEvent: (pluginId, name, data, sessionId) => {
        broadcastToRenderers(IPC_CHANNELS.EXTENSION_PLUGINS_VIEW_EVENT, {
          pluginId,
          name,
          data,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
      },
      composer: (target, op, payload) =>
        getDraftBroker().request(target.origin, target.sessionId, op, payload),
      sessions: {
        list: (origin) => sessionDirectory?.list(origin) ?? [],
        listAll: (options) => sessionDirectory?.listAll(options) ?? [],
        status: (sessionId) =>
          sessionDirectory?.status(sessionId) ?? {
            sessionId,
            state: 'idle',
            pendingAsks: 0,
            pendingApprovals: 0,
          },
      },
      sessionUi: (target, op, payload) => {
        const origin =
          target.origin ??
          (op === 'openPluginView' || op === 'closePluginView'
            ? (localMainContents()?.id ?? remoteLeaderId(false) ?? null)
            : null);
        return getDraftBroker().request(
          origin,
          target.sessionId,
          op,
          payload,
          SESSION_UI_TIMEOUT_MS
        );
      },
      // 发起窗口一定活着（它刚调用了插件），优先交给它。后台投递没有发起窗口时退到主窗口，
      // 服务器模式下本机主窗口恒为 null，再退到远端主界面
      wakeSession: (sessionId, origin) => {
        const target = origin ?? localMainContents()?.id ?? remoteLeaderId(false) ?? null;
        return wakePluginSession({
          ensure: () =>
            getDraftBroker().request(target, sessionId, 'ensureSession', {}, SESSION_UI_TIMEOUT_MS),
          resume: async () => (sessionResume ? sessionResume(sessionId) : null),
        });
      },
      mcpTools: (target, signal) => (mcpBridge ? mcpBridge.mcpTools(target, signal) : noMcp()),
      mcpCall: (target, server, tool, args, signal) =>
        mcpBridge ? mcpBridge.mcpCall(target, server, tool, args, signal) : noMcp(),
      now: Date.now,
      ...(capabilities.clipboard
        ? {
            clipboard: (text: string) =>
              void clipboard
                .writeText(text)
                .catch((error) => console.warn('[plugins] clipboard write failed', error)),
          }
        : {}),
      ...(capabilities.openExternal
        ? { openExternal: (url: string) => shell.openExternal(url) }
        : {}),
    },
  });
  // 单次 run 不拉插件市场、不起常驻插件进程。
  if (!isHeadlessRun()) {
    service.startUpdateChecks();
    service.startBackground();
  }
  setNativeAgentTypeSource(service.agentTypeSource());
  app.on('before-quit', () => service?.dispose());
  return service;
}

/** 应用退出收尾里等插件宿主的一步，挂在 Main 的 attachAppQuitDrain 上 */
export const extensionPluginsQuitStep = pluginQuitDrainStep(() => service);
