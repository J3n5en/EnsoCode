import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { app } from '@platform';
import { ComputerError } from '@shared/computer/errors';
import { normalizeComputerParams } from '@shared/computer/params';
import type {
  ComputerAllowedApp,
  ComputerCapabilities,
  ComputerRunResult,
  ComputerWindowInfo,
} from '@shared/computer/types';
import type { ComputerOp } from '@shared/types/agent';
import { readSettings } from '../ipc/settings';
import { promptComputerAppAccess } from './computer/appApprovalPrompt';
import {
  AppAuthorizer,
  matchSensitiveTarget,
  SensitiveTargetError,
} from './computer/appAuthorization';
import { createAppPreview } from './computer/appPreview';
import type { DesktopBackend } from './computer/backend';
import {
  type ComputerGuestSession,
  createComputerGuestSession,
  disposeComputerGuestVm,
  runComputerGuest,
} from './computer/guest';
import { LeaseTable } from './computer/leaseTable';
import { openMacPrivacySettings } from './computer/macPrivacySettings';
import { ComputerOccupancy } from './computer/occupancy';
import { createElectronOccupancyDeps } from './computer/occupancyOverlay';
import { createDesktopBackend } from './computer/platform';
import { pointerPlacement } from './computer/pointerPlacement';
import { createVirtualCursor } from './computer/virtualCursor';

const DEFAULT_LEASE_WAIT_MS = 20_000;
/** 真实键鼠只有一套：前台接管独占这把锁 */
const FOREGROUND_LEASE = 'fg';
const AX_WRITE_LEASE = 'ax-write';
/** Windows 系统宿主进程：Credential Manager / Windows Security 可能承载于这些窗口外壳内 */
const WINDOWS_HOST_APPS = new Set([
  'explorer',
  'control',
  'applicationframehost',
  'systemsettings',
]);
const YIELD_MESSAGE =
  'The user took over the desktop (Esc or physical input). Stop and ask the user before using computer again.';

/**
 * 后端给不出 app 身份（Windows）时按窗口判断敏感目标。window.app 是进程文件名，
 * 同时按可执行文件名匹配：CredentialUIBroker 这类没有可读名称的系统进程只在那张表里。
 */
function assertWindowAllowed(window: ComputerWindowInfo): void {
  const blocked =
    matchSensitiveTarget({ bundleId: '', name: window.app, path: window.app }) ??
    (WINDOWS_HOST_APPS.has(window.app.trim().toLowerCase())
      ? matchSensitiveTarget({ bundleId: '', name: window.title, path: '' })
      : null);
  if (blocked) {
    throw new SensitiveTargetError(
      { bundleId: '', name: window.app || window.title, path: '' },
      blocked
    );
  }
}

/** ref 所在窗口；elementAt / focusedElement 得到的 desktop 级 ref 按元素所属进程找 */
async function windowForRef(
  backend: DesktopBackend,
  ref: string
): Promise<ComputerWindowInfo | undefined> {
  const target = backend.targetForRef?.(ref);
  const windows = await backend.windows();
  const owner = windows.find((item) => item.id === target);
  if (owner) return owner;
  const { pid } = await backend.axNode(ref);
  return pid ? windows.find((item) => item.pid === pid) : undefined;
}

/** desktop 级真实键鼠会落到的窗口：指针看落点最上层，键盘看前台 */
async function windowForDesktopInput(
  backend: DesktopBackend,
  point?: { x: number; y: number }
): Promise<ComputerWindowInfo | undefined> {
  const windows = await backend.windows();
  if (!point) return windows.find((item) => item.focused);
  return windows.find(
    (item) =>
      point.x >= item.x &&
      point.y >= item.y &&
      point.x < item.x + item.width &&
      point.y < item.y + item.height
  );
}

interface SessionState {
  guest: ComputerGuestSession;
  /** 该 session 所有未结束的 run（含排队中）；新 run 到来或 close 时全部中止 */
  active: Set<AbortController>;
  /** 最后一个 run 的收尾；新 run 等它结束再开始，保证同 session 串行 */
  tail: Promise<void>;
}

