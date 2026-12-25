import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

// 直接跑 electron-updater 真实的 NsisUpdater/AppUpdater，验证补丁把下载好的安装包留作下一次
// Windows 增量下载的基准（cacheDir/installer.exe，即 NsisUpdater 传给 differentialDownloadInstaller 的 oldFile）
const req = createRequire(import.meta.url);
const updaterRequire = createRequire(req.resolve('electron-updater'));
const { NsisUpdater } = updaterRequire('./NsisUpdater') as {
  NsisUpdater: new (options: unknown, app: unknown) => any;
};
const { CancellationToken, CURRENT_APP_INSTALLER_FILE_NAME, HttpExecutor } = updaterRequire(
  'builder-util-runtime'
) as {
  CancellationToken: new () => unknown;
  CURRENT_APP_INSTALLER_FILE_NAME: string;
  HttpExecutor: new () => object;
};

/** 正式环境走 Electron net；测试里换成 node:http */
class NodeHttpExecutor extends HttpExecutor {
  createRequest(options: any, callback: any) {
    return request(options, callback);
  }

  async download(url: URL, destination: string) {
    const response = await fetch(url);
    writeFileSync(destination, Buffer.from(await response.arrayBuffer()));
  }
}

const CACHE_DIR_NAME = 'enso-code-updater';
const EXE_NAME = 'EnsoCode-Setup-0.3.16.exe';
const ZIP_NAME = 'EnsoCode-0.3.16-arm64-mac.zip';
const BLOCK = 1024;

let tempDir: string | null = null;
let closeServer: (() => void) | null = null;
afterEach(() => {
  closeServer?.();
  closeServer = null;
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

function setup(version = '0.3.15', feedUrl = 'https://example.invalid/updates') {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'enso-updater-'));
  writeFileSync(
    path.join(tempDir, 'app-update.yml'),
    `provider: generic\nurl: ${feedUrl}\nuseMultipleRangeRequest: false\nupdaterCacheDirName: ${CACHE_DIR_NAME}\n`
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

/** 本地更新源：提供渠道文件（文件名随运行平台变）、安装包（支持 Range）和 .blockmap，并统计实际下载的安装包字节数 */
async function startFeed(installers: Record<string, Buffer>) {
  const exeName = (version: string) => `EnsoCode-Setup-${version}.exe`;
  const byName = new Map(Object.entries(installers).map(([v, bytes]) => [exeName(v), bytes]));
  const feed = { url: '', latest: '', missingBlockmaps: new Set<string>(), installerBytes: 0 };
  const server = createServer((req, res) => {
    const name = path.posix.basename(new URL(req.url ?? '/', 'http://localhost').pathname);
    if (name.endsWith('.yml')) {
      const bytes = installers[feed.latest];
      const sha512 = createHash('sha512').update(bytes).digest('base64');
      res.end(
        JSON.stringify({
          version: feed.latest,
          files: [{ url: exeName(feed.latest), sha512, size: bytes.length }],
        })
      );
      return;
    }
    const bytes = byName.get(name.replace(/\.blockmap$/, ''));
    if (!bytes || feed.missingBlockmaps.has(name)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (name.endsWith('.blockmap')) {
      const blocks = Array.from({ length: bytes.length / BLOCK }, (_, i) =>
        bytes.subarray(i * BLOCK, (i + 1) * BLOCK)
      );
      const file = {
        name: 'file',
        offset: 0,
        checksums: blocks.map((block) => createHash('md5').update(block).digest('base64')),
        sizes: blocks.map((block) => block.length),
      };
      res.end(gzipSync(JSON.stringify({ version: '2', files: [file] })));
      return;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    const body = range ? bytes.subarray(Number(range[1]), Number(range[2]) + 1) : bytes;
    feed.installerBytes += body.length;
    res.writeHead(range ? 206 : 200, { 'content-length': body.length });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closeServer = () => server.close();
  feed.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return feed;
}

describe('Windows 增量下载：下好的更新还没装，远端又出了更新的版本', () => {
  const installer = (...blocks: string[]) =>
    Buffer.concat(blocks.map((char) => Buffer.alloc(BLOCK, char)));
  // 相同内容在各版本里的偏移不同：基准和旧 blockmap 对不上就会拼错，回退整包
  const versions = {
    '0.3.15': installer('a', 'b', 'c', 'd'),
    '0.3.16': installer('b', 'c', 'd', 'e'),
    '0.3.17': installer('c', 'd', 'f', 'g'),
  };

  /** NSIS 安装 0.3.15 时留下的状态：installer.exe 就是当前版本 */
  async function setupInstalled() {
    const feed = await startFeed(versions);
    const { updater, cacheDir } = setup('0.3.15', feed.url);
    updater.httpExecutor = new NodeHttpExecutor();
    updater.autoDownload = false;
    updater.disableWebInstaller = true;
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(path.join(cacheDir, CURRENT_APP_INSTALLER_FILE_NAME), versions['0.3.15']);
    /** 返回这次更新实际下载了几块 */
    const update = async (version: keyof typeof versions) => {
      feed.latest = version;
      feed.installerBytes = 0;
      await updater.checkForUpdates();
      const [file] = await updater.downloadUpdate();
      expect(readFileSync(file).equals(versions[version])).toBe(true);
      return feed.installerBytes / BLOCK;
    };
    return { feed, update };
  }

  it('再次更新只下载相对上一个安装包的差量', async () => {
    const { update } = await setupInstalled();

    expect(await update('0.3.16')).toBe(1);
    expect(await update('0.3.17')).toBe(2);
  });

  it('上一次取不到 blockmap 只能整包下载时，再次更新仍按当前版本做差量', async () => {
    const { feed, update } = await setupInstalled();
    feed.missingBlockmaps.add('EnsoCode-Setup-0.3.16.exe.blockmap');

    expect(await update('0.3.16')).toBe(4);
    expect(await update('0.3.17')).toBe(2);
  });
});
