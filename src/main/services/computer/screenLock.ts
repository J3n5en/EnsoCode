import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { powerMonitor } from 'electron';

interface ScreenLockDeps {
  platform: string;
  monitor: {
    on(event: 'lock-screen', listener: () => void): unknown;
    on(event: 'unlock-screen', listener: () => void): unknown;
  };
  readMacLocked: () => Promise<boolean>;
}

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
  deps: ScreenLockDeps = { platform: process.platform, monitor: powerMonitor, readMacLocked }
): void {
  if (deps.platform !== 'darwin' && deps.platform !== 'win32') return;
  let known: boolean | undefined;
  const update = (locked: boolean) => {
    if (known === locked) return;
    known = locked;
    onChange(locked);
  };
  deps.monitor.on('lock-screen', () => update(true));
  deps.monitor.on('unlock-screen', () => update(false));
  if (deps.platform !== 'darwin') return;
  // 应用在锁屏期间启动（如远程重启）时收不到锁屏事件，启动时读一次
  void deps
    .readMacLocked()
    .then((locked) => {
      if (known === undefined && locked) update(true);
    })
    .catch(() => undefined);
}
