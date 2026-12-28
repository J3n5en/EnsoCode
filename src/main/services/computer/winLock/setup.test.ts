import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLockServiceSetup } from './setup';

const HASH = createHash('sha256').update('exe').digest('hex');
const release = vi.fn();
const hold = vi.fn(async (_file: string): Promise<() => void> => release);
const CLIENT = 'C:\\Users\\Jason Li\\AppData\\Local\\Programs\\enso-code\\EnsoCode.exe';
let root: string;
let exe: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'enso-lock-setup-'));
  exe = path.join(root, 'win-lock-service/enso-lock-screen.exe');
  mkdirSync(path.dirname(exe), { recursive: true });
  mkdirSync(path.join(root, 'out/main'), { recursive: true });
  writeFileSync(exe, 'exe');
  writeFileSync(path.join(root, 'out/main/lock-service.json'), JSON.stringify({ sha256: HASH }));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const create = (run?: (file: string, args: string[]) => Promise<number | string>) =>
  createLockServiceSetup({ resourcesPath: root, appPath: root, client: CLIENT, run, hold });

describe('锁屏组件安装', () => {
  it('installs for this very EnsoCode with the hash shipped in the app, and removes it again', async () => {
    const run = vi.fn(async (_file: string, _args: string[]) => 0);
    const setup = create(run);
    expect(await setup?.change(true)).toEqual({ ok: true });
    expect(await setup?.change(false)).toEqual({ ok: true });
    expect(run.mock.calls).toEqual([
      [exe, ['setup-install', HASH, CLIENT]],
      [exe, ['setup-uninstall']],
    ]);
  });

  it.each([
    [2, 'cancelled'],
    [3, 'tampered'],
    [1, 'failed'],
    [0xc0000135, 'failed'],
    ['UNKNOWN', 'blocked'],
  ])('exit %s is reported as %s', async (code, reason) => {
    expect(await create(async () => code)?.change(true)).toEqual({ ok: false, reason });
  });

  it('checks the file while holding it, and lets go only after Windows is done with it', async () => {
    const order: string[] = [];
    hold.mockImplementationOnce(async (file) => {
      order.push(`hold ${file === exe}`);
      return () => order.push('release');
    });
    await create(async () => order.push('run') && 0)?.change(true);
    expect(order).toEqual(['hold true', 'run', 'release']);
  });

  it('never starts a file that was swapped, or one it cannot hold', async () => {
    const run = vi.fn(async () => 0);
    writeFileSync(exe, 'evil');
    expect(await create(run)?.change(true)).toEqual({ ok: false, reason: 'tampered' });
    expect(await create(run)?.change(false)).toEqual({ ok: false, reason: 'tampered' });
    expect(release).toHaveBeenCalled();
    hold.mockRejectedValueOnce(new Error('in use'));
    expect(await create(run)?.change(true)).toEqual({ ok: false, reason: 'failed' });
    expect(run).not.toHaveBeenCalled();
  });

  it('never runs two UAC prompts at once', async () => {
    let running = 0;
    const setup = create(async () => {
      running += 1;
      expect(running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return 0;
    });
    await Promise.all([setup?.change(true), setup?.change(false), setup?.change(true)]);
  });

  it('is not offered in builds without the component or its hash', () => {
    writeFileSync(path.join(root, 'out/main/lock-service.json'), '{"sha256":"x"}');
    expect(create()).toBeNull();
    rmSync(path.join(root, 'out'), { recursive: true });
    expect(create()).toBeNull();
    mkdirSync(path.join(root, 'out/main'), { recursive: true });
    writeFileSync(path.join(root, 'out/main/lock-service.json'), JSON.stringify({ sha256: HASH }));
    rmSync(exe);
    expect(create()).toBeNull();
  });

  it('reports installed service as outdated only when installed semver is older than bundled version', async () => {
    writeFileSync(
      path.join(root, 'out/main/lock-service.json'),
      JSON.stringify({ sha256: HASH, version: '1.2.0' })
    );
    const installed = path.join(root, 'installed/enso-lock-screen.exe');
    mkdirSync(path.dirname(installed), { recursive: true });
    writeFileSync(installed, 'v1.1.0-bytes');
    const readVersion = vi.fn(async () => '1.1.0');
    const setup = createLockServiceSetup({
      resourcesPath: root,
      appPath: root,
      client: CLIENT,
      hold,
      resolveInstalledExe: async () => installed,
      readInstalledVersion: readVersion,
    });

    // 已安装 1.1.0 < 安装包 1.2.0 -> outdated，且同文件多次检查命中缓存
    expect(await setup?.isInstalledOutdated()).toBe(true);
    expect(await setup?.isInstalledOutdated()).toBe(true);
    expect(readVersion).toHaveBeenCalledTimes(1);

    // 升级覆盖后文件 size 变化 -> 缓存失效，重读为 1.2.0 -> 不再 outdated
    writeFileSync(installed, 'v1.2.0-updated-binary');
    readVersion.mockResolvedValueOnce('1.2.0');
    expect(await setup?.isInstalledOutdated()).toBe(false);
    expect(readVersion).toHaveBeenCalledTimes(2);

    // 已安装版本更新（1.3.0 > 1.2.0）不误报降级
    writeFileSync(installed, 'v1.3.0-newer');
    readVersion.mockResolvedValueOnce('1.3.0');
    expect(await setup?.isInstalledOutdated()).toBe(false);

    // 文件不存在或无版本号时不误报 outdated
    rmSync(installed);
    expect(await setup?.isInstalledOutdated()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'reports a program the system will not start',
    async () => {
      expect(await create()?.change(true)).toEqual({ ok: false, reason: 'blocked' });
    }
  );
});
