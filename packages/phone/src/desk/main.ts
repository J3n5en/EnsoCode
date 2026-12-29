import { normalizeRelayUrl, type PairedDevice } from '@enso/pair';
import type { RemoteBridge, RemoteFrameKind } from '@shared/remoteBridge';
import { collectPrefetchItems } from '@shared/remoteDelta';
import {
  cachedRemoteImage,
  pruneRemoteImages,
  rehydrateImages,
  snapshotImage,
  storeRemoteImage,
} from '@shared/remoteImageCache';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { applyAppBadge } from '../attentionBadge';
import type { ConnState } from '../client';
import { unpairStoredDevice } from '../deviceActions';
import { pickActive, upsertDevice } from '../deviceList';
import { installKeyboardInset } from '../keyboard';
import {
  parseLaunchIntentFromSearch,
  parseSecretaryFromSearch,
  parseSecretaryId,
  parseSessionFromSearch,
  parseSessionId,
  takeStashedSessionId,
} from '../launchSession';
import {
  ackNativeSystemAction,
  checkNativeAppUpdate,
  clearNativeLocalNotifications,
  downloadAndInstallNativeUpdate,
  getNativeAppVersion,
  getNativeKeepAliveStatus,
  getNativeNotificationPermission,
  hasNativeAppUpdate,
  hasNativeDeskProxy,
  hasNativeKeepAlive,
  hasNativeLocalNotify,
  hasNativePip,
  hasNativePush,
  hasNativeWidgetAvatarSync,
  type NativeAppUpdateInfo,
  type NativeAppUpdateProgress,
  type NativeKeepAliveStatus,
  type NativePipAspect,
  type NativePipStatus,
  type NativeUpdateChannel,
  postNativeLocalNotification,
  pushNativePipState,
  pushNativeWidgetAvatar,
  pushNativeWidgetState,
  registerNativeDeskFetcher,
  requestNativeIgnoreBatteryOptimizations,
  requestNativeNotificationPermission,
  resolveNativePushGatewayOrigin,
  setNativeKeepAlive,
  setNativePipAspect,
  setNativePipAuto,
  setNativeUpdateChannel,
  startNativePip,
  stopNativePip,
  subscribeNativeAppUpdateProgress,
  subscribeNativePipState,
  subscribeNativeSystemActions,
} from '../nativeBridge';
import type { DeskPipTracker, NativePipFollowMode } from '../pipState';
import {
  isStandalone,
  PHONE_PUSH_ENABLED_KEY,
  pushAvailability,
  setNativePushGatewayResolver,
  subscribePush,
} from '../push';
import { acceptPushSubscription, pushDeps, turnPushOff, turnPushOn } from '../pushToggle';
import { SendOutbox } from '../sendOutbox';
import { watchShellUpdate } from '../shellUpdate';
import { loadActiveDeviceId, loadDevices, saveActiveDeviceId, saveDevices } from '../storage';
import { hadPairing, requestPersistence, storageLossNotice, syncPairedMark } from '../storageGuard';
import {
  createRemoteSystemActionQueue,
  executeNotificationAction,
  parseNativeSystemAction,
  type SystemActionInvoker,
} from '../systemActions';
import { syncWakeLock } from '../wakeLock';
import { DeskWidgetTracker, takeWidgetAvatarsToPush } from '../widgetState';
import { RelayBundle } from './bundle';
import { watchDeskChrome } from './chrome';
import { createDeviceDrawer, DESKTOP_DRAWER_QUERY } from './deviceDrawer';
import { splashEntryVisible } from './deviceEntry';
import { createDeskDevices, deskUrl, toggleDeskPush } from './devices';
import { formatDiagnostics } from './diagnostics';
import { themeOfFrame, watchFrameTheme } from './drawerTheme';
import { installDeskImmersion } from './immersion';
import {
  buildReady,
  clearBootRetry,
  clearDeskMeta,
  type DeskMeta,
  deskBase,
  downloadProgress,
  handleBootStuck,
  loadDeskMeta,
  markBuildReady,
  saveDeskMeta,
  upgradedBuild,
  withTimeout,
} from './launch';
import { installLeaveGuard } from './leaveGuard';
import {
  initialDeskLink,
  parsePushPending,
  parseRemotePushSubscription,
  reduceDeskLink,
  toRemoteLinkStatus,
} from './linkModel';
import { createLocalNotifyDispatcher } from './localNotify';
import { createOutboxBridge } from './outboxBridge';
import { takeInviteFromUrl } from './pairInvite';
import { liveSidebarReady, mountSidebarPass, openLiveSidebar, sidebarZones } from './sidebarPass';
import {
  createSnapshotTracker,
  DESK_READS_CACHE,
  loadReads,
  loadSharedReads,
  loadSnapshot,
  mountSnapshot,
  offlineSnapshotNote,
  pruneSharedReads,
  pruneSnapshots,
  saveReads,
  saveSharedReads,
  saveSnapshot,
} from './snapshot';
import { type DeskAsset, type DeskFrame, DeskTunnel } from './tunnel';
import { ensureDeskWorker } from './worker';

const DESK_CACHE_PREFIX = 'enso-desk-';
const META_TIMEOUT_MS = 25_000;
/** 启动阶段的单次存储调用上限：超时就当没缓存，照常连桌面 */
const STORAGE_TIMEOUT_MS = 1500;
/** 迟迟连不上隧道（多为 iOS SW / 存储卡死）就自动整页重载一次 */
const BOOT_STUCK_MS = 10_000;
const SHELL_VERSION = typeof __COMMIT__ === 'string' ? __COMMIT__ : 'dev';

const $ = (id: string) => document.getElementById(id) as HTMLElement;

interface SplashAction {
  label: string;
  onClick(): void;
}

/** 已判定无法使用（旧桌面）：后续连接状态、超时提示不再覆盖结论 */
let stopped = false;
/** 界面在用时关闭/后退要二次确认；出错页或配对页不再拦 */
let leaveGuard: { release(): void } | null = null;
/** 配对新电脑 / 首次配对覆盖层 */
let activePairView: { unmount(): void } | null = null;

function setSplashActions(actions: SplashAction[]): void {
  const box = $('splash-actions');
  box.replaceChildren();
  if (actions.length === 0) {
    box.hidden = true;
    return;
  }
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'devices-entry';
    btn.textContent = action.label;
    btn.addEventListener('click', action.onClick);
    box.append(btn);
  }
  box.hidden = false;
}

function splash(text: string, actions: SplashAction[] = []): void {
  if (stopped) return;
  leaveGuard?.release();
  loading = false;
  $('frames').style.visibility = 'hidden';
  $('splash').style.display = 'flex';
  $('splash-text').textContent = text;
  setSplashActions(actions);
  renderEntry();
}

/** 启动进度：只在仍处于加载阶段时更新，不覆盖错误结论 */
let loading = true;
function progress(text: string): void {
  if (!loading || stopped) return;
  $('splash-text').textContent = text;
}

function revealFrames(): void {
  loading = false;
  $('splash').style.display = 'none';
  setSplashActions([]);
  $('frames').style.visibility = 'visible';
  renderStatus();
}

const STATE_TEXT: Record<ConnState, string> = {
  connecting: '连接中…',
  online: '',
  'host-offline': '桌面不在线',
  offline: '已断开，正在重连…',
  unauthorized: '配对已失效',
  replaced: '已在其他页面打开',
};