function abortedError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name.startsWith('Computer')
    ? reason
    : new Error('Computer action aborted');
}

export interface ComputerFeedback {
  pointer(input: {
    pid?: number;
    app?: string;
    screenX: number;
    screenY: number;
    action: string;
    /** 被操作的窗口与落点在其中的比例 */
    windowId?: string;
    fx?: number;
    fy?: number;
    /** 屏幕上这一点能否看到目标窗口；被盖住（如用户正在用的 app）时为 false */
    exposed?: boolean;
  }): void;
  /** 后台操作某个窗口：预览（画中画）跟随它 */
  activity?(input: {
    owner: string;
    windowId: string;
    pid: number;
    app: string;
    path: string;
    size: () => Promise<{ width: number; height: number } | undefined>;
  }): void;
  /** run 结束（预览据此延时收起） */
  runEnd?(owner: string): void;
  /** 收起并释放所有反馈窗口 */
  dispose?(): void;
}

/**
 * Main 侧桌面 computer 宿主。run 本身不占桌面；动作开始前按目标 app 申请租约：
 * 同一 app 串行、不同 app 并行，前台接管额外独占真实键鼠。
 * 同 session 新 run 先中止并等旧 run 收尾。
 */
export class ComputerHost {
  private readonly sessions = new Map<string, SessionState>();
  private backend?: DesktopBackend;
  private readonly leases: LeaseTable;

  constructor(
    private backendFactory: () => DesktopBackend,
    private occupancy?: ComputerOccupancy,
    options: {
      leaseWaitMs?: number;
      authorizer?: AppAuthorizer;
      feedback?: ComputerFeedback;
    } = {}
  ) {
    this.leases = new LeaseTable({ waitMs: options.leaseWaitMs ?? DEFAULT_LEASE_WAIT_MS });
    this.authorizer = options.authorizer;
    this.feedback = options.feedback;
  }

  private readonly authorizer?: AppAuthorizer;
  private readonly feedback?: ComputerFeedback;

  setBackendFactory(factory: () => DesktopBackend): void {
    this.backendFactory = factory;
    this.backend = undefined;
  }

  private sharedBackend(): DesktopBackend {
    this.backend ??= this.backendFactory();
    return this.backend;
  }

