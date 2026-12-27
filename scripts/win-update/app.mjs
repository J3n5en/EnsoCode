import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

if (
  process.platform !== 'win32' ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
) {
  throw new Error('Windows install tests require a disposable GitHub-hosted Windows runner');
}

const LOCAL = process.env.LOCALAPPDATA;
export const INSTALL_DIR = path.join(LOCAL, 'Programs', 'enso-code');
export const APP_EXE = path.join(INSTALL_DIR, 'EnsoCode.exe');
export const UNINSTALLER = path.join(INSTALL_DIR, 'Uninstall EnsoCode.exe');
export const UPDATER_CACHE = path.join(LOCAL, 'enso-code-updater');
export const USER_DATA = path.join(process.env.APPDATA, 'enso-code');
// 后台预解压留下的记录；安装器认它，应用侧（PR 2）读它
export const STAGE_RECORD = path.join(UPDATER_CACHE, 'stage.json');

const CDP_PORT = 9333;

export function powershell(command) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { encoding: 'utf8', timeout: 30_000 }
  ).trim();
}

export async function waitFor(what, probe, timeoutMs, everyMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`, { cause: lastError });
}

export function run(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'ignore', timeout: 180_000 });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) reject(new Error(`${file} terminated by ${signal}`));
      else resolve(code);
    });
  });
}

export function killApp() {
  try {
    execFileSync('taskkill', ['/F', '/T', '/IM', 'EnsoCode.exe'], {
      stdio: 'ignore',
      timeout: 30_000,
    });
  } catch (error) {
    if (error.status !== 128) throw error; // 128：没有在跑
  }
}

/** 一键安装包装完会自己启动应用；/S 不会 */
export async function installSilently(installer) {
  const code = await run(installer, ['/S']);
  if (code !== 0) throw new Error(`${installer} /S exited with ${code}`);
}

/** 后台预解压：只解压、装记录，不碰已安装的版本。 */
export async function preextract(installer) {
  return run(installer, ['--enso-preextract', '/S']);
}

/** 记录文件读不出来（缺失、损坏）就当作没预解压过 */
export function readStageRecord() {
  try {
    return JSON.parse(readFileSync(STAGE_RECORD, 'utf8'));
  } catch {
    return null;
  }
}

/** NSIS 卸载程序会把自己复制到临时目录再跑，所以要等注册表项消失 */
export async function uninstallSilently() {
  if (!existsSync(UNINSTALLER)) return;
  const code = await run(UNINSTALLER, ['/currentuser', '/S']);
  if (code !== 0) throw new Error(`uninstall exited with ${code}`);
  await waitFor('uninstall', () => !existsSync(UNINSTALLER), 60_000);
  await sleep(1000);
}

/** 从已安装的 app.asar 读取 Electron 实际使用的版本。 */
export function installedVersion() {
  return execFileSync(APP_EXE, ['-e', "console.log(require('./app.asar/package.json').version)"], {
    cwd: path.join(INSTALL_DIR, 'resources'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
}

/** 本机更新源：按实际安装包名称和版本发布。 */
export async function serveUpdate(installer, version) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  const sha512 = hash.digest('base64');
  const { size } = statSync(installer);
  const name = path.basename(installer);
  const feed = JSON.stringify({
    version,
    files: [{ url: name, sha512, size }],
    path: name,
    sha512,
    releaseDate: new Date().toISOString(),
  });
  const server = createServer((request, response) => {
    const file = new URL(request.url, 'http://localhost').pathname;
    if (file === '/latest.yml') {
      response.end(feed);
    } else if (file === `/${name}`) {
      response.writeHead(200, { 'content-length': size });
      createReadStream(installer).pipe(response);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function attach(url) {
  const socket = new WebSocket(url, { handshakeTimeout: 5000 });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.on('error', () => {});
  let lastId = 0;
  const evaluate = (expression) =>
    new Promise((resolve, reject) => {
      lastId += 1;
      const id = lastId;
      const timeout = setTimeout(() => {
        socket.off('message', onMessage);
        reject(new Error(`CDP timed out: ${expression}`));
      }, 10_000).unref();
      const onMessage = (data) => {
        const message = JSON.parse(data);
        if (message.id !== id) return;
        clearTimeout(timeout);
        socket.off('message', onMessage);
        const failure = message.error ?? message.result.exceptionDetails;
        if (failure) reject(new Error(JSON.stringify(failure)));
        else resolve(message.result.result.value);
      };
      socket.on('message', onMessage);
      const params = { expression, awaitPromise: true, returnByValue: true };
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params }));
    });
  return { evaluate, close: () => socket.terminate() };
}

/** 主窗口里不止一个页面，要的是带 electronAPI 的那个 */
async function findAppPage() {
  const targets = await (
    await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(5000) })
  ).json();
  for (const target of targets) {
    if (target.type !== 'page' || !target.webSocketDebuggerUrl) continue;
    const page = await attach(target.webSocketDebuggerUrl);
    if (await page.evaluate('Boolean(window.electronAPI?.updater)').catch(() => false)) return page;
    page.close();
  }
  return null;
}

/**
 * 启动已安装的旧版，等它从本机更新源下完新包。
 * restartToUpdate 调的就是界面上「重启更新」按钮调的那个接口。
 */
export async function launchWithUpdateReady(feedUrl) {
  writeFileSync(
    path.join(INSTALL_DIR, 'resources', 'app-update.yml'),
    JSON.stringify({ provider: 'generic', url: feedUrl, updaterCacheDirName: 'enso-code-updater' })
  );
  rmSync(path.join(UPDATER_CACHE, 'pending'), { recursive: true, force: true });
  const child = spawn(APP_EXE, [`--remote-debugging-port=${CDP_PORT}`], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const page = await waitFor('app page', findAppPage, 120_000);
  await page.evaluate('void window.electronAPI.updater.checkForUpdates()');
  const downloaded = await waitFor(
    'downloaded update',
    async () => {
      const state = await page.evaluate('window.electronAPI.updater.getState()');
      return state.status?.status === 'downloaded' && state.status;
    },
    180_000,
    500
  );
  return {
    pid: child.pid,
    version: downloaded.info?.version,
    restartToUpdate: () => {
      page.evaluate('window.electronAPI.updater.quitAndInstall()').catch(() => {});
    },
    disconnect: page.close,
  };
}
