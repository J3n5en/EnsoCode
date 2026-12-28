import { linkTone } from '@shared/pair/linkLabel';
import type { RemoteLinkStatus } from '@shared/remoteBridge';
import { CONN_STATE_LABEL, formatOnlineConnectionLabel } from '../connectionLabel';
import type { StoredDevice } from '../deviceList';
import type {
  NativeAppUpdateInfo,
  NativeAppUpdateProgress,
  NativeKeepAliveStatus,
  NativeUpdateChannel,
} from '../nativeBridge';
import { pushHints } from '../pushToggle';
import type { OutboxEntry } from '../sendOutbox';
import type { DeskDevices } from './devices';
import type { DeskTheme } from './drawerTheme';

/**
 * 完整版「电脑与通知」面板：画在壳页面里（纯 DOM，不进 React），
 * 推送订阅与配对凭据都只在手机本地，renderer 只能打开它。
 * 窄屏/触屏是底部抽屉，宽屏桌面浏览器是居中对话框（同视口宽度会跟随 resize 切换）。
 */

/** 与 renderer useViewport 同口径：窄屏、或触屏横屏（≤1024）走手机抽屉 */
export function resolveDrawerLayout(width: number, coarsePointer: boolean): 'phone' | 'desktop' {
  return width <= (coarsePointer ? 1024 : 767) ? 'phone' : 'desktop';
}

/** 触屏 ≤1024、鼠标 ≤767 走抽屉，其余居中对话框 */
export const DESKTOP_DRAWER_QUERY = '(min-width: 1025px), (min-width: 768px) and (pointer: fine)';

const DRAWER_ZH: Readonly<Record<string, string>> = {
  'Things that need your attention are pushed to this device.':
    '需要你处理的事情会推送到这台设备。',
  'Things that need your attention are pushed to this phone.': '需要你处理的事情会推送到这台手机。',
};

/** 壳不引入桌面端整份 i18n 字典，仅按系统语言翻译抽屉自身文案 */
export function drawerText(key: string): string {
  const zh = typeof navigator !== 'undefined' && navigator.language?.startsWith('zh');
  return zh ? (DRAWER_ZH[key] ?? key) : key;
}

export interface DeviceDrawerHost {
  doc: Document;
  currentId: string;
  devices: DeskDevices;
  link(): RemoteLinkStatus;
  onLink(listener: () => void): () => void;
  togglePush(): void;
  theme(): DeskTheme | null;
  watchTheme(listener: () => void): () => void;
  /** 复制给开发者排查卡顿的诊断文本 */
  diagnostics(): string;
  /** 宽屏桌面浏览器：面板排成居中对话框而不是底部抽屉 */
  wide(): boolean;
  /** 手机壳构建版本（git 短哈希），显示在抽屉底部 */
  shellVersion?: string;
  /** iOS 原生壳的画中画实时对话浮窗；浏览器 / PWA 不传 */
  pip?: {
    state(): {
      active: boolean;
      auto: boolean;
      aspect?: 'portrait' | 'square' | 'landscape';
      follow?: 'opened' | 'latest';
      supported: boolean;
      error?: string | null;
    };
    onChange(listener: () => void): () => void;
    toggle(): void;
    setAuto(enabled: boolean): void;
    setAspect?(aspect: 'portrait' | 'square' | 'landscape'): void;
    setFollow?(mode: 'opened' | 'latest'): void;
  };
  /** 离线持久化发件箱：仅在有待发送/失败条目时展示手动重试与丢弃 */
  outbox?: {
    list(): readonly OutboxEntry[];
    onChange(listener: () => void): () => void;
    retry(clientMsgId: string): void;
    discard(clientMsgId: string): void;
  };
  /** Android 原生壳的本地系统通知（替代 Web Push / FCM）；非支持环境不传 */
  localNotify?: {
    state(): { enabled: boolean; permitted: boolean; busy: boolean };
    onChange(listener: () => void): () => void;
    toggle(): void;
    requestPermission?(): void;
  };
  /** Android 原生壳的后台保活服务与电池优化白名单；非支持环境不传 */
  keepAlive?: {
    state(): NativeKeepAliveStatus;
    onChange(listener: () => void): () => void;
    setEnabled(enabled: boolean): void;
    requestIgnoreBatteryOptimizations?(): void;
  };
  /** Android 原生壳的应用内 APK 更新；非支持环境不传 */
  appUpdate?: {
    state(): {
      versionName: string | null;
      versionCode: number | null;
      channel: NativeUpdateChannel;
      checking: boolean;
      info: NativeAppUpdateInfo | null;
      progress: NativeAppUpdateProgress;
      error: string | null;
    };
    onChange(listener: () => void): () => void;
    setChannel(channel: NativeUpdateChannel): void;
    check(): void;
    install(): void;
  };
}