  async invoke(
    sessionId: string,
    op: ComputerOp,
    params: unknown,
    signal?: AbortSignal
  ): Promise<ComputerRunResult> {
    if (op !== 'run') throw new Error(`unsupported computer op '${op}'`);
    const normalized = normalizeComputerParams(params);
    if (!normalized) throw new Error('computer requires code');
    if (signal?.aborted) throw new Error('Computer action aborted');

    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { guest: createComputerGuestSession(), active: new Set(), tail: Promise.resolve() };
      this.sessions.set(sessionId, state);
    }
    for (const earlier of state.active) earlier.abort();

    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    state.active.add(controller);
    const previous = state.tail;
    const { promise: done, resolve: markDone } = Promise.withResolvers<void>();
    state.tail = done;
    const guest = state.guest;
    try {
      await previous;
      if (controller.signal.aborted) throw abortedError(controller.signal);
      if (this.sessions.get(sessionId) !== state) throw new Error('Computer session closed');
      const owner = `${sessionId}#${randomUUID()}`;
      const backend = this.sharedBackend();
      const occupancy = normalized.readOnly ? undefined : this.occupancy;
      let occupancyGen: number | undefined;
      // 后台投递不碰用户的鼠标键盘；第一次前台接管时才亮横幅、挂 Esc 与用户输入检测
      const lazyOccupancy = occupancy && {
        beginSynthetic: (synthetic?: { keys?: readonly string[] }) => {
          occupancyGen ??= occupancy.start(() => {
            const error = new Error(YIELD_MESSAGE);
            error.name = 'ComputerYieldError';
            controller.abort(error);
          });
          occupancy.beginSynthetic(synthetic);
        },
        endSynthetic: () => occupancy.endSynthetic(),
      };
      const access = async (request: {
        target?: string;
        ref?: string;
        delivery: 'background' | 'foreground';
        point?: { x: number; y: number };
      }) => {
        const desktop = !request.ref && (!request.target || request.target === 'desktop');
        let app = request.ref
          ? await backend.appForRef?.(request.ref)
          : !desktop && request.target
            ? await backend.appForTarget?.(request.target)
            : null;
        // 真实键鼠落在 desktop 上时，授权与加锁对象是实际收到输入的 app，判断不了就拒绝
        if (desktop && request.delivery === 'foreground' && backend.appForDesktopInput) {
          app = await backend.appForDesktopInput({ point: request.point });
          if (!app) {
            throw new ComputerError(
              'app-unknown',
              'Cannot tell which app would receive this desktop input; target a window with desktop.window(...) instead.'
            );
          }
        }
        const keys: string[] = [];
        const labels: Record<string, string> = { [FOREGROUND_LEASE]: 'the mouse and keyboard' };
        if (request.delivery === 'foreground') keys.push(FOREGROUND_LEASE);
        if (app) {
          const blocked = matchSensitiveTarget(app);
          if (blocked) throw new SensitiveTargetError(app, blocked);
          await this.authorizer?.authorize(sessionId, app, controller.signal);
          const key = `app:${app.pid}`;
          keys.push(key);
          labels[key] = app.name;
        } else if (request.ref) {
          const window = await windowForRef(backend, request.ref);
          if (window) assertWindowAllowed(window);
          // 后端给不出 app 身份（如 Windows）：AX 写操作退回全局串行
          keys.push(AX_WRITE_LEASE);
          labels[AX_WRITE_LEASE] = 'accessibility actions';
        } else if (!desktop && request.target) {
          const targetWindow = (await backend.windows()).find((item) => item.id === request.target);
          if (targetWindow) assertWindowAllowed(targetWindow);
          const key = `win:${request.target}`;
          keys.push(key);
          labels[key] = `window ${request.target}`;
        } else if (request.delivery === 'foreground') {
          const window = await windowForDesktopInput(backend, request.point);
          if (window) assertWindowAllowed(window);
        }
        await this.leases.acquire(owner, keys, controller.signal, labels);
        const windowId = request.ref ? backend.targetForRef?.(request.ref) : request.target;
        if (request.delivery === 'background' && app && windowId && windowId !== 'desktop') {
          this.feedback?.activity?.({
            owner,
            windowId,
            pid: app.pid,
            app: app.name,
            path: app.path,
            size: async () => {
              const window = (await backend.windows()).find((item) => item.id === windowId);
              return window ? { width: window.width, height: window.height } : undefined;
            },
          });
        }
      };
      const feedback = this.feedback;
      try {
        return await runComputerGuest({
          code: normalized.code,
          readOnly: normalized.readOnly,
          timeoutMs: normalized.timeoutSec * 1000,
          signal: controller.signal,
          backend,
          session: guest,
          occupancy: lazyOccupancy,
          access,
          ...(feedback
            ? {
                feedback: {
                  pointer: (input: {
                    target: string;
                    screenX: number;
                    screenY: number;
                    action: string;
                  }) => {
                    void Promise.all([
                      backend.appForTarget?.(input.target),
                      backend.windows(),
                    ]).then(
                      ([app, windows]) => {
                        const point = { x: input.screenX, y: input.screenY };
                        const placement = pointerPlacement(windows, input.target, point);
                        feedback.pointer({
                          screenX: input.screenX,
                          screenY: input.screenY,
                          action: input.action,
                          windowId: input.target,
                          exposed: placement?.exposed ?? false,
                          ...(placement ? { fx: placement.fx, fy: placement.fy } : {}),
                          ...(app ? { pid: app.pid, app: app.name } : {}),
                        });
                      },
                      () => undefined
                    );
                  },
                },
              }
            : {}),
          persistVm: true,
        });
      } finally {
        if (occupancyGen !== undefined) this.occupancy?.stop(occupancyGen);
        // 中止时 guest 立即返回，但宿主调用（如 macOS 后台打字循环）可能还在投递：
        // 等它落地再放租约，否则别的会话拿到同一 app 后两边输入交错。中止结果本身不等它
        const inflight = guest.inflight;
        if (inflight) void inflight.then(() => this.leases.releaseOwner(owner));
        else this.leases.releaseOwner(owner);
        this.feedback?.runEnd?.(owner);
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      state.active.delete(controller);
      markDone();
    }
  }

