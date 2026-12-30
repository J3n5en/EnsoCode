import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { powerMonitor } from 'electron';
import { winSessionLockedState } from './winLock/session';

interface ScreenLockDeps {
  platform?: string;
  monitor?: {
    on(event: 'lock-screen' | 'unlock-screen' | 'resume', listener: () => void): unknown;
  };
  readMacLocked?: () => Promise<boolean>;
  /** 锁屏期间主动核实会话是否解锁；null 表示无法判断 */
  probeLocked?: () => boolean | null | Promise<boolean | null>;
  /** 仅在返回 true 时周期轮询，避免无活跃远控会话时持续派生子进程 */
  shouldPoll?: () => boolean;
  pollMs?: number;
}

export interface ScreenLockWatcher {
  refreshBeforeStart(): void;
  syncPolling(): void;
}

/** 锁屏事件可能因休眠/唤醒丢失，锁屏期间隔这么久再向系统确认一次 */
const DEFAULT_POLL_MS = 2_000;

export function macLockStateFromIoreg(output: string): boolean {
  return /"(?:IOConsoleLocked|CGSSessionScreenIsLocked)"\s*=\s*Yes\b/.test(output);
}

async function readMacLocked(): Promise<boolean> {
  const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: 5_000,
  });
  return macLockStateFromIoreg(stdout);
}

/** 只在 macOS 和 Windows 有锁屏事件；其余系统不回调，界面就不提示 */
export function watchScreenLock(
  onChange: (locked: boolean) => void,
  deps: ScreenLockDeps = {}
): ScreenLockWatcher {
  const platform = deps.platform ?? process.platform;
  const monitor = deps.monitor ?? powerMonitor;
  const readMac = deps.readMacLocked ?? readMacLocked;
  if (platform !== 'darwin' && platform !== 'win32') {
    return { refreshBeforeStart: () => undefined, syncPolling: () => undefined };
  }
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const shouldPoll = deps.shouldPoll ?? (() => true);
  const probeLocked = deps.probeLocked ?? (platform === 'win32' ? winSessionLockedState : readMac);
  let known: boolean | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let probing = false;
  function clearPoll(): void {
    if (pollTimer === undefined) return;
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  function schedulePoll(): void {
    if (known !== true || !shouldPoll() || pollTimer !== undefined) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      void probe();
    }, pollMs);
    pollTimer.unref?.();
  }
  function refreshBeforeStart(): void {
    if (platform === 'win32' && known !== true && winSessionLockedState() === true) update(true);
  }
  function syncPolling(): void {
    if (known === true && shouldPoll()) schedulePoll();
    else clearPoll();
  }
  async function probe(): Promise<void> {
    if (known !== true || probing) return;
    probing = true;
    let locked: boolean | null | undefined;
    try {
      locked = await probeLocked();
    } catch {
      locked = null;
    } finally {
      probing = false;
    }
    if (known !== true) return;
    if (locked === false) {
      update(false);
      return;
    }
    schedulePoll();
  }
  function update(locked: boolean): void {
    if (known === locked) return;
    known = locked;
    if (locked) schedulePoll();
    else clearPoll();
    onChange(locked);
  }
  monitor.on('lock-screen', () => update(true));
  monitor.on('unlock-screen', () => update(false));
  monitor.on('resume', () => {
    if (known !== true) return;
    clearPoll();
    void probe();
  });
  if (platform === 'darwin') {
    // 应用在锁屏期间启动（如远程重启）时收不到锁屏事件，启动时读一次
    void readMac()
      .then((locked) => {
        if (known === undefined) update(locked);
      })
      .catch(() => undefined);
  }
  return { refreshBeforeStart, syncPolling };
}