const ICONS = {
  laptop:
    '<path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z"/><path d="M20.054 15.987H3.946"/>',
  pencil:
    '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  unplug:
    '<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  bell: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
  pip: '<path d="M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h4"/><rect width="10" height="7" x="12" y="13" rx="2"/>',
  shield:
    '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  clipboard:
    '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
} as const;

const STYLE = `
.dd-root{--dd-bg:#fff;--dd-fg:#18181b;--dd-muted:#f4f4f5;--dd-muted-fg:#71717a;--dd-border:#e4e4e7;--dd-primary:#18181b;--dd-primary-fg:#fafafa;--dd-destructive:#dc2626;--dd-success:#16a34a;--dd-warning:#d97706;--dd-ring:#a1a1aa;--dd-radius:.5rem;
position:fixed;inset:0;bottom:var(--enso-ime-bottom,0px);z-index:30;display:flex;flex-direction:column;justify-content:flex-end;
padding:0 var(--enso-inset-right, env(safe-area-inset-right, 0px)) 0 var(--enso-inset-left, env(safe-area-inset-left, 0px));color:var(--dd-fg);color-scheme:light;
font:14px/1.5 var(--dd-font,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif);-webkit-text-size-adjust:100%}
.dd-root.dd-dark{--dd-bg:#27272a;--dd-fg:#fafafa;--dd-muted:#3f3f46;--dd-muted-fg:#a1a1aa;--dd-border:#3f3f46;--dd-primary:#fafafa;--dd-primary-fg:#18181b;--dd-destructive:#f87171;--dd-success:#4ade80;--dd-warning:#fbbf24;color-scheme:dark}
html.kb-open .dd-root{bottom:auto;top:var(--kb-top,0px);height:var(--kb-height,100%)}
.dd-scrim{position:absolute;inset:0;background:rgba(0,0,0,.4);opacity:0;transition:opacity .2s ease-out}
.dd-sheet{position:relative;box-sizing:border-box;width:min(100%,480px);margin:0 auto;
max-height:calc(100% - var(--enso-inset-top, env(safe-area-inset-top, 0px)) - 12px);overflow-y:auto;overscroll-behavior:contain;
background:var(--dd-bg);border:1px solid var(--dd-border);border-bottom:0;border-radius:16px 16px 0 0;
padding:6px 12px calc(12px + var(--enso-inset-bottom, env(safe-area-inset-bottom, 0px)));box-shadow:0 -8px 32px rgba(0,0,0,.18);
transform:translateY(100%);transition:transform .26s cubic-bezier(.32,.72,0,1)}
html.kb-open .dd-sheet{padding-bottom:12px}
.dd-open .dd-scrim{opacity:1}.dd-open .dd-sheet{transform:none}
@media (prefers-reduced-motion:reduce){.dd-scrim,.dd-sheet{transition:none}}
.dd-grab{width:36px;height:4px;border-radius:2px;background:var(--dd-border);margin:0 auto 6px}
.dd-head{display:flex;align-items:center;padding:2px 4px 6px 8px}
.dd-title{flex:1;font-weight:600;font-size:16px}
:where(.dd-root) button{font:inherit;color:inherit;background:none;border:0;margin:0;padding:0;cursor:pointer;-webkit-tap-highlight-color:transparent}
.dd-root button:disabled{cursor:default;opacity:.5}
.dd-root button:focus-visible,.dd-root input:focus-visible{outline:2px solid var(--dd-ring);outline-offset:1px}
.dd-icon{width:36px;height:36px;display:flex;align-items:center;justify-content:center;flex-shrink:0;border-radius:var(--dd-radius);color:var(--dd-muted-fg)}
.dd-icon:active{background:var(--dd-muted)}
.dd-line{display:flex;align-items:center;gap:8px;padding:9px 8px;border-radius:var(--dd-radius);width:100%;box-sizing:border-box;text-align:left}
.dd-line svg,.dd-icon svg{flex-shrink:0}
.dd-grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-dim{color:var(--dd-muted-fg)}
.dd-hint{margin:0;padding:0 8px 2px 32px;font-size:11px;color:var(--dd-muted-fg)}
.dd-hint.dd-err{color:var(--dd-destructive)}
.dd-label{padding:12px 8px 4px;font-size:12px;font-weight:600;color:var(--dd-muted-fg)}
.dd-row{display:flex;align-items:center;gap:2px}
.dd-row>.dd-line{flex:1;min-width:0}
.dd-current{background:var(--dd-muted)}
.dd-status{flex-shrink:0;font-size:11px;color:var(--dd-muted-fg);white-space:nowrap}
.dd-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0;background:var(--dd-success)}
.dd-dot.dd-pending{background:var(--dd-warning)}.dd-dot.dd-error{background:var(--dd-destructive)}
.dd-switch{position:relative;width:36px;height:20px;flex-shrink:0;border-radius:999px;background:color-mix(in oklab,var(--dd-fg) 22%,transparent);transition:background .15s}
.dd-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
.dd-switch[aria-checked=true]{background:var(--dd-primary)}
.dd-switch[aria-checked=true]::after{transform:translateX(16px);background:var(--dd-primary-fg)}
.dd-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:var(--dd-radius);background:var(--dd-muted);flex-shrink:0}
.dd-seg button{font-size:11px;padding:3px 7px;border-radius:calc(var(--dd-radius) - 2px);color:var(--dd-muted-fg);transition:background .12s,color .12s}
.dd-seg button[aria-pressed=true]{background:var(--dd-bg);color:var(--dd-fg);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.14)}
.dd-box{margin:2px 0;padding:10px;border:1px dashed var(--dd-border);border-radius:var(--dd-radius)}
.dd-box p{margin:0 0 8px;font-size:12px}
.dd-input{flex:1;min-width:0;height:36px;box-sizing:border-box;padding:0 10px;font:inherit;font-size:16px;color:inherit;background:var(--dd-bg);border:1px solid var(--dd-border);border-radius:var(--dd-radius);outline:none}
.dd-input:focus{border-color:var(--dd-ring)}
.dd-actions{display:flex;justify-content:flex-end;gap:8px}
.dd-btn{height:32px;padding:0 12px;border-radius:var(--dd-radius);font-size:13px;border:1px solid var(--dd-border)}
.dd-btn.dd-primary{background:var(--dd-primary);color:var(--dd-primary-fg);border-color:transparent}
.dd-btn.dd-danger{background:var(--dd-destructive);color:#fff;border-color:transparent}
.dd-progress{height:4px;border-radius:999px;background:var(--dd-muted);overflow:hidden;margin:6px 0 2px}
.dd-progress>div{height:100%;background:var(--dd-primary);transition:width .18s ease-out}
.dd-sep{border-top:1px solid var(--dd-border);margin:8px 0 4px}
.dd-ver{padding:4px 8px 0;font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dd-muted-fg);text-align:center}
/* 宽屏桌面浏览器：居中对话框，密度对齐桌面端设置（行 13px、控件 sm），不要抽屉的把手与贴底大圆角 */
.dd-desktop{justify-content:center;align-items:center;padding:16px}
.dd-desktop .dd-sheet{margin:0;width:min(400px,100%);max-height:calc(100% - 32px);
border-bottom:1px solid var(--dd-border);border-radius:12px;padding:4px 10px 10px;
box-shadow:0 16px 48px rgba(0,0,0,.22);transform:scale(.97);opacity:0;
transition:transform .18s ease-out,opacity .18s ease-out}
.dd-desktop.dd-open .dd-sheet{transform:none;opacity:1}
.dd-desktop .dd-sheet{font-size:13px}
.dd-desktop .dd-head{padding:4px 2px 4px 6px}
.dd-desktop .dd-title{font-size:14px}
.dd-desktop .dd-icon{width:28px;height:28px}
.dd-desktop .dd-line{padding:6px 6px;gap:6px}
.dd-desktop .dd-hint{padding:0 6px 2px 28px;font-size:11px}
.dd-desktop .dd-label{padding:8px 6px 3px}
.dd-desktop .dd-input{height:28px;font-size:13px;padding:0 8px}
.dd-desktop .dd-btn{height:26px;padding:0 10px;font-size:12px}
.dd-desktop .dd-box{padding:8px}
.dd-desktop .dd-sep{margin:6px 0 2px}
`;