const LOADING_TEXT: Partial<Record<ConnState, string>> = {
  connecting: '正在连接中继…',
  online: '正在等待桌面响应…',
  'host-offline': '桌面不在线，等它上线后自动连接…',
  offline: '网络已断开，正在重连…',
};

/** 正盖着上次的界面快照：在线时提示还在同步、暂不能操作 */
let syncing = false;
/** 盖着的快照是什么时候存的（旧快照没有记录） */
let coverSavedAt: number | null = null;
/** 已在线但 renderer 还没续上（回前台换链后）：别让界面看着像卡死 */
let resuming = false;
let lastState: ConnState = 'connecting';
let outboxBadgeText = '';
/** 壳的设备抽屉建好后才有：之前的启动画面不给入口 */
let openDevices: (() => void) | null = null;

function renderEntry(): void {
  $('splash-devices').hidden = !splashEntryVisible({
    stopped,
    canOpen: openDevices !== null,
    splash: $('splash').style.display !== 'none',
  });
}

function renderStatus(): void {
  const el = $('status');
  const text =
    lastState === 'online'
      ? syncing
        ? '正在同步…'
        : resuming
          ? '正在恢复连接…'
          : ''
      : STATE_TEXT[lastState];
  const away =
    lastState === 'host-offline' ? '桌面不在线' : lastState === 'offline' ? '网络未连接' : null;
  const base = away && syncing ? offlineSnapshotNote(coverSavedAt, new Date(), away) : text;
  const shown = base && outboxBadgeText ? `${base} · ${outboxBadgeText}` : base || outboxBadgeText;
  el.textContent = shown;
  el.style.display = shown && !loading ? 'block' : 'none';
}

function commitPairedDevice(paired: PairedDevice): void {
  const next = upsertDevice(loadDevices(), paired);
  saveDevices(next);
  saveActiveDeviceId(paired.pairId);
  leaveGuard?.release();
  location.replace(deskUrl(paired.pairId));
}

function showPairOverlay(opts: {
  autoInvite?: string | null;
  notice?: string | null;
  onCancel?: () => void;
  onPaired?: (paired: PairedDevice) => void;
}): void {
  activePairView?.unmount();
  activePairView = null;
  let cancelled = false;
  activePairView = {
    unmount() {
      cancelled = true;
    },
  };
  void import('./pairView').then(({ mountPairView }) => {
    if (cancelled) return;
    activePairView = mountPairView({
      autoInvite: opts.autoInvite,
      notice: opts.notice,
      onPaired: (paired) => {
        activePairView?.unmount();
        activePairView = null;
        (opts.onPaired ?? commitPairedDevice)(paired);
      },
      onCancel: opts.onCancel
        ? () => {
            activePairView?.unmount();
            activePairView = null;
            opts.onCancel?.();
          }
        : undefined,
    });
  });
}

