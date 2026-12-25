import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// 直接跑 electron-updater 真实的 NsisUpdater/AppUpdater，验证补丁把下载好的安装包留作下一次
// Windows 增量下载的基准（cacheDir/installer.exe，即 NsisUpdater 传给 differentialDownloadInstaller 的 oldFile）
const req = createRequire(import.meta.url);
const updaterRequire = createRequire(req.resolve('electron-updater'));
const { NsisUpdater } = updaterRequire('./NsisUpdater') as {
  NsisUpdater: new (options: unknown, app: unknown) => any;
};
const { CancellationToken, CURRENT_APP_INSTALLER_FILE_NAME } = updaterRequire(
  'builder-util-runtime'
) as {
  CancellationToken: new () => unknown;
  CURRENT_APP_INSTALLER_FILE_NAME: string;
};

const CACHE_DIR_NAME = 'enso-code-updater';
const EXE_NAME = 'EnsoCode-Setup-0.3.16.exe';
const ZIP_NAME = 'EnsoCode-0.3.16-arm64-mac.zip';

let tempDir: string | null = null;
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

function makeApp(root: string, version: string) {
  return {
    version,
    name: 'enso-code',
    isPackaged: true,
    baseCachePath: root,
    userDataPath: root,
    appUpdateConfigPath: path.join(root, 'app-update.yml'),
    whenReady: async () => {},
    quit() {},
    relaunch() {},
    onQuit() {},
  };
}

function setup(version = '0.3.15') {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'enso-updater-'));
  writeFileSync(
    path.join(tempDir, 'app-update.yml'),
    `provider: generic\nurl: https://example.invalid/updates\nupdaterCacheDirName: ${CACHE_DIR_NAME}\n`
  );
  const updater = new NsisUpdater(undefined, makeApp(tempDir, version));
  updater.logger = { info() {}, warn() {}, error() {} };
  return { root: tempDir, updater, cacheDir: path.join(tempDir, CACHE_DIR_NAME) };
}

interface RunOptions {
  name?: string;
  fileExtension?: string;
  disableDifferentialDownload?: boolean;
  bytes?: Buffer;
  onDownloaded?: () => void;
  onTask?: () => void;
}

async function runDownload(updater: any, options: RunOptions = {}) {
  const name = options.name ?? EXE_NAME;
  const bytes = options.bytes ?? Buffer.from('new-installer-bytes');
  const sha512 = createHash('sha512').update(bytes).digest('base64');
  const downloadUpdateOptions = {
    requestHeaders: {},
    cancellationToken: new CancellationToken(),
    updateInfoAndProvider: { info: { version: '0.3.16' }, provider: {} },
    disableDifferentialDownload: options.disableDifferentialDownload ?? false,
    disableWebInstaller: true,
  };
  if (options.onDownloaded) updater.on('update-downloaded', options.onDownloaded);
  const result = await updater.executeDownload({
    fileExtension: options.fileExtension ?? 'exe',
    fileInfo: {
      url: new URL(`https://example.invalid/updates/${name}`),
      info: { sha512, size: bytes.length },
    },
    downloadUpdateOptions,
    task: async (destinationFile: string) => {
      options.onTask?.();
      writeFileSync(destinationFile, bytes);
    },
  });
  return { result, bytes };
}

describe('Windows 增量更新基准缓存（electron-updater 补丁）', () => {
  it('下载完 exe 后写到 cacheDir/installer.exe，正是下一次增量下载取 oldFile 的位置', async () => {
    const { updater, cacheDir } = setup();
    const { result, bytes } = await runDownload(updater);

    const cachedInstaller = path.join(cacheDir, CURRENT_APP_INSTALLER_FILE_NAME);
    expect(CURRENT_APP_INSTALLER_FILE_NAME).toBe('installer.exe');
    expect(result.updateFile).toBe(path.join(cacheDir, 'pending', EXE_NAME));
    expect(readFileSync(cachedInstaller)).toEqual(bytes);
    // AppUpdater.differentialDownloadInstaller 拼出的 oldFile
    expect(
      path.join(updater.downloadedUpdateHelper.cacheDir, CURRENT_APP_INSTALLER_FILE_NAME)
    ).toBe(cachedInstaller);
    // 立即安装流程仍用 pending 里的下载文件，不受缓存副本影响
    expect(updater.installerPath).toBe(result.updateFile);
  });

  it('缓存发生在 update-downloaded 事件之前，监听里立即安装也能拿到基准', async () => {
    const { updater, cacheDir } = setup();
    let cachedBeforeEvent = false;
    let installerPathAtEvent: string | null = null;
    await runDownload(updater, {
      onDownloaded: () => {
        cachedBeforeEvent = existsSync(path.join(cacheDir, CURRENT_APP_INSTALLER_FILE_NAME));
        installerPathAtEvent = updater.installerPath;
      },
    });

    expect(cachedBeforeEvent).toBe(true);
    expect(installerPathAtEvent).toBe(path.join(cacheDir, 'pending', EXE_NAME));
  });

  it('复用上次已下载的 pending 文件时也补齐 installer.exe', async () => {
    const { updater, cacheDir } = setup();
    const bytes = Buffer.from('same-downloaded-installer');
    let taskCalls = 0;
    await runDownload(updater, { bytes, onTask: () => taskCalls++ });
    const cachedInstaller = path.join(cacheDir, CURRENT_APP_INSTALLER_FILE_NAME);
    rmSync(cachedInstaller);

    await runDownload(updater, { bytes, onTask: () => taskCalls++ });

    expect(taskCalls).toBe(1);
    expect(readFileSync(cachedInstaller)).toEqual(bytes);
  });

  it('disableDifferentialDownload 时不写 installer.exe', async () => {
    const { updater, cacheDir } = setup();
    await runDownload(updater, { disableDifferentialDownload: true });

    expect(existsSync(path.join(cacheDir, CURRENT_APP_INSTALLER_FILE_NAME))).toBe(false);
  });

  it('mac 的 zip 下载不写 installer.exe', async () => {
    const { updater, cacheDir } = setup();
    const { result } = await runDownload(updater, { name: ZIP_NAME, fileExtension: 'zip' });

    expect(result.updateFile).toBe(path.join(cacheDir, 'pending', ZIP_NAME));
    expect(existsSync(path.join(cacheDir, CURRENT_APP_INSTALLER_FILE_NAME))).toBe(false);
  });
});