  async capabilities(): Promise<ComputerCapabilities> {
    return this.sharedBackend().capabilities();
  }

  async openPermissionSettings(
    kind: 'screen' | 'accessibility'
  ): Promise<{ ok: boolean; error?: string }> {
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'Permission settings are only needed on macOS' };
    }
    try {
      await openMacPrivacySettings(kind);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  allowedApps(): ComputerAllowedApp[] {
    return this.authorizer?.list() ?? [];
  }

  revokeApp(key: string): boolean {
    return this.authorizer?.revoke(key) ?? false;
  }

  /** 中止该 session 的 run（含排队中的），收尾后释放 VM；之后同 id 再调用会从空 VM 开始 */
  close(sessionId: string): void {
    this.authorizer?.forgetSession(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) return;
    this.sessions.delete(sessionId);
    for (const controller of state.active) controller.abort();
    void state.tail.then(() => disposeComputerGuestVm(state.guest));
  }

  /** worker 退出 / 应用退出：停下所有桌面操作，收尾合成焦点与 AX 打开声明 */
  closeAll(): void {
    this.feedback?.dispose?.();
    const tails = [...this.sessions.values()].map((state) => state.tail);
    for (const sessionId of [...this.sessions.keys()]) this.close(sessionId);
    const backend = this.backend;
    if (!backend?.releaseAll) return;
    // 先同步收尾一次（应用即将退出），run 全部落地后再收一次被它们重新激活的目标
    backend.releaseAll();
    void Promise.allSettled(tails).then(() => backend.releaseAll?.());
  }
}

export const computerHost = new ComputerHost(
  () => createDesktopBackend(),
  new ComputerOccupancy(createElectronOccupancyDeps()),
  {
    // 名单只在 macOS 后端生效（Windows 后端不提供 app 身份）
    authorizer: new AppAuthorizer({
      file: () => path.join(app.getPath('userData'), 'computer', 'allowed-apps.json'),
      prompt: promptComputerAppAccess,
      allowAll: readComputerAllowAllApps,
    }),
    feedback: composeFeedback(
      createVirtualCursor(),
      createAppPreview({ enabled: readComputerPreviewEnabled })
    ),
  }
);

/** 缺省开启：后台操作时显示被操作窗口的画中画 */
function readComputerPreviewEnabled(): boolean {
  const state = (
    readSettings()?.['enso-settings'] as { state?: { computerPreview?: boolean } } | undefined
  )?.state;
  return state?.computerPreview !== false;
}

/** 缺省关闭：开启后 computer 操作任何 app 都不再询问 */
function readComputerAllowAllApps(): boolean {
  const state = (
    readSettings()?.['enso-settings'] as { state?: { computerAllowAllApps?: boolean } } | undefined
  )?.state;
  return state?.computerAllowAllApps === true;
}

/** 指针画在画中画里；屏幕上只在真能看到目标窗口时画，免得盖在用户正在用的 app 上 */
function composeFeedback(
  cursor: Pick<ComputerFeedback, 'pointer' | 'dispose'>,
  preview: Pick<ComputerFeedback, 'activity' | 'runEnd' | 'dispose'> & {
    pointer(windowId: string, fx: number, fy: number): boolean;
  }
): ComputerFeedback {
  return {
    pointer: (input) => {
      if (input.windowId && input.fx !== undefined && input.fy !== undefined) {
        preview.pointer(input.windowId, input.fx, input.fy);
      }
      if (input.exposed !== false) cursor.pointer(input);
    },
    activity: (input) => void preview.activity?.(input),
    runEnd: (owner) => preview.runEnd?.(owner),
    dispose: () => {
      cursor.dispose?.();
      preview.dispose?.();
    },
  };
}