async function main(): Promise<void> {
  (window as { __deskBoot?: boolean }).__deskBoot = true;
  const nativeDeskProxy = hasNativeDeskProxy();
  if (!nativeDeskProxy && !('serviceWorker' in navigator)) {
    splash('当前浏览器不支持 Service Worker，无法使用。');
    return;
  }

  // 兼容旧 /desk /desk.html 书签：统一规整到根路径 /
  const invite = takeInviteFromUrl();
  const params = new URLSearchParams(location.search);
  const devices = loadDevices();
  const wantPair = params.has('pair');

  if (invite) {
    $('splash').style.display = 'none';
    showPairOverlay({
      autoInvite: invite,
      onCancel: devices.length > 0 ? () => location.replace('/') : undefined,
    });
    return;
  }

  const device =
    devices.find((d) => d.pairId === params.get('device')) ??
    pickActive(devices, loadActiveDeviceId());

  if (!device || wantPair) {
    $('splash').style.display = 'none';
    const notice = !device
      ? storageLossNotice({
          paired: false,
          marked: await withTimeout(hadPairing(), STORAGE_TIMEOUT_MS, false),
          standalone: isStandalone(),
        })
      : null;
    showPairOverlay({
      notice,
      onCancel: device ? () => location.replace(deskUrl(device.pairId)) : undefined,
    });
    return;
  }

  saveActiveDeviceId(device.pairId);
  void requestPersistence();
  void syncPairedMark(true);
  const urlSession = parseSessionFromSearch(location.search);
  const urlSecretary = parseSecretaryFromSearch(location.search);
  const urlIntent = parseLaunchIntentFromSearch(location.search);
  if (params.has('session')) params.delete('session');
  if (params.has('secretary')) params.delete('secretary');
  if (params.has('intent')) params.delete('intent');
  if (params.has('text')) params.delete('text');
  if (params.get('device') !== device.pairId) {
    params.set('device', device.pairId);
  }
  const normalizedUrl = `/?${params}`;
  if (`${location.pathname}${location.search}` !== normalizedUrl) {
    history.replaceState(null, '', normalizedUrl);
  }

  let bootStage = '初始化服务';
  const bootWatchdog = setTimeout(() => {
    handleBootStuck(bootStage, {
      storage: sessionStorage,
      show: (msg) => splash(msg),
      reload: () => {
        navigator.serviceWorker.controller?.postMessage({ type: 'shell-fresh' });
        location.reload();
      },
      later: (fn, ms) => setTimeout(fn, ms),
    });
  }, BOOT_STUCK_MS);

  const cached = loadDeskMeta(localStorage, device.pairId);
  const cacheStorage = typeof caches === 'undefined' ? null : caches;

  /** 某个构建曾完整起来过（资源都在 SW 缓存里）：可以不等宿主，直接起 renderer */
  const cachedBuild = async (meta: DeskMeta): Promise<boolean> => {
    if (!cacheStorage) return false;
    try {
      const ready = cacheStorage
        .open(`${DESK_CACHE_PREFIX}${meta.version}`)
        .then((cache) => buildReady(cache, location.origin, deskBase(device.pairId, meta.version)));
      return await withTimeout(ready, STORAGE_TIMEOUT_MS, false);
    } catch {
      return false;
    }
  };

  // 并行完成启动期独立 I/O（取冷启动会话、就绪 SW、读共享缓存、检查已缓存构建，及按需加载 iOS 画中画）
  const [stashedSession, , sharedReads, cachedReady, pipMod] = await Promise.all([
    urlSession
      ? Promise.resolve(urlSession)
      : withTimeout(takeStashedSessionId(), STORAGE_TIMEOUT_MS, null),
    nativeDeskProxy
      ? Promise.resolve()
      : ensureDeskWorker(navigator.serviceWorker, (stage) => {
          bootStage = stage;
        }),
    withTimeout(
      loadSharedReads(device.pairId),
      STORAGE_TIMEOUT_MS,
      new Map<string, { h: string; json: string }>()
    ),
    cached ? cachedBuild(cached) : Promise.resolve(false),
    hasNativePip() ? import('../pipState') : Promise.resolve(null),
  ]);
  const launchSessionId = stashedSession;
  bootStage = '启动隧道';

  const frames = $('frames');
  const keyboard = installKeyboardInset(window);
  const iframes: Partial<Record<RemoteFrameKind, HTMLIFrameElement>> = {};
  const attached: Partial<Record<RemoteFrameKind, DeskFrame>> = {};
  let base = '';
  let version = '';
  let leaving = false;
  let settingsLoaded = false;
  let optimisticHydrated = false;
  let snapshot: HTMLIFrameElement | null = null;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  let snapshotBlobs: string[] = [];
  const immersion = installDeskImmersion({
    frames: () => [iframes.main, snapshot],
  });

  if (!nativeDeskProxy && 'serviceWorker' in navigator) {
    watchShellUpdate({
      container: navigator.serviceWorker,
      doc: document,
      storage: sessionStorage,
      canReloadNow: () => !settingsLoaded && !stopped && activePairView === null,
      reload: () => {
        leaveGuard?.release();
        location.reload();
      },
    });
  }

  /** 只读结果缓存（shim 从父页面取用）：重启 PWA 后带 hash 询问，没变就不用重下设置和历史 */
  const reads = new Map<string, { h: string; json: string }>();
  const readsSignature = (map: Map<string, { h: string; json: string }>): string =>
    [...map.entries()]
      .map(([k, v]) => `${k}\0${v.h}`)
      .sort()
      .join('\n');
  let savedReadsSig = '';
  (window as Window & { __ensoRemoteReads?: unknown }).__ensoRemoteReads = reads;

  let link = initialDeskLink(device.label, localStorage.getItem(PHONE_PUSH_ENABLED_KEY) === 'on');
  const linkListeners = new Set<(status: ReturnType<typeof toRemoteLinkStatus>) => void>();
  const deskWidget = new DeskWidgetTracker();
  /** 画中画只在 iOS 原生壳里有：浏览器 / PWA 不下载也不建追踪器，零额外开销 */
  const deskPip: DeskPipTracker | null = pipMod ? new pipMod.DeskPipTracker() : null;
  let lastWidgetSnapshot: ReturnType<DeskWidgetTracker['buildSnapshot']> | null = null;

  const syncForegroundPresence = () => {
    const visible = document.visibilityState === 'visible';
    const hold =
      visible &&
      lastState === 'online' &&
      Boolean(
        lastWidgetSnapshot &&
          (lastWidgetSnapshot.runningCount > 0 || lastWidgetSnapshot.pendingCount > 0)
      );
    void syncWakeLock(hold);
  };

  const currentPipTheme = (): 'dark' | 'light' => {
    const frameTheme = themeOfFrame(iframes.main);
    if (frameTheme) return frameTheme.dark ? 'dark' : 'light';
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  };
  const pipSync = pipMod
    ? pipMod.createTrailingThrottle(() => {
        if (!deskPip) return;
        pushNativePipState(
          deskPip.buildSnapshot({
            deviceLabel: link.deviceLabel,
            connectionState: link.state,
            theme: currentPipTheme(),
          })
        );
      })
    : null;
  const schedulePipSync = () => {
    pipSync?.schedule();
  };
  const syncedWidgetAvatars = new Set<string>();
  const inFlightWidgetAvatars = new Set<string>();
  let syncWidgetAvatars: (() => void) | null = null;
  const parseSecretaryIdFromInvokePayload = (payload: string): string | undefined => {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].trim()) {
        return parsed[0].trim();
      }
    } catch {}
    return undefined;
  };
  const syncNativeDeskWidget = (ingestReads = false) => {
    if (ingestReads) {
      const settingsJson = reads.get(`${IPC_CHANNELS.SETTINGS_READ}\0[]`)?.json;
      const authorityJson = reads.get(`${IPC_CHANNELS.SOURCE_AUTHORITY_READ}\0[]`)?.json;
      const conversationsJson = reads.get(`${IPC_CHANNELS.CONVERSATIONS_READ}\0[]`)?.json;
      for (const tracker of deskPip ? [deskWidget, deskPip] : [deskWidget]) {
        tracker.ingestSettingsJson(settingsJson);
        tracker.ingestSourceAuthorityJson(authorityJson);
        tracker.ingestConversationsJson(conversationsJson);
      }
      const statePrefix = `${IPC_CHANNELS.SECRETARY_GET_STATE}\0`;
      for (const [key, entry] of reads) {
        if (!key.startsWith(statePrefix)) continue;
        const fallbackId = parseSecretaryIdFromInvokePayload(key.slice(statePrefix.length));
        deskWidget.ingestSecretaryStateJson(entry.json, fallbackId);
      }
    }
    const widgetSnap = deskWidget.buildSnapshot({
      deviceLabel: link.deviceLabel,
      connectionState: link.state,
      transport: link.transport ?? '',
      rttMs: link.rttMs,
    });
    lastWidgetSnapshot = widgetSnap;
    pushNativeWidgetState(widgetSnap);
    if (document.visibilityState === 'visible') applyAppBadge(widgetSnap.pendingCount);
    syncForegroundPresence();
    syncWidgetAvatars?.();
    schedulePipSync();
  };
  const publishLink = (next: typeof link) => {
    if (next === link) return;
    link = next;
    const status = toRemoteLinkStatus(link, pushAvailability());
    for (const listener of linkListeners) listener(status);
    syncNativeDeskWidget();
  };

  let pipStatus: NativePipStatus = {
    supported: true,
    active: false,
    auto: pipMod ? pipMod.loadNativePipAuto(localStorage) : false,
    aspect: pipMod ? pipMod.loadNativePipAspect(localStorage) : 'portrait',
  };
  let pipFollow: NativePipFollowMode = pipMod ? pipMod.loadNativePipFollow(localStorage) : 'opened';
  const pipListeners = new Set<() => void>();
  const publishPip = (next: NativePipStatus) => {
    pipStatus = next;
    for (const listener of pipListeners) listener();
  };
  if (deskPip) {
    deskPip.setFollowMode(pipFollow);
    setNativePipAuto(pipStatus.auto);
    setNativePipAspect(pipStatus.aspect ?? 'portrait');
    subscribeNativePipState(publishPip);
  }

  let tunnel!: DeskTunnel;
  const outbox = new SendOutbox(device.pairId);
  const syncOutboxBadge = () => {
    const c = outbox.counts();
    outboxBadgeText =
      c.failed > 0
        ? `${c.failed} 条发送失败`
        : c.pending + c.sending > 0
          ? `${c.pending + c.sending} 条待发送`
          : '';
    renderStatus();
  };
  outbox.subscribe(syncOutboxBadge);
  syncOutboxBadge();
  (window as Window & { __ensoOutbox?: SendOutbox }).__ensoOutbox = outbox;

  const outboxBridge = createOutboxBridge({
    outbox,
    isOnline: () => tunnel.isSlotReady('main') && attached.main !== undefined,
    invoker: () => attached.main?.invoke ?? null,
  });

  const openRePair = () => {
    showPairOverlay({
      onCancel: () => {},
      onPaired: (paired) => {
        leaving = true;
        outbox.dispose();
        tunnel.stop();
        commitPairedDevice(paired);
      },
    });
  };
  const removeCurrentDevice = () => {
    leaving = true;
    outbox.dispose();
    tunnel.stop();
    const outcome = unpairStoredDevice(loadDevices(), device.pairId, device.pairId);
    clearDeskMeta(localStorage, device.pairId);
    leaveGuard?.release();
    location.replace(outcome.fallback ? deskUrl(outcome.fallback.pairId) : '/');
  };

  function showState(state: ConnState): void {
    lastState = state;
    renderStatus();
    syncForegroundPresence();
    const text = LOADING_TEXT[state];
    if (text) progress(text);
    if (state === 'unauthorized') {
      splash('配对已失效，请重新配对或移除此设备。', [
        { label: '重新配对', onClick: openRePair },
        { label: '移除此配对', onClick: removeCurrentDevice },
      ]);
    }
    if (state === 'replaced') {
      splash('已在其他页面打开，关闭那个页面或在此页重新连接。', [
        { label: '在此页重连', onClick: () => location.reload() },
      ]);
    }
  }

  tunnel = new DeskTunnel(
    device,
    (state) => {
      showState(state);
      publishLink(reduceDeskLink(link, { type: 'state', state }));
    },
    (error) => {
      if (error === 'host-outdated') {
        splash('桌面端版本过旧，请升级桌面端后再试。');
        stopped = true;
        renderEntry();
      } else if (error === 'renderer-missing') {
        splash('桌面端缺少浏览器版资源，请更新或重新构建桌面版。');
      } else {
        splash(`桌面拒绝连接：${error}`);
      }
    },
    {
      onTransport: (transport) =>
        publishLink(reduceDeskLink(link, { type: 'transport', transport })),
      onRtt: (rttMs) => publishLink(reduceDeskLink(link, { type: 'rtt', rttMs })),
      onResuming: (active) => {
        resuming = active;
        renderStatus();
      },
      onLinkDrop: (drop) => publishLink(reduceDeskLink(link, { type: 'link-drop', drop })),
      onSlotReady: (kind) => {
        if (kind === 'main') outboxBridge.flush();
      },
      onBuild: (reported, platform) => {
        const next = upgradedBuild(version, reported, platform);
        if (!next) return false;
        saveDeskMeta(localStorage, device.pairId, next);
        leaving = true;
        leaveGuard?.release();
        location.reload();
        return true;
      },
      getPrefetch: () => collectPrefetchItems(reads),
      onPushConfig: (key) => {
        publishLink(reduceDeskLink(link, { type: 'push-config', key }));
        if (hasNativePush()) {
          setNativePushGatewayResolver(() => resolveNativePushGatewayOrigin(device.relayUrl));
        }
        if (localStorage.getItem(PHONE_PUSH_ENABLED_KEY) !== 'on') return;
        void subscribePush(key).then((result) => {
          if (result.ok)
            tunnel.sendGuest({ type: 'push-subscribe', subscription: result.subscription });
        });
      },
    }
  );

  const mount = (kind: RemoteFrameKind): HTMLIFrameElement => {
    const iframe = document.createElement('iframe');
    iframe.className = kind;
    iframe.allow = 'clipboard-read; clipboard-write';
    iframe.src = `${base}/index.html`;
    iframe.addEventListener('load', () => {
      const doc = iframe.contentDocument;
      if (doc) keyboard?.watchDocument(doc);
      immersion.applyToFrame(iframe);
    });
    frames.appendChild(iframe);
    iframes[kind] = iframe;
    return iframe;
  };

  let viewedSessionId: string | null = null;
  const useLocalNotifyControl = hasNativeLocalNotify() && !hasNativePush();
  let localNotifyState = {
    enabled: localStorage.getItem(PHONE_PUSH_ENABLED_KEY) !== 'off',
    permitted: true,
    busy: false,
  };
  const localNotifyListeners = new Set<() => void>();
  const publishLocalNotify = (patch: Partial<typeof localNotifyState>) => {
    localNotifyState = { ...localNotifyState, ...patch };
    for (const listener of localNotifyListeners) listener();
  };
  const refreshLocalNotifyPermission = () => {
    if (!useLocalNotifyControl) return;
    void getNativeNotificationPermission().then((permitted) => {
      publishLocalNotify({ permitted });
    });
  };
  refreshLocalNotifyPermission();

  const localNotify = createLocalNotifyDispatcher({
    isEnabled: () =>
      hasNativeLocalNotify() &&
      (!useLocalNotifyControl || (localNotifyState.enabled && localNotifyState.permitted)),
    isHidden: () => document.visibilityState !== 'visible',
    viewedSessionId: () => viewedSessionId,
    describeSession: (sid) => deskWidget.describeSession(sid, link.deviceLabel),
    post: postNativeLocalNotification,
    clear: clearNativeLocalNotifications,
  });

  let keepAliveState: NativeKeepAliveStatus = {
    enabled: false,
    running: false,
    ignoringBatteryOptimizations: true,
  };
  const keepAliveListeners = new Set<() => void>();
  const publishKeepAlive = (next: NativeKeepAliveStatus) => {
    keepAliveState = next;
    for (const listener of keepAliveListeners) listener();
  };
  const refreshKeepAliveStatus = () => {
    if (!hasNativeKeepAlive()) return;
    void getNativeKeepAliveStatus().then((status) => {
      if (status) publishKeepAlive(status);
    });
  };
  refreshKeepAliveStatus();

  let appUpdateState: {
    versionName: string | null;
    versionCode: number | null;
    channel: NativeUpdateChannel;
    checking: boolean;
    info: NativeAppUpdateInfo | null;
    progress: NativeAppUpdateProgress;
    error: string | null;
  } = {
    versionName: null,
    versionCode: null,
    channel: 'stable',
    checking: false,
    info: null,
    progress: { phase: 'idle' },
    error: null,
  };
  const appUpdateListeners = new Set<() => void>();
  const publishAppUpdate = (patch: Partial<typeof appUpdateState>) => {
    appUpdateState = { ...appUpdateState, ...patch };
    for (const listener of appUpdateListeners) listener();
  };
  if (hasNativeAppUpdate()) {
    void getNativeAppVersion().then((ver) => {
      if (ver) {
        publishAppUpdate({
          versionName: ver.versionName,
          versionCode: ver.versionCode,
          channel: ver.channel,
        });
      }
    });
    subscribeNativeAppUpdateProgress((progress) => {
      publishAppUpdate({
        progress,
        checking: progress.phase === 'checking',
        ...(progress.phase === 'error' && progress.message ? { error: progress.message } : {}),
      });
    });
  }

  const push = pushDeps((message) => tunnel.sendGuest(message));
  const navigate = (url: string) => {
    leaveGuard?.release();
    location.replace(url);
  };
  const drawer = createDeviceDrawer({
    doc: document,
    currentId: device.pairId,
    devices: createDeskDevices({
      currentId: device.pairId,
      load: loadDevices,
      navigate,
      openPair: openRePair,
      onCurrentLabel: (label) => publishLink(reduceDeskLink(link, { type: 'label', label })),
      stopCurrent: () => {
        leaving = true;
        outbox.dispose();
        tunnel.stop();
      },
      forgetDesk: (pairId) => clearDeskMeta(localStorage, pairId),
    }),
    link: () => {
      const relayKind = tunnel.diagnostics().relayKind;
      return {
        ...toRemoteLinkStatus(link, pushAvailability()),
        ...(relayKind === 'quic' || relayKind === 'ws' ? { relayKind } : {}),
      };
    },
    onLink(listener) {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    togglePush: () =>
      void toggleDeskPush({
        enabled: () => link.pushEnabled,
        vapidPublicKey: () => link.vapidPublicKey,
        setPending: (pending) => publishLink(reduceDeskLink(link, { type: 'push', ...pending })),
        turnOn: (key) => turnPushOn(key, push),
        turnOff: () => bridge.setPushSubscription?.(null),
      }),
    theme: () => themeOfFrame(iframes.main),
    watchTheme: (listener) => watchFrameTheme(iframes.main, listener),
    diagnostics: () =>
      formatDiagnostics({
        now: Date.now(),
        bornAt: tunnel.bornAt,
        build: version,
        shellVersion: SHELL_VERSION,
        userAgent: navigator.userAgent,
        visibility: document.visibilityState,
        link: {
          ...toRemoteLinkStatus(link, pushAvailability()),
          ...tunnel.diagnostics(),
        },
        trace: tunnel.trace,
        linkDrops: tunnel.linkDrops(),
      }),
    wide: () => matchMedia(DESKTOP_DRAWER_QUERY).matches,
    shellVersion: SHELL_VERSION,
    outbox: {
      list: () => outbox.list(),
      onChange: (listener) => outbox.subscribe(() => listener()),
      retry: outboxBridge.retry,
      discard: outboxBridge.discard,
    },
    localNotify: useLocalNotifyControl
      ? {
          state: () => localNotifyState,
          onChange(listener: () => void) {
            localNotifyListeners.add(listener);
            return () => localNotifyListeners.delete(listener);
          },
          toggle() {
            if (localNotifyState.busy) return;
            if (localNotifyState.enabled && localNotifyState.permitted) {
              localStorage.setItem(PHONE_PUSH_ENABLED_KEY, 'off');
              clearNativeLocalNotifications();
              publishLocalNotify({ enabled: false });
              return;
            }
            localStorage.setItem(PHONE_PUSH_ENABLED_KEY, 'on');
            publishLocalNotify({ enabled: true, busy: true });
            void requestNativeNotificationPermission().then((permitted) => {
              publishLocalNotify({ permitted, busy: false });
            });
          },
          requestPermission() {
            if (localNotifyState.busy) return;
            publishLocalNotify({ busy: true });
            void requestNativeNotificationPermission().then((permitted) => {
              publishLocalNotify({ permitted, busy: false });
            });
          },
        }
      : undefined,
    keepAlive: hasNativeKeepAlive()
      ? {
          state: () => keepAliveState,
          onChange(listener: () => void) {
            keepAliveListeners.add(listener);
            return () => keepAliveListeners.delete(listener);
          },
          setEnabled(enabled: boolean) {
            setNativeKeepAlive(enabled);
            publishKeepAlive({ ...keepAliveState, enabled });
            refreshKeepAliveStatus();
          },
          requestIgnoreBatteryOptimizations() {
            requestNativeIgnoreBatteryOptimizations();
          },
        }
      : undefined,
    appUpdate: hasNativeAppUpdate()
      ? {
          state: () => appUpdateState,
          onChange(listener: () => void) {
            appUpdateListeners.add(listener);
            return () => appUpdateListeners.delete(listener);
          },
          setChannel(channel: NativeUpdateChannel) {
            setNativeUpdateChannel(channel);
            publishAppUpdate({ channel, info: null, error: null });
          },
          check() {
            publishAppUpdate({ checking: true, error: null, progress: { phase: 'checking' } });
            void checkNativeAppUpdate().then((info) => {
              publishAppUpdate({
                checking: false,
                info,
                error: info?.error ?? null,
                progress: { phase: 'idle' },
              });
            });
          },
          install() {
            publishAppUpdate({ error: null, progress: { phase: 'downloading', progress: 0 } });
            void downloadAndInstallNativeUpdate().then((res) => {
              if (!res.ok) {
                publishAppUpdate({
                  error: res.error ?? '安装更新失败',
                  progress: { phase: 'error', message: res.error },
                });
              }
            });
          },
        }
      : undefined,
    pip:
      deskPip && pipMod
        ? {
            state: () => ({ ...pipStatus, follow: pipFollow }),
            onChange(listener: () => void) {
              pipListeners.add(listener);
              return () => pipListeners.delete(listener);
            },
            toggle() {
              if (pipStatus.active) {
                stopNativePip();
                return;
              }
              pipSync?.flush();
              startNativePip();
            },
            setAuto(enabled: boolean) {
              pipMod.saveNativePipAuto(localStorage, enabled);
              setNativePipAuto(enabled);
              publishPip({ ...pipStatus, auto: enabled });
            },
            setAspect(aspect: NativePipAspect) {
              pipMod.saveNativePipAspect(localStorage, aspect);
              setNativePipAspect(aspect);
              publishPip({ ...pipStatus, aspect });
            },
            setFollow(mode: NativePipFollowMode) {
              pipFollow = mode;
              pipMod.saveNativePipFollow(localStorage, mode);
              if (deskPip.setFollowMode(mode)) pipSync?.flush();
              publishPip({ ...pipStatus });
            },
          }
        : undefined,
  });
  openDevices = () => {
    refreshKeepAliveStatus();
    refreshLocalNotifyPermission();
    drawer.open();
  };
  $('splash-devices').addEventListener('click', openDevices);
  renderEntry();

  const remoteSystemActions = createRemoteSystemActionQueue((id, ok, error) => {
    ackNativeSystemAction(id, ok, error);
  });

  const bridge: RemoteBridge = {
    platform: 'linux',
    attach(kind) {
      if (kind === 'main') outboxBridge.resetWaiters();
      attached[kind]?.close();
      const frame = tunnel.attach(kind, () => {
        const iframe = iframes[kind];
        void (async () => {
          await keepSnapshot();
          settingsLoaded = false;
          optimisticHydrated = false;
          await coverWithSnapshot();
          if (iframes[kind] !== iframe) return;
          iframe?.remove();
          delete iframes[kind];
          const fresh = mount(kind);
          if (kind === 'main') {
            const currentFrame = attached.main;
            setTimeout(() => {
              if (iframes.main === fresh && attached.main === currentFrame && !leaving) {
                tunnel.note('reset-retry');
                fresh.remove();
                delete iframes.main;
                mount('main');
              }
            }, 8_000);
          }
        })();
      });
      attached[kind] = frame;
      if (kind === 'main') {
        frame.on(IPC_CHANNELS.AGENT_EVENT, (payload) => {
          if (deskWidget.applyAgentEventPayload(payload)) syncNativeDeskWidget();
          if (deskPip?.applyAgentEventPayload(payload)) schedulePipSync();
          localNotify.handleAgentEventPayload(payload);
        });
        frame.on(IPC_CHANNELS.CONVERSATIONS_PATCH, (payload) => {
          if (deskWidget.applyConversationsPatchPayload(payload)) syncNativeDeskWidget();
          if (deskPip?.applyConversationsPatchPayload(payload)) schedulePipSync();
        });
        frame.on(IPC_CHANNELS.SECRETARY_LIST_CHANGED, (payload) => {
          if (deskWidget.applySecretaryListChangedPayload(payload)) syncNativeDeskWidget();
        });
        frame.on(IPC_CHANNELS.SECRETARY_STATE_CHANGED, (payload) => {
          if (deskWidget.applySecretaryStateChangedPayload(payload)) syncNativeDeskWidget();
        });
      }
      return {
        invoke: (channel, payload) => {
          const queued = kind === 'main' ? outboxBridge.invoke(channel, payload) : null;
          const result = queued ?? frame.invoke(channel, payload);
          if (deskPip && pipMod && kind === 'main') {
            if (
              channel === IPC_CHANNELS.AGENT_PROMPT ||
              channel === IPC_CHANNELS.SOURCE_CONVERSATION_SELECT
            ) {
              const sessionId = pipMod.parseInvokeSessionId(payload);
              if (sessionId && deskPip.setFocusedSession(sessionId)) schedulePipSync();
            } else if (channel === IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL) {
              const conversationId = pipMod.parseInvokeSessionId(payload);
              if (conversationId) {
                deskPip.setFocusedSession(conversationId);
                schedulePipSync();
                void result.then(
                  (json) => {
                    if (deskPip.ingestHistoryTail(conversationId, json)) schedulePipSync();
                  },
                  () => {}
                );
              }
            }
          }
          if (channel === IPC_CHANNELS.SETTINGS_READ)
            void result.then(() => {
              if (!settingsLoaded) void markReady(version);
              settingsLoaded = true;
              syncNativeDeskWidget(true);
            });
          if (
            channel === IPC_CHANNELS.CONVERSATIONS_READ ||
            channel === IPC_CHANNELS.SOURCE_AUTHORITY_READ
          )
            void result.then(() => syncNativeDeskWidget(true));
          if (channel === IPC_CHANNELS.SECRETARY_LIST) {
            void result.then(
              (json) => {
                if (deskWidget.ingestSecretaryListJson(json)) syncNativeDeskWidget();
              },
              () => {}
            );
          }
          if (channel === IPC_CHANNELS.SECRETARY_GET_STATE) {
            // 回包可能只是 same / 增量：等 shim 把完整值写回读缓存后再从缓存取
            void result.then(
              () => window.setTimeout(() => syncNativeDeskWidget(true), 0),
              () => {}
            );
          }
          return result;
        },
        send: frame.send,
        on: frame.on,
        close: () => {
          frame.close();
          if (attached[kind] === frame) delete attached[kind];
        },
      };
    },
    leader: () => tunnel.leader,
    prefetch: {
      take: (key, expectedHash) => {
        const pending = tunnel.takePrefetch(key, expectedHash);
        if (pending && key === `${IPC_CHANNELS.SETTINGS_READ}\0[]`) {
          void pending.then((hit) => {
            if (hit !== null && hit !== undefined && !settingsLoaded) {
              settingsLoaded = true;
              void markReady(version);
            }
          });
        }
        return pending;
      },
    },
    optimistic: {
      enabled: true,
      onHydrated: (channel) => {
        if (channel === IPC_CHANNELS.SETTINGS_READ) optimisticHydrated = true;
        syncNativeDeskWidget(true);
      },
      onVerified: (channel) => {
        if (channel === IPC_CHANNELS.SETTINGS_READ && !settingsLoaded) {
          settingsLoaded = true;
          void markReady(version);
        }
        syncNativeDeskWidget(true);
      },
    },
    outbox: {
      list: (sessionId) => outbox.list(sessionId),
      subscribe: (listener) => outbox.subscribe(listener),
      retry: outboxBridge.retry,
      discard: outboxBridge.discard,
    },
    openDevices: () => drawer.open(),
    linkStatus: () => toRemoteLinkStatus(link, pushAvailability()),
    onLinkStatus(callback) {
      linkListeners.add(callback);
      return () => linkListeners.delete(callback);
    },
    vapidPublicKey: () => link.vapidPublicKey,
    setPushSubscription(subscription) {
      if (subscription === null) {
        turnPushOff(push);
        publishLink(
          reduceDeskLink(link, { type: 'push', enabled: false, busy: false, error: null })
        );
        return;
      }
      const parsed = parseRemotePushSubscription(subscription);
      if (!parsed) return;
      acceptPushSubscription(parsed, push);
      publishLink(reduceDeskLink(link, { type: 'push', enabled: true, busy: false, error: null }));
    },
    setPushPending(pending) {
      const parsed = parsePushPending(pending);
      if (!parsed) return;
      publishLink(reduceDeskLink(link, { type: 'push', ...parsed }));
    },
    setViewedSession(sessionId) {
      viewedSessionId = sessionId;
      if (sessionId) localNotify.clearSession(sessionId);
      if (deskPip?.setFocusedSession(sessionId)) schedulePipSync();
    },
    onSystemAction(callback) {
      return remoteSystemActions.subscribe(callback);
    },
    ackSystemAction(id, ok, error) {
      remoteSystemActions.ack(id, ok, error);
    },
  };
  (window as Window & { __ensoRemote?: RemoteBridge }).__ensoRemote = bridge;
  leaveGuard = installLeaveGuard(window, '确定离开 EnsoCode？', () => {
    if (activePairView) {
      activePairView.unmount();
      activePairView = null;
      return true;
    }
    if (drawer.isOpen()) {
      drawer.close();
      return true;
    }
    return false;
  });

  window.addEventListener('enso:back-pressed', (event) => {
    if (event.defaultPrevented) return;
    if (activePairView) {
      activePairView.unmount();
      activePairView = null;
      event.preventDefault();
      return;
    }
    if (drawer.isOpen()) {
      drawer.close();
      event.preventDefault();
      return;
    }
    const frameWin = iframes.main?.contentWindow;
    if (frameWin) {
      const forwarded = new CustomEvent('enso:back-pressed', { cancelable: true });
      frameWin.dispatchEvent(forwarded);
      if (forwarded.defaultPrevented) event.preventDefault();
    }
  });

  let focusGen = 0;
  const focusSession = (sessionId: string) => {
    viewedSessionId = sessionId;
    localNotify.clearSession(sessionId);
    if (deskPip?.setFocusedSession(sessionId)) schedulePipSync();
    const gen = ++focusGen;
    const started = Date.now();
    let sent = 0;
    const tick = () => {
      if (gen !== focusGen) return;
      if (!attached.main) {
        if (Date.now() - started < 60_000) window.setTimeout(tick, 500);
        return;
      }
      attached.main.emit(IPC_CHANNELS.NOTIFICATION_FOCUS_SESSION, [sessionId]);
      sent += 1;
      if (sent < 3) window.setTimeout(tick, sent === 1 ? 1000 : 3000);
    };
    tick();
  };
  if (launchSessionId) focusSession(launchSessionId);

  /**
   * iOS 小组件点击秘书头像：带唯一 requestId 保护性重发，渲染端按 requestId 幂等去重，
   * 避免冷启动 iframe 尚未完成 bind 丢事件，同时保证无对话时不会重复新建多条会话。
   */
  let openSecretaryGen = 0;
  let openSecretarySeq = 0;
  const openSecretaryInDesk = (secretaryId: string) => {
    const gen = ++openSecretaryGen;
    const requestId = `wsec-${Date.now()}-${++openSecretarySeq}`;
    const started = Date.now();
    let sent = 0;
    const tick = () => {
      if (gen !== openSecretaryGen) return;
      if (!attached.main) {
        if (Date.now() - started < 60_000) window.setTimeout(tick, 500);
        return;
      }
      attached.main.emit(IPC_CHANNELS.SECRETARY_OPEN_CONVERSATION, [{ secretaryId, requestId }]);
      sent += 1;
      if (sent < 3) window.setTimeout(tick, sent === 1 ? 1000 : 3000);
    };
    tick();
  };
  if (urlSecretary) openSecretaryInDesk(urlSecretary);

  /** 只在隧道真正接通后才交出调用口：断线时排进队列的审批会在用户已被告知失败后才生效 */
  const waitForMainInvoker = (timeoutMs: number): Promise<SystemActionInvoker | null> => {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const poll = () => {
        if (attached.main && tunnel.isSlotReady('main')) {
          resolve(attached.main.invoke);
          return;
        }
        if (Date.now() >= deadline) {
          resolve(null);
          return;
        }
        window.setTimeout(poll, 120);
      };
      poll();
    });
  };

  const handleNativeSystemAction = (raw: unknown) => {
    const action = parseNativeSystemAction(raw);
    if (!action) {
      const rawId =
        typeof raw === 'object' && raw !== null && typeof (raw as { id?: unknown }).id === 'string'
          ? (raw as { id: string }).id
          : '';
      if (rawId) ackNativeSystemAction(rawId, false, 'invalid-action');
      return;
    }
    if (action.type === 'notification-action') {
      void executeNotificationAction(action, {
        nudge: () => tunnel.nudge('resume'),
        waitForInvoker: waitForMainInvoker,
      }).then((result) => {
        ackNativeSystemAction(action.id, result.ok, result.error);
      });
      return;
    }
    if (action.type === 'app-intent') {
      if (action.intent === 'open-secretary') {
        const targetSec =
          action.secretaryId ?? lastWidgetSnapshot?.secretaries?.[0]?.id ?? 'default';
        openSecretaryInDesk(targetSec);
      } else if (action.intent === 'open-approvals') {
        const pendingSession = lastWidgetSnapshot?.sessions.find((s) => s.pendingCount > 0);
        if (pendingSession) focusSession(pendingSession.id);
      }
      remoteSystemActions.enqueue(action);
      return;
    }
    remoteSystemActions.enqueue(action);
  };

  subscribeNativeSystemActions(handleNativeSystemAction);
  if (urlIntent) {
    handleNativeSystemAction({
      id: `url-intent-${Date.now()}`,
      type: 'app-intent',
      intent: urlIntent.kind,
      ...(urlIntent.secretaryId ? { secretaryId: urlIntent.secretaryId } : {}),
      ...(urlIntent.text ? { text: urlIntent.text } : {}),
    });
  }

  let relay: RelayBundle | null = null;
  const fetchDeskAsset = async (path: string): Promise<DeskAsset> => {
    if (relay && path.startsWith('r/')) {
      let file = '';
      try {
        file = decodeURIComponent(path.slice(2));
      } catch {}
      const hit = file ? await relay.get(file) : null;
      if (hit) return hit;
    }
    return tunnel.fetchAsset(path);
  };

  const deskImageUrl = (path: string) =>
    `${location.origin}/desk/li/${encodeURIComponent(device.pairId)}/${path.slice(3)}`;
  const fetchDeskImage = async (path: string): Promise<DeskAsset> => {
    if (nativeDeskProxy) return fetchDeskAsset(path);
    const url = deskImageUrl(path);
    const hit = cacheStorage
      ? await withTimeout(
          cachedRemoteImage(cacheStorage, url).catch(() => undefined),
          STORAGE_TIMEOUT_MS,
          undefined
        )
      : undefined;
    if (hit) {
      const mime = hit.headers.get('content-type') ?? 'application/octet-stream';
      return { status: 200, mime, body: new Uint8Array(await hit.arrayBuffer()) };
    }
    const asset = await fetchDeskAsset(path);
    if (cacheStorage) void storeRemoteImage(cacheStorage, url, asset).catch(() => {});
    return asset;
  };

  const fetchDeskResource = (path: string): Promise<DeskAsset> =>
    path.startsWith('li/') ? fetchDeskImage(path) : fetchDeskAsset(path);

  syncWidgetAvatars = () => {
    if (!hasNativeWidgetAvatarSync() || link.state !== 'online') return;
    const specs = takeWidgetAvatarsToPush(
      deskWidget.avatarSpecs(),
      syncedWidgetAvatars,
      inFlightWidgetAvatars
    );
    for (const spec of specs) {
      inFlightWidgetAvatars.add(spec.fileName);
      const tunnelPath = `li/${encodeURIComponent(spec.localImageUrl)}`;
      void fetchDeskImage(tunnelPath)
        .then((asset) => {
          if (asset.status === 200 && asset.body.byteLength > 0) {
            pushNativeWidgetAvatar(spec.fileName, asset.body);
            syncedWidgetAvatars.add(spec.fileName);
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlightWidgetAvatars.delete(spec.fileName);
        });
    }
  };

  if (nativeDeskProxy) {
    registerNativeDeskFetcher(fetchDeskResource);
  }
  window.addEventListener('enso:open-session', (event) => {
    const detail = (event as CustomEvent<{ sessionId?: unknown }>).detail;
    const sessionId = parseSessionId(detail?.sessionId);
    if (sessionId) focusSession(sessionId);
  });
  window.addEventListener('enso:open-secretary', (event) => {
    const detail = (event as CustomEvent<{ secretaryId?: unknown }>).detail;
    const secretaryId = parseSecretaryId(detail?.secretaryId);
    if (secretaryId) openSecretaryInDesk(secretaryId);
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data as { type?: unknown; path?: unknown; sessionId?: unknown } | null;
      if (data?.type === 'open-session') {
        const sessionId = parseSessionId(data.sessionId);
        if (sessionId) focusSession(sessionId);
        return;
      }
      const port = event.ports[0];
      if (data?.type !== 'desk-fetch' || typeof data.path !== 'string' || !port) return;
      void fetchDeskResource(data.path).then((asset) => {
        const body = asset.body.slice().buffer;
        port.postMessage({ status: asset.status, mime: asset.mime, body }, [body]);
      });
    });
  }

  const markReady = async (build: string): Promise<void> => {
    if (!build || !cacheStorage) return;
    try {
      const cache = await cacheStorage.open(`${DESK_CACHE_PREFIX}${build}`);
      await markBuildReady(cache, location.origin, deskBase(device.pairId, build));
    } catch {}
  };

  const use = (meta: DeskMeta): void => {
    bridge.platform = meta.platform;
    base = deskBase(device.pairId, meta.version);
    version = meta.version;
  };

  const liveChars = () => iframes.main?.contentDocument?.body?.textContent?.length ?? 0;

  let releasePass: (() => void) | null = null;
  const passToSidebar = (): void => {
    const live = iframes.main?.contentDocument;
    if (!liveSidebarReady(live)) {
      drawer.open();
      return;
    }
    tunnel.note('snapshot-pass');
    dropSnapshot();
    openLiveSidebar(live);
  };
  const layoutPass = (): void => {
    releasePass?.();
    releasePass = null;
    const doc = snapshot?.contentDocument;
    if (!doc) return;
    const zones = sidebarZones(doc, { width: frames.clientWidth, height: frames.clientHeight });
    releasePass = mountSidebarPass(frames, zones, passToSidebar);
  };
  window.addEventListener('resize', () => {
    if (snapshot) layoutPass();
  });

  const dropSnapshot = (): void => {
    if (snapshotTimer) {
      clearInterval(snapshotTimer);
      snapshotTimer = null;
    }
    releasePass?.();
    releasePass = null;
    const el = snapshot;
    snapshot = null;
    const blobs = snapshotBlobs;
    snapshotBlobs = [];
    syncing = false;
    renderStatus();
    const release = () => {
      el?.remove();
      for (const url of blobs) URL.revokeObjectURL(url);
    };
    if (!el) {
      release();
      return;
    }
    tunnel.note('snapshot-reveal');
    el.style.pointerEvents = 'none';
    el.style.opacity = '0';
    setTimeout(release, 200);
  };

  const localSnapshotImage = async (src: string): Promise<string | null> => {
    if (!cacheStorage) return null;
    const hit = await snapshotImage(cacheStorage, new URL(src, location.origin).href);
    if (!hit) return null;
    const url = URL.createObjectURL(await hit.blob());
    snapshotBlobs.push(url);
    return url;
  };

  const coverWithSnapshot = async (): Promise<void> => {
    const saved = await withTimeout(
      loadSnapshot(`${DESK_CACHE_PREFIX}${version}`, base),
      STORAGE_TIMEOUT_MS,
      null
    );
    if (!saved || !iframes.main) return;
    if (snapshotTimer) {
      clearInterval(snapshotTimer);
      snapshotTimer = null;
    }
    const html = snapshot
      ? ''
      : await rehydrateImages(saved.html, (src) =>
          withTimeout(
            localSnapshotImage(src).catch(() => null),
            STORAGE_TIMEOUT_MS,
            null
          )
        );
    if (!iframes.main) return;
    if (!snapshot) {
      const mounted = mountSnapshot(frames, html);
      snapshot = mounted;
      mounted.addEventListener('load', () => {
        immersion.applyToFrame(mounted);
        if (snapshot === mounted) layoutPass();
      });
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(fallbackTimer);
          resolve();
        };
        const fallbackTimer = setTimeout(done, 150);
        mounted.addEventListener('load', done, { once: true });
      });
    }
    syncing = true;
    coverSavedAt = saved.savedAt;
    tunnel.note('snapshot-cover');
    renderStatus();
    const step = createSnapshotTracker(Date.now(), saved.chars);
    snapshotTimer = setInterval(() => {
      if (!snapshot) {
        if (snapshotTimer) clearInterval(snapshotTimer);
        snapshotTimer = null;
        return;
      }
      const ready = step({
        now: Date.now(),
        liveChars: liveChars(),
        settingsLoaded,
        optimisticHydrated,
        liveLoading: Boolean(
          iframes.main?.contentDocument?.querySelector('[data-timeline-loading]')
        ),
        hostOnline: lastState === 'online',
        requestsIdle: tunnel.idle('main'),
      });
      if (!ready) return;
      dropSnapshot();
    }, 100);
  };

  (window as Window & { __deskTrace?: unknown }).__deskTrace = tunnel.trace;

  const keepSnapshot = async (): Promise<void> => {
    if (!version || leaving) return;
    const sig = readsSignature(reads);
    if (sig !== savedReadsSig) {
      savedReadsSig = sig;
      void saveSharedReads(device.pairId, reads).catch(() => {
        savedReadsSig = '';
      });
      void saveReads(`${DESK_CACHE_PREFIX}${version}`, base, reads).catch(() => {});
    }
    const doc = iframes.main?.contentDocument;
    if (snapshot || !settingsLoaded || !doc) return;
    await saveSnapshot(`${DESK_CACHE_PREFIX}${version}`, base, doc).catch(() => {});
  };
  const syncForegroundBadge = () => {
    if (lastWidgetSnapshot) applyAppBadge(lastWidgetSnapshot.pendingCount);
    else navigator.serviceWorker?.controller?.postMessage({ type: 'badge-clear' });
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void keepSnapshot();
    } else {
      syncForegroundBadge();
      localNotify.clearAll();
      refreshKeepAliveStatus();
      refreshLocalNotifyPermission();
    }
    syncForegroundPresence();
  });
  window.addEventListener('pagehide', () => {
    void keepSnapshot();
    void syncWakeLock(false);
  });
  const forwardLifecycleToMainFrame = (eventName: 'enso:background' | 'enso:foreground') => {
    try {
      iframes.main?.contentWindow?.dispatchEvent(new Event(eventName));
    } catch {}
  };
  window.addEventListener('enso:background', () => {
    void keepSnapshot();
    void syncWakeLock(false);
    forwardLifecycleToMainFrame('enso:background');
  });
  window.addEventListener('enso:foreground', () => {
    syncForegroundBadge();
    localNotify.clearAll();
    refreshKeepAliveStatus();
    refreshLocalNotifyPermission();
    syncForegroundPresence();
    forwardLifecycleToMainFrame('enso:foreground');
  });
  syncForegroundBadge();
  setInterval(() => {
    if (document.visibilityState === 'visible') void keepSnapshot();
  }, 60_000);

  const mountFresh = (total: number | undefined, cacheLost: boolean): void => {
    const iframe = mount('main');
    const started = tunnel.downloadedBytes;
    const reason = cacheLost
      ? '本地缓存不在了（可能被系统清理），正在重新下载界面…'
      : '正在下载界面（首次或桌面端升级后需要）…';
    const timer = setInterval(() => {
      const fromRelay = relay?.bytes ?? 0;
      const done = tunnel.downloadedBytes - started + fromRelay;
      progress(`${reason} ${downloadProgress(done, fromRelay ? undefined : total)}`);
    }, 500);
    iframe.addEventListener(
      'load',
      () => {
        clearInterval(timer);
        revealFrames();
      },
      { once: true }
    );
  };

  clearTimeout(bootWatchdog);
  const initialReads =
    sharedReads.size > 0 || !cached
      ? sharedReads
      : await withTimeout(
          loadReads(
            `${DESK_CACHE_PREFIX}${cached.version}`,
            deskBase(device.pairId, cached.version)
          ),
          STORAGE_TIMEOUT_MS,
          new Map<string, { h: string; json: string }>()
        );
  if (initialReads.size > 0) {
    for (const [key, entry] of initialReads) reads.set(key, entry);
    savedReadsSig = readsSignature(reads);
    syncNativeDeskWidget(true);
  }
  tunnel.start();
  const launched = cached !== null && cachedReady;
  if (launched) {
    use(cached);
    mount('main');
    await coverWithSnapshot();
    revealFrames();
  }
  watchDeskChrome(() => iframes.main);

  const timeout = launched
    ? undefined
    : setTimeout(() => splash('连接桌面超时：桌面可能不在线，或版本过旧。'), META_TIMEOUT_MS);
  const meta = await tunnel.fetchAsset('meta');
  clearTimeout(timeout);
  let info: Partial<DeskMeta> & { download?: unknown; bundle?: unknown } = {};
  try {
    info = JSON.parse(new TextDecoder().decode(meta.body));
  } catch {}
  if (meta.status !== 200 || !info.version) {
    splash('桌面端缺少浏览器版资源，请更新或重新构建桌面版。');
    return;
  }
  clearBootRetry(sessionStorage);
  const current: DeskMeta = { version: info.version, platform: info.platform ?? 'linux' };
  const download =
    typeof info.download === 'number' && info.download > 0 ? info.download : undefined;
  if (typeof info.bundle === 'string' && /^[0-9a-f]{64}$/.test(info.bundle))
    relay = new RelayBundle(normalizeRelayUrl(device.relayUrl), info.bundle);
  saveDeskMeta(localStorage, device.pairId, current);
  void pruneSnapshots(
    `${DESK_CACHE_PREFIX}${current.version}`,
    devices.map((d) => d.pairId)
  );
  void pruneSharedReads(devices.map((d) => d.pairId));
  if (cacheStorage) {
    void pruneRemoteImages(
      cacheStorage,
      devices.map((d) => d.pairId)
    ).catch(() => {});
  }

  const keep = new Set([
    DESK_READS_CACHE,
    ...[current.version, cached?.version]
      .filter((v): v is string => Boolean(v))
      .map((v) => `${DESK_CACHE_PREFIX}${v}`),
  ]);
  if (cacheStorage) {
    void cacheStorage
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(DESK_CACHE_PREFIX) && !keep.has(k))
            .map((k) => cacheStorage.delete(k))
        )
      )
      .catch(() => {});
  }

  if (launched && cached.version === current.version) return;
  use(current);
  dropSnapshot();
  settingsLoaded = false;
  optimisticHydrated = false;
  attached.main?.close();
  delete attached.main;
  iframes.main?.remove();
  delete iframes.main;
  if (await cachedBuild(current)) {
    mount('main');
    revealFrames();
    return;
  }
  loading = true;
  $('splash').style.display = 'flex';
  $('frames').style.visibility = 'hidden';
  renderEntry();
  mountFresh(download, cached?.version === current.version);
}

void main().catch((error) => splash(`启动失败：${error instanceof Error ? error.message : error}`));
