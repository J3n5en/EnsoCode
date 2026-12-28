import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
      .mockResolvedValueOnce({ code: 1223, stderr: 'Operation canceled by user' })
      .mockImplementationOnce(async (_exe, args) => {
        if (args[0] === 'install-driver') installed = true;
        return { code: 0, stderr: '' };
      })
      .mockImplementationOnce(async (_exe, args) => {
        if (args[0] === 'uninstall-driver') installed = false;
        return { code: 0, stderr: '' };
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
});
