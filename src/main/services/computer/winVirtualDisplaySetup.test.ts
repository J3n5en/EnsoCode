import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSudoVdaDriverInstalled } from './winVirtualDisplayNative';
import {
  createWinVirtualDisplaySetup,
  SUDOVDA_VDISPLAY_ZIP_SHA256,
} from './winVirtualDisplaySetup';

describe('winVirtualDisplaySetup', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'enso-vd-setup-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reports unsupported on non-win32 or non-x64 hosts', async () => {
    const setup = createWinVirtualDisplaySetup({
      platform: 'darwin',
      arch: 'arm64',
      cacheDir: makeDir(),
      isDriverReady: () => false,
    });
    expect(setup.status()).toBe('unsupported');
    expect(await setup.change(true)).toEqual({ ok: false, reason: 'failed' });
  });

  it('rejects tampered downloads whose sha256 does not match the pinned release', async () => {
    const runExe = vi.fn();
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir: makeDir(),
      isDriverReady: () => false,
      downloadZip: async () => Buffer.from('not-the-real-zip'),
      runExe,
    });
    expect(setup.status()).toBe('missing');
    expect(await setup.change(true)).toEqual({ ok: false, reason: 'tampered' });
    expect(runExe).not.toHaveBeenCalled();
    expect(SUDOVDA_VDISPLAY_ZIP_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('handles download failure, UAC cancellation, and full install/uninstall lifecycle', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    let installed = false;
    const downloadZip = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(fakeZip);
    const extractZip = vi.fn(async (_zipPath: string, destDir: string) => {
      writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
      return true;
    });
    const runExe = vi
      .fn()
      .mockResolvedValueOnce({ code: 1223, stdout: '', stderr: 'Operation canceled by user' })
      .mockImplementationOnce(async (_exe, args) => {
        if (args[0] === 'install-driver') installed = true;
        return { code: 0, stdout: '', stderr: '' };
      })
      .mockImplementationOnce(async (_exe, args) => {
        if (args[0] === 'uninstall-driver') installed = false;
        return { code: 0, stdout: '', stderr: '' };
      });

    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => installed,
      downloadZip,
      extractZip,
      runExe,
      sleep: async () => {},
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'download-failed' });
    expect(await setup.change(true)).toEqual({ ok: false, reason: 'cancelled' });
    expect(setup.status()).toBe('missing');

    expect(await setup.change(true)).toEqual({ ok: true });
    expect(setup.status()).toBe('installed');
    expect(downloadZip).toHaveBeenCalledTimes(2); // Reuses verified cached zip on subsequent runs

    expect(await setup.change(false)).toEqual({ ok: true });
    expect(setup.status()).toBe('missing');
    expect(runExe).toHaveBeenLastCalledWith(join(cacheDir, 'vdisplay.exe'), ['uninstall-driver']);
  });

  it('classifies vdisplay UAC cancellation from stdout (exit code 1, empty stderr)', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const runExe = vi.fn(async () => ({
      code: 1,
      stdout:
        'error: cannot elevate `install-driver`: The operation was canceled by the user. (0x800704C7)\n',
      stderr: '',
    }));
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe,
      sleep: async () => {},
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('does not treat a PID containing 1223 as a UAC cancellation', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const runExe = vi.fn(async () => ({
      code: 1,
      stdout:
        '[2026-12-28 12:00:00.000] [12232] error: cannot install SudoVDA driver: Access is denied.\n',
      stderr: '',
    }));
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe,
      sleep: async () => {},
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'failed' });
  });

  it('classifies reboot-required from vdisplay.log written by the elevated child', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const runExe = vi.fn(async () => {
      writeFileSync(
        join(cacheDir, 'vdisplay.log'),
        'error: SudoVDA driver was installed but its device did not appear (a reboot may be required)\n'
      );
      return {
        code: 1,
        stdout: 'error: elevated `install-driver` failed (see vdisplay.log)\n',
        stderr: '',
      };
    });
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe,
      sleep: async () => {},
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'reboot-required' });
  });

  it('classifies only lines appended to a large vdisplay.log', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const logPath = join(cacheDir, 'vdisplay.log');
    writeFileSync(
      logPath,
      `${'previous run line\n'.repeat(600)}error: SudoVDA driver was installed but its device did not appear (a reboot may be required)\n`
    );
    const runExe = vi.fn(async () => {
      appendFileSync(logPath, 'error: cannot install SudoVDA driver: Access is denied.\n');
      return { code: 1, stdout: '', stderr: '' };
    });
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe,
      sleep: async () => {},
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'failed' });
  });

  it('reports extract failure separately from other failures', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const runExe = vi.fn();
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async () => false,
      runExe,
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'extract-failed' });
    expect(runExe).not.toHaveBeenCalled();
  });

  it('toggles an already-installed driver off and short-circuits turning it on again', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    let installed = true;
    const runExe = vi.fn(async (_exe, args) => {
      if (args[0] === 'uninstall-driver') installed = false;
      return { code: 0, stdout: '', stderr: '' };
    });
    const downloadZip = vi.fn(async () => fakeZip);
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => installed,
      downloadZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe,
      sleep: async () => {},
    });

    expect(setup.status()).toBe('installed');
    expect(await setup.change(true)).toEqual({ ok: true });
    expect(runExe).not.toHaveBeenCalled();
    expect(downloadZip).not.toHaveBeenCalled();

    expect(await setup.change(false)).toEqual({ ok: true });
    expect(runExe).toHaveBeenCalledWith(join(cacheDir, 'vdisplay.exe'), ['uninstall-driver']);
    expect(setup.status()).toBe('missing');
  });

  it('never rejects when the helper command throws', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe: async () => {
        throw new Error('spawn failed');
      },
      sleep: async () => {},
    });

    expect(setup.status()).toBe('missing');
    expect(await setup.change(true)).toEqual({ ok: false, reason: 'failed' });
  });

  it('reports failed instead of success when the readiness probe throws', async () => {
    const runExe = vi.fn();
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir: makeDir(),
      isDriverReady: () => {
        throw new Error('probe failed');
      },
      runExe,
    });

    expect(setup.status()).toBe('missing');
    expect(await setup.change(false)).toEqual({ ok: false, reason: 'failed' });
    expect(runExe).not.toHaveBeenCalled();
  });

  it('does not treat a probe failure during uninstall polling as success', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    let probes = 0;
    const sleep = vi.fn(async () => {});
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => {
        probes += 1;
        if (probes === 1) return true;
        throw new Error('probe failed');
      },
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe: async () => ({ code: 0, stdout: '', stderr: '' }),
      sleep,
    });

    expect(await setup.change(false)).toEqual({ ok: false, reason: 'failed' });
    expect(sleep).toHaveBeenCalledTimes(30);
  });

  it('polls long enough for the driver state to settle and reports failed if it never changes', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const sleep = vi.fn(async () => {});
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => true,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe: async () => ({ code: 0, stdout: '', stderr: '' }),
      sleep,
    });

    expect(await setup.change(false)).toEqual({ ok: false, reason: 'failed' });
    expect(sleep).toHaveBeenCalledTimes(30);
  });

  it('polls until driver readiness settles after install', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    let installed = false;
    let probesAfterInstall = 0;
    const sleep = vi.fn(async () => {});
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => {
        if (!installed) return false;
        probesAfterInstall += 1;
        return probesAfterInstall >= 3;
      },
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe: async (_exe, args) => {
        if (args[0] === 'install-driver') installed = true;
        return { code: 0, stdout: '', stderr: '' };
      },
      sleep,
    });

    expect(await setup.change(true)).toEqual({ ok: true });
    expect(probesAfterInstall).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(setup.status()).toBe('installed');
  });

  it('fails fast without installing or polling when the native probe cannot load koffi', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const downloadZip = vi.fn(async () => fakeZip);
    const runExe = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const sleep = vi.fn(async () => {});
    try {
      const setup = createWinVirtualDisplaySetup({
        platform: 'win32',
        arch: 'x64',
        cacheDir,
        expectedSha256: fakeHash,
        isDriverReady: () =>
          isSudoVdaDriverInstalled({
            platform: 'win32',
            loadKoffi: () => {
              throw new Error('koffi unavailable');
            },
          }),
        downloadZip,
        extractZip: async (_zipPath, destDir) => {
          writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
          return true;
        },
        runExe,
        sleep,
      });

      expect(await setup.change(true)).toEqual({ ok: false, reason: 'failed' });
      expect(await setup.change(false)).toEqual({ ok: false, reason: 'failed' });
      expect(downloadZip).not.toHaveBeenCalled();
      expect(runExe).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('reports reboot-required when helper exits 0 with reboot notice in vdisplay.log and state never settles', async () => {
    const cacheDir = makeDir();
    const fakeZip = Buffer.from('fake-vdisplay-zip-content');
    const fakeHash = createHash('sha256').update(fakeZip).digest('hex');
    const setup = createWinVirtualDisplaySetup({
      platform: 'win32',
      arch: 'x64',
      cacheDir,
      expectedSha256: fakeHash,
      isDriverReady: () => false,
      downloadZip: async () => fakeZip,
      extractZip: async (_zipPath, destDir) => {
        writeFileSync(join(destDir, 'vdisplay.exe'), 'stub-exe');
        return true;
      },
      runExe: async () => {
        writeFileSync(
          join(cacheDir, 'vdisplay.log'),
          '[2026-12-28 12:00:00.000] [100] SudoVDA driver installed (reboot required)\n'
        );
        return { code: 0, stdout: '', stderr: '' };
      },
      sleep: async () => {},
    });

    expect(await setup.change(true)).toEqual({ ok: false, reason: 'reboot-required' });
  });
});