type Child = Node | string | null | false | undefined;

export function createDeviceDrawer(host: DeviceDrawerHost) {
  const { doc } = host;
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, string> = {},
    ...children: Child[]
  ): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    for (const child of children) if (child) node.append(child);
    return node;
  };
  const icon = (name: keyof typeof ICONS, size = 16) => {
    const span = el('span', { 'aria-hidden': 'true', style: 'display:flex' });
    span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
    return span;
  };
  const button = (
    attrs: Record<string, string>,
    onClick: () => void,
    ...children: Child[]
  ): HTMLButtonElement => {
    const node = el('button', { type: 'button', ...attrs }, ...children);
    node.addEventListener('click', onClick);
    return node;
  };

  let root: HTMLDivElement | null = null;
  let pushBox: HTMLDivElement | null = null;
  let keepAliveBox: HTMLDivElement | null = null;
  let pipBox: HTMLDivElement | null = null;
  let outboxBox: HTMLDivElement | null = null;
  let appUpdateBox: HTMLDivElement | null = null;
  let list: HTMLDivElement | null = null;
  let currentStatus: HTMLSpanElement | null = null;
  let currentDot: HTMLSpanElement | null = null;
  let editing: string | null = null;
  let confirming: string | null = null;
  let unpairing: string | null = null;
  let cleanups: (() => void)[] = [];

  const statusText = (link: RemoteLinkStatus) =>
    link.state === 'online'
      ? formatOnlineConnectionLabel(link.transport, link.rttMs, link.relayKind)
      : CONN_STATE_LABEL[link.state];

  const applyTheme = () => {
    if (!root) return;
    const theme = host.theme();
    root.classList.toggle(
      'dd-dark',
      theme ? theme.dark : matchMedia('(prefers-color-scheme: dark)').matches
    );
    for (const name of [...root.style])
      if (name.startsWith('--dd-')) root.style.removeProperty(name);
    for (const [name, value] of Object.entries(theme?.vars ?? {}))
      root.style.setProperty(name, value);
  };

  const renderPush = () => {
    if (!pushBox) return;
    if (host.localNotify) {
      const s = host.localNotify.state();
      const active = s.enabled && s.permitted;
      const toggle = button(
        {
          class: 'dd-switch',
          role: 'switch',
          'aria-checked': String(active),
          'aria-label': '消息通知',
        },
        () => host.localNotify?.toggle()
      );
      toggle.disabled = s.busy;
      const hint = !s.enabled
        ? { text: '已关闭，需要你处理时不再弹出本机通知。', error: false }
        : !s.permitted
          ? { text: '系统通知权限未开启，开启后才能收到审批与完成提醒。', error: true }
          : {
              text: '由原生保活连接直推系统通知（支持快捷审批与回复，无需 Google 服务）。',
              error: false,
            };
      const nodes: Child[] = [
        el(
          'div',
          { class: 'dd-line' },
          el('span', { class: 'dd-dim', style: 'display:flex' }, icon('bell')),
          el('span', { class: 'dd-grow' }, '消息通知'),
          toggle
        ),
        el('p', { class: hint.error ? 'dd-hint dd-err' : 'dd-hint' }, hint.text),
      ];
      if (s.enabled && !s.permitted && host.localNotify.requestPermission) {
        nodes.push(
          el(
            'div',
            { class: 'dd-line', style: 'padding-top:2px;padding-left:28px' },
            button(
              { class: 'dd-btn dd-primary' },
              () => host.localNotify?.requestPermission?.(),
              '开启通知权限'
            )
          )
        );
      }
      pushBox.replaceChildren(...nodes);
      return;
    }
    const link = host.link();
    const online = link.state === 'online';
    const disabled =
      link.pushBusy ||
      link.pushAvailability !== 'ok' ||
      !link.pushReady ||
      (!online && !link.pushEnabled);
    const toggle = button(
      {
        class: 'dd-switch',
        role: 'switch',
        'aria-checked': String(link.pushEnabled),
        'aria-label': '推送通知',
      },
      () => host.togglePush()
    );
    toggle.disabled = disabled;
    const hints = pushHints({
      busy: link.pushBusy,
      error: link.pushError,
      availability: link.pushAvailability,
      connected: online,
      configReady: link.pushReady,
    });
    if (hints.length === 0)
      hints.push({
        text: drawerText(
          host.wide()
            ? 'Things that need your attention are pushed to this device.'
            : 'Things that need your attention are pushed to this phone.'
        ),
        error: false,
      });
    pushBox.replaceChildren(
      el(
        'div',
        { class: 'dd-line' },
        el('span', { class: 'dd-dim', style: 'display:flex' }, icon('bell')),
        el('span', { class: 'dd-grow' }, '推送通知'),
        toggle
      ),
      ...hints.map((hint) =>
        el('p', { class: hint.error ? 'dd-hint dd-err' : 'dd-hint' }, hint.text)
      )
    );
  };

  const renderOutbox = () => {
    const outbox = host.outbox;
    if (!outboxBox || !outbox) return;
    const items = outbox.list();
    if (items.length === 0) {
      outboxBox.replaceChildren();
      return;
    }
    const statusLabel = (entry: OutboxEntry) =>
      entry.status === 'failed'
        ? `发送失败${entry.lastError ? ` (${entry.lastError.slice(0, 24)})` : ''}`
        : entry.status === 'sending'
          ? '发送中…'
          : '等待重连发送';
    outboxBox.replaceChildren(
      el('div', { class: 'dd-label' }, `待发送消息（${items.length}）`),
      ...items.map((entry) =>
        el(
          'div',
          { class: 'dd-box' },
          el('p', {}, `${entry.text.slice(0, 80)}${entry.text.length > 80 ? '…' : ''}`),
          el(
            'div',
            { class: 'dd-actions' },
            el('span', { class: 'dd-status dd-grow' }, statusLabel(entry)),
            entry.status !== 'sending'
              ? button({ class: 'dd-btn' }, () => outbox.retry(entry.clientMsgId), '重试')
              : null,
            button({ class: 'dd-btn dd-danger' }, () => outbox.discard(entry.clientMsgId), '丢弃')
          )
        )
      )
    );
  };

  const renderKeepAlive = () => {
    const ka = host.keepAlive;
    if (!keepAliveBox || !ka) return;
    const { enabled, running, ignoringBatteryOptimizations } = ka.state();
    const toggle = button(
      {
        class: 'dd-switch',
        role: 'switch',
        'aria-checked': String(enabled),
        'aria-label': '后台保活',
      },
      () => ka.setEnabled(!enabled)
    );
    const hintText = enabled
      ? running
        ? '保活服务运行中，切后台或锁屏也能实时收消息与本地提醒'
        : '已开启后台保活，连接后常驻通知栏并支持本地提醒'
      : '开启后通过常驻通知保持后台连接，无需 Google 服务即可本地提醒';
    const batteryPrompt =
      enabled && !ignoringBatteryOptimizations && ka.requestIgnoreBatteryOptimizations
        ? el(
            'div',
            { class: 'dd-box', style: 'margin:4px 8px 2px 32px' },
            el('p', {}, '尚未加入电池优化白名单，系统可能在锁屏后断开后台连接。'),
            el(
              'div',
              { class: 'dd-actions' },
              button(
                { class: 'dd-btn' },
                () => ka.requestIgnoreBatteryOptimizations?.(),
                '允许后台无限制运行'
              )
            )
          )
        : null;
    keepAliveBox.replaceChildren(
      el(
        'div',
        { class: 'dd-line' },
        el('span', { class: 'dd-dim', style: 'display:flex' }, icon('shield')),
        el('span', { class: 'dd-grow' }, '后台保活'),
        toggle
      ),
      el('p', { class: 'dd-hint' }, hintText),
      ...(batteryPrompt ? [batteryPrompt] : [])
    );
  };

  const formatSizeMb = (bytes: number | undefined): string => {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatAppUpdateError = (code: string, channel: 'stable' | 'beta'): string => {
    switch (code) {
      case 'rate-limited':
        return 'GitHub 请求受限，请稍后重试';
      case 'network-error':
        return '网络连接失败，无法检查更新';
      case 'no-release-for-channel':
        return channel === 'stable' ? '当前正式版暂无安卓安装包' : '当前通道暂无可用安装包';
      case 'feed-unavailable':
        return '无法获取更新清单，请稍后重试';
      case 'no-update-feed':
        return '未获取到更新包信息，请先检查更新';
      case 'install-permission-required':
        return '请先允许安装未知来源应用';
      case 'sha256-mismatch':
        return '安装包校验失败，请重新下载';
      default:
        return code;
    }
  };

  const renderAppUpdate = () => {
    const updater = host.appUpdate;
    if (!appUpdateBox || !updater) return;
    const { versionName, versionCode, channel, checking, info, progress, error } = updater.state();
    const busy =
      checking ||
      progress.phase === 'checking' ||
      progress.phase === 'downloading' ||
      progress.phase === 'verifying' ||
      progress.phase === 'installing';
    const versionText = versionName
      ? `v${versionName}${versionCode ? ` (${versionCode})` : ''}`
      : '读取版本中…';
    const channels = [
      { id: 'stable' as const, label: '正式版' },
      { id: 'beta' as const, label: '测试版' },
    ];
    const channelGroup = el(
      'div',
      { class: 'dd-seg', role: 'group', 'aria-label': '更新通道' },
      ...channels.map((opt) => {
        const btn = button(
          { 'aria-pressed': String(channel === opt.id) },
          () => updater.setChannel(opt.id),
          opt.label
        );
        btn.disabled = busy;
        return btn;
      })
    );
    const checkBtn = button(
      { class: 'dd-btn' },
      () => updater.check(),
      checking || progress.phase === 'checking' ? '检查中…' : '检查更新'
    );
    checkBtn.disabled = busy;

    const pct =
      typeof progress.progress === 'number' && Number.isFinite(progress.progress)
        ? Math.round(Math.max(0, Math.min(1, progress.progress)) * 100)
        : null;
    const phaseText =
      progress.phase === 'downloading'
        ? `正在下载更新…${pct !== null ? ` ${pct}%` : ''}`
        : progress.phase === 'verifying'
          ? '正在校验安装包…'
          : progress.phase === 'installing'
            ? '正在拉起安装…'
            : progress.phase === 'checking'
              ? '正在检查更新…'
              : null;

    const progressEl =
      phaseText !== null
        ? el(
            'div',
            { style: 'padding:0 8px 4px 32px' },
            el('div', { class: 'dd-hint', style: 'padding:0' }, progress.message || phaseText),
            pct !== null
              ? el(
                  'div',
                  { class: 'dd-progress', role: 'progressbar', 'aria-valuenow': String(pct) },
                  el('div', { style: `width:${pct}%` })
                )
              : null
          )
        : null;

    const updateCard = info?.available
      ? (() => {
          const installBtn = button(
            { class: 'dd-btn dd-primary' },
            () => updater.install(),
            busy ? '处理中…' : '下载并安装'
          );
          installBtn.disabled = busy;
          const sizeLabel = formatSizeMb(info.sizeBytes);
          const headline = `发现新版本 v${info.versionName ?? ''}${sizeLabel ? ` · ${sizeLabel}` : ''}`;
          return el(
            'div',
            { class: 'dd-box', style: 'margin:4px 8px 2px 32px' },
            el('p', { style: 'font-weight:600' }, headline),
            info.releaseNotes
              ? el('p', { class: 'dd-dim' }, info.releaseNotes.slice(0, 160))
              : null,
            el('div', { class: 'dd-actions' }, installBtn)
          );
        })()
      : null;

    const rawErr = error || info?.error || (progress.phase === 'error' ? progress.message : null);
    const errText = rawErr ? formatAppUpdateError(rawErr, channel) : null;
    const statusHint = errText
      ? el('p', { class: 'dd-hint dd-err' }, errText)
      : info && !info.available && !busy
        ? el('p', { class: 'dd-hint' }, '当前已是最新版本')
        : null;

    appUpdateBox.replaceChildren(
      el('div', { class: 'dd-label' }, '应用更新'),
      el(
        'div',
        { class: 'dd-line' },
        el('span', { class: 'dd-dim', style: 'display:flex' }, icon('download')),
        el('span', { class: 'dd-grow' }, versionText),
        channelGroup
      ),
      el(
        'div',
        { class: 'dd-line', style: 'padding-top:2px' },
        el('span', { style: 'width:16px;flex-shrink:0' }),
        el('span', { class: 'dd-grow dd-dim', style: 'font-size:12px' }, 'APK 应用内更新'),
        checkBtn
      ),
      ...(progressEl ? [progressEl] : []),
      ...(updateCard ? [updateCard] : []),
      ...(statusHint ? [statusHint] : [])
    );
  };

  const renderStatus = () => {
    const link = host.link();
    if (currentStatus) currentStatus.textContent = statusText(link);
    if (currentDot) currentDot.className = `dd-dot dd-${linkTone(link.state)}`;
  };

  const renderPip = () => {
    const pip = host.pip;
    if (!pipBox || !pip) return;
    const { active, auto, aspect = 'portrait', follow = 'opened', supported, error } = pip.state();
    const action = button(
      { class: 'dd-line' },
      () => {
        pip.toggle();
        // 开启后收起面板，浮窗立刻露出来
        if (!active) close();
      },
      el('span', { class: 'dd-dim', style: 'display:flex' }, icon('pip')),
      el('span', { class: 'dd-grow' }, active ? '关闭画中画浮窗' : '开启画中画浮窗')
    );
    action.disabled = !supported;
    const autoSwitch = button(
      {
        class: 'dd-switch',
        role: 'switch',
        'aria-checked': String(auto),
        'aria-label': '切后台自动画中画',
      },
      () => pip.setAuto(!auto)
    );
    autoSwitch.disabled = !supported;
    const aspectOptions = [
      { id: 'portrait' as const, label: '竖屏大窗' },
      { id: 'square' as const, label: '方形' },
      { id: 'landscape' as const, label: '横屏' },
    ];
    const aspectRow = pip.setAspect
      ? el(
          'div',
          { class: 'dd-line' },
          el('span', { style: 'width:16px;flex-shrink:0' }),
          el('span', { class: 'dd-grow' }, '浮窗比例'),
          el(
            'div',
            { class: 'dd-seg', role: 'group', 'aria-label': '浮窗比例' },
            ...aspectOptions.map((opt) => {
              const btn = button(
                { 'aria-pressed': String(aspect === opt.id) },
                () => pip.setAspect?.(opt.id),
                opt.label
              );
              btn.disabled = !supported;
              return btn;
            })
          )
        )
      : null;
    const followOptions = [
      { id: 'opened' as const, label: '当前打开' },
      { id: 'latest' as const, label: '最新活跃' },
    ];
    const followRow = pip.setFollow
      ? el(
          'div',
          { class: 'dd-line' },
          el('span', { style: 'width:16px;flex-shrink:0' }),
          el('span', { class: 'dd-grow' }, '跟随会话'),
          el(
            'div',
            { class: 'dd-seg', role: 'group', 'aria-label': '跟随会话' },
            ...followOptions.map((opt) => {
              const btn = button(
                { 'aria-pressed': String(follow === opt.id) },
                () => pip.setFollow?.(opt.id),
                opt.label
              );
              btn.disabled = !supported;
              return btn;
            })
          )
        )
      : null;
    pipBox.replaceChildren(
      action,
      el(
        'div',
        { class: 'dd-line' },
        el('span', { style: 'width:16px;flex-shrink:0' }),
        el('span', { class: 'dd-grow' }, '切后台自动画中画'),
        autoSwitch
      ),
      ...(aspectRow ? [aspectRow] : []),
      ...(followRow ? [followRow] : []),
      el('p', { class: 'dd-hint' }, error || '浮窗支持双指放大，切到其他 App 时实时同步对话')
    );
  };

  const renameRow = (d: StoredDevice) => {
    const input = el('input', {
      class: 'dd-input',
      value: d.label,
      maxlength: '40',
      enterkeyhint: 'done',
      'aria-label': `给「${d.label}」改名`,
    });
    const save = () => {
      host.devices.rename(d.pairId, input.value);
      editing = null;
      renderList();
    };
    const cancel = () => {
      editing = null;
      renderList();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        save();
      } else if (event.key === 'Escape') {
        event.stopPropagation();
        cancel();
      }
    });
    const row = el(
      'div',
      { class: 'dd-row', style: 'padding:4px 0 4px 8px;gap:4px' },
      input,
      button({ class: 'dd-icon', 'aria-label': '取消' }, cancel, icon('x')),
      button(
        { class: 'dd-icon', 'aria-label': '保存', style: 'color:var(--dd-fg)' },
        save,
        icon('check')
      )
    );
    queueMicrotask(() => {
      input.focus();
      input.select();
    });
    return row;
  };

  const confirmRow = (d: StoredDevice) => {
    const busy = unpairing === d.pairId;
    const cancel = button(
      { class: 'dd-btn' },
      () => {
        confirming = null;
        renderList();
      },
      '取消'
    );
    const ok = button(
      { class: 'dd-btn dd-danger' },
      () => {
        unpairing = d.pairId;
        renderList();
        void host.devices.unpair(d.pairId).then(() => {
          if (d.pairId !== host.currentId) {
            unpairing = null;
            confirming = null;
            renderList();
          }
        });
      },
      busy ? '正在解绑…' : '确定解绑'
    );
    cancel.disabled = busy;
    ok.disabled = busy;
    return el(
      'div',
      { class: 'dd-box' },
      el('p', {}, `解绑「${d.label}」后需重新扫码才能连接，确定吗？`),
      el('div', { class: 'dd-actions' }, cancel, ok)
    );
  };

  const deviceRow = (d: StoredDevice) => {
    if (editing === d.pairId) return renameRow(d);
    if (confirming === d.pairId) return confirmRow(d);
    const current = d.pairId === host.currentId;
    const status = el('span', { class: 'dd-status' });
    if (current) {
      currentStatus = status;
      currentDot = el('span', { class: 'dd-dot' });
    }
    const main = button(
      {
        class: current ? 'dd-line dd-current' : 'dd-line dd-dim',
        ...(current ? { 'aria-current': 'true' } : {}),
      },
      () => {
        if (current) return;
        host.devices.switchTo(d.pairId);
      },
      icon('laptop'),
      el('span', { class: 'dd-grow', style: current ? 'color:var(--dd-fg)' : '' }, d.label),
      current && currentDot,
      status
    );
    return el(
      'div',
      { class: 'dd-row' },
      main,
      button(
        { class: 'dd-icon', 'aria-label': `重命名 ${d.label}` },
        () => {
          editing = d.pairId;
          confirming = null;
          renderList();
        },
        icon('pencil', 15)
      ),
      button(
        { class: 'dd-icon', 'aria-label': `解绑 ${d.label}` },
        () => {
          confirming = d.pairId;
          editing = null;
          renderList();
        },
        icon('unplug', 15)
      )
    );
  };

  function renderList(): void {
    if (!list) return;
    currentStatus = null;
    currentDot = null;
    list.replaceChildren(...host.devices.list().map(deviceRow));
    renderStatus();
  }

  const close = () => {
    const node = root;
    if (!node) return;
    root = pushBox = keepAliveBox = pipBox = outboxBox = appUpdateBox = list = null;
    editing = confirming = null;
    for (const cleanup of cleanups) cleanup();
    cleanups = [];
    // 输入框随抽屉移除时不一定有 focusout：先失焦，让键盘避让复原
    (doc.activeElement as HTMLElement | null)?.blur?.();
    node.classList.remove('dd-open');
    setTimeout(() => node.remove(), 260);
  };

  /** clipboard API 不可用（非安全上下文、权限）时退回选中文本框复制 */
  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = el('textarea', { readonly: '', style: 'position:fixed;opacity:0' });
      area.value = text;
      doc.body.append(area);
      area.select();
      const ok = doc.execCommand('copy');
      area.remove();
      return ok;
    }
  };

  const diagnosticsButton = () => {
    const label = el('span', { class: 'dd-grow' }, '复制诊断信息');
    return button(
      { class: 'dd-line dd-dim' },
      () =>
        void copyText(host.diagnostics()).then((ok) => {
          label.textContent = ok ? '已复制，发给开发者即可' : '复制失败';
          setTimeout(() => {
            label.textContent = '复制诊断信息';
          }, 2000);
        }),
      icon('clipboard'),
      label
    );
  };

  const open = () => {
    if (root) return;
    if (!doc.getElementById('dd-style')) doc.head.append(el('style', { id: 'dd-style' }, STYLE));
    pushBox = el('div');
    keepAliveBox = host.keepAlive ? el('div') : null;
    pipBox = host.pip ? el('div') : null;
    outboxBox = host.outbox ? el('div') : null;
    appUpdateBox = host.appUpdate ? el('div') : null;
    list = el('div');
    const head = el(
      'div',
      { class: 'dd-head' },
      el('span', { class: 'dd-title' }, '电脑与通知'),
      button({ class: 'dd-icon', 'aria-label': '关闭' }, close, icon('x', 20))
    );
    const sheet = el(
      'div',
      { class: 'dd-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': '电脑与通知' },
      head,
      pushBox,
      keepAliveBox,
      pipBox,
      outboxBox,
      el('div', { class: 'dd-label' }, '已配对的电脑'),
      list,
      button(
        { class: 'dd-line dd-dim' },
        () => {
          close();
          host.devices.pairNew();
        },
        icon('plus'),
        el('span', { class: 'dd-grow' }, '配对新电脑')
      ),
      appUpdateBox ? el('div', { class: 'dd-sep' }) : null,
      appUpdateBox,
      el('div', { class: 'dd-sep' }),
      diagnosticsButton(),
      host.shellVersion ? el('div', { class: 'dd-ver' }, `壳版本 ${host.shellVersion}`) : null
    );
    const scrim = el('div', { class: 'dd-scrim' });
    scrim.addEventListener('click', close);
    root = el('div', { class: 'dd-root' }, scrim, sheet);
    const applyLayout = () => {
      if (!root) return;
      const wide = host.wide();
      root.classList.toggle('dd-desktop', wide);
      const grab = sheet.querySelector('.dd-grab');
      if (wide) grab?.remove();
      else if (!grab) sheet.prepend(el('div', { class: 'dd-grab' }));
    };
    applyLayout();
    applyTheme();
    renderPush();
    renderKeepAlive();
    renderPip();
    renderOutbox();
    renderAppUpdate();
    renderList();
    doc.body.append(root);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    const onResize = () => {
      applyLayout();
      renderPush();
    };
    host.doc.defaultView?.addEventListener('resize', onResize);
    doc.addEventListener('keydown', onKey);
    cleanups = [
      () => doc.removeEventListener('keydown', onKey),
      () => host.doc.defaultView?.removeEventListener('resize', onResize),
      host.onLink(() => {
        renderPush();
        renderStatus();
      }),
      host.watchTheme(applyTheme),
    ];
    if (host.localNotify) cleanups.push(host.localNotify.onChange(renderPush));
    if (host.keepAlive) cleanups.push(host.keepAlive.onChange(renderKeepAlive));
    if (host.pip) cleanups.push(host.pip.onChange(renderPip));
    if (host.outbox) cleanups.push(host.outbox.onChange(renderOutbox));
    if (host.appUpdate) cleanups.push(host.appUpdate.onChange(renderAppUpdate));
    // 先以收起态排版一帧，再加 dd-open 才有滑入
    void root.offsetHeight;
    root.classList.add('dd-open');
  };

  return { open, close, isOpen: () => root !== null };
}
