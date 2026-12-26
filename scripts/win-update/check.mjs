/**
 * 真的装、更新、卸载 EnsoCode，核对结果。会改系统，只在 CI 的一次性 Windows 上跑：
 *   node scripts/win-update/check.mjs <改前的安装包> <改后的安装包>
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APP_EXE,
  INSTALL_DIR,
  installSilently,
  killApp,
  powershell,
  UNINSTALLER,
  USER_DATA,
  uninstallSilently,
  waitFor,
} from './app.mjs';
import { BUTTON, hasVisibleWindow, listProcesses, pressDialogButton } from './win32.mjs';

const [before, after] = process.argv.slice(2).map((file) => path.resolve(file));
const STAGE_DIR = `${INSTALL_DIR}.new`;
const PATH_ENTRY = path.join(INSTALL_DIR, 'resources', 'bin');
const OTHER_PATH = '%USERPROFILE%\\tools;C:\\中文 目录\\bin';
const MARKER = path.join(USER_DATA, 'win-update-check.txt');
const LOCK_SERVICE = 'EnsoCodeLockScreen';
const SHELL_KEYS = ['Directory\\shell\\EnsoCode', 'Directory\\Background\\shell\\EnsoCode'];

const versionOf = (installer) => /(\d+\.\d+\.\d+)\.exe$/.exec(installer)[1];

function userPath() {
  return JSON.parse(
    powershell(
      "$k = Get-Item HKCU:\\Environment; [Console]::OutputEncoding = [Text.Encoding]::UTF8; @{ value = [string]$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); kind = [string]$k.GetValueKind('Path') } | ConvertTo-Json"
    )
  );
}

function setUserPath(value) {
  writeFileSync(path.join(process.env.TEMP, 'path.txt'), value);
  powershell(
    "$v = Get-Content -Raw -Encoding UTF8 $env:TEMP\\path.txt; [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true).SetValue('Path', $v, 'ExpandString')"
  );
}

const installedProducts = () =>
  JSON.parse(
    powershell(
      "ConvertTo-Json -Compress @(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* | Where-Object DisplayName -like 'EnsoCode*' | Select-Object DisplayVersion, UninstallString)"
    ) || '[]'
  );

const registryDefault = (key) => {
  const { status, stdout } = spawnSync('reg', ['query', `HKCU\\Software\\Classes\\${key}`, '/ve'], {
    encoding: 'utf8',
  });
  return status === 0 ? stdout : null;
};

const lockServiceInstalled = () => spawnSync('sc.exe', ['query', LOCK_SERVICE]).status === 0;

/** 安装目录里每个文件的相对路径和大小 */
const listFiles = (dir) =>
  readdirSync(dir, { recursive: true })
    .map((name) => [name, statSync(path.join(dir, name))])
    .filter(([, stat]) => stat.isFile())
    .map(([name, stat]) => `${name} ${stat.size}`)
    .sort();

function assertAppRuns() {
  const output = execFileSync(APP_EXE, ['-e', "require('better-sqlite3'); console.log('alive')"], {
    encoding: 'utf8',
    cwd: path.join(INSTALL_DIR, 'resources', 'app.asar.unpacked'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: ASAR_MODULES },
  });
  assert.equal(output.trim(), 'alive');
}
const ASAR_MODULES = path.join(INSTALL_DIR, 'resources', 'app.asar', 'node_modules');

function assertInstalled(installer) {
  const products = installedProducts();
  assert.deepEqual(
    products.map((product) => product.DisplayVersion),
    [versionOf(installer)]
  );
  assert.equal(products[0].UninstallString, `"${UNINSTALLER}" /currentuser`);
  assert.ok(existsSync(UNINSTALLER));
  assert.ok(!existsSync(STAGE_DIR), 'staging directory left behind');
  assertAppRuns();

  const { value, kind } = userPath();
  const entries = value.split(';');
  assert.equal(entries.filter((entry) => entry === PATH_ENTRY).length, 1, value);
  assert.equal(entries.filter((entry) => entry !== PATH_ENTRY).join(';'), OTHER_PATH);
  assert.equal(kind, 'ExpandString');

  for (const key of SHELL_KEYS) {
    assert.ok(registryDefault(`${key}\\command`)?.includes(`"${APP_EXE}" "--open-folder=%V"`), key);
  }
  assert.equal(readFileSync(MARKER, 'utf8'), 'keep me');
}

/** 改名就位的目录要沿用上级目录的权限，否则换个权限启动就打不开 */
function assertInheritedPermissions() {
  const acl = (target) =>
    powershell(
      `(Get-Acl '${target}').Access | ForEach-Object { "$($_.IdentityReference) $($_.FileSystemRights) $($_.IsInherited)" }`
    );
  const reference = path.join(path.dirname(INSTALL_DIR), 'acl-reference');
  mkdirSync(reference, { recursive: true });
  assert.equal(acl(INSTALL_DIR), acl(reference));
}

/** 与 electron-updater 的 quitAndInstall() 参数一致 */
function startUpdate(installer) {
  const child = spawn(installer, ['--updated', '--force-run'], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  return { pid: child.pid, exited, kill: () => child.kill() };
}

const appWindowVisible = () =>
  hasVisibleWindow(
    new Set(listProcesses().flatMap(({ pid, name }) => (name === 'EnsoCode.exe' ? [pid] : []))),
    300
  );

async function finishUpdate(update) {
  await waitFor('new window', appWindowVisible, 120_000);
  assert.equal(await update.exited, 0);
  killApp();
  await sleep(1000);
}

/** 不让别的程序读、写、删、改名，直到 release */
async function lockFile(file) {
  const holder = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'None'); 'locked'; [Console]::ReadLine()`,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  );
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  return async () => {
    const closed = new Promise((resolve) => holder.once('exit', resolve));
    holder.stdin.end('\n');
    await closed;
  };
}

killApp();
await uninstallSilently();
mkdirSync(USER_DATA, { recursive: true });
writeFileSync(MARKER, 'keep me');
setUserPath(OTHER_PATH);

await test('first install', async () => {
  await installSilently(after);
  assertInstalled(after);
  assertInheritedPermissions();
});

await test('uninstall by hand removes everything but user data', async () => {
  await uninstallSilently();
  assert.ok(!existsSync(INSTALL_DIR));
  assert.deepEqual(installedProducts(), []);
  assert.deepEqual(userPath(), { value: OTHER_PATH, kind: 'ExpandString' });
  for (const key of SHELL_KEYS) assert.equal(registryDefault(key), null);
  assert.equal(readFileSync(MARKER, 'utf8'), 'keep me');
});

await test('first install into a directory that already has files', async () => {
  mkdirSync(INSTALL_DIR);
  writeFileSync(path.join(INSTALL_DIR, 'mine.txt'), 'mine');
  await installSilently(after);
  assertInstalled(after);
  assert.equal(readFileSync(path.join(INSTALL_DIR, 'mine.txt'), 'utf8'), 'mine');
  await uninstallSilently();
});

await test('update from the version before this change', async () => {
  await installSilently(before);
  await finishUpdate(startUpdate(after));
  assertInstalled(after);
  assertInheritedPermissions();
});

const lockScreenExe = path.join(
  INSTALL_DIR,
  'resources',
  'win-lock-service',
  'enso-lock-screen.exe'
);

await test('update keeps the lock screen service', async () => {
  const sha256 = createHash('sha256').update(readFileSync(lockScreenExe)).digest('hex');
  execFileSync(lockScreenExe, ['setup-install', sha256, APP_EXE]);
  assert.ok(lockServiceInstalled());
  await finishUpdate(startUpdate(after));
  assertInstalled(after);
  assert.ok(lockServiceInstalled());
});

await test('update stops a program that keeps running from the install directory', async () => {
  const stuck = spawn(APP_EXE, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const stopped = new Promise((resolve) => stuck.on('exit', resolve));
  await finishUpdate(startUpdate(after));
  await stopped;
  assertInstalled(after);
});

for (const [name, installer] of [
  ['before', before],
  ['after', after],
]) {
  await test(`a locked file: cancelling keeps the old version (${name})`, async () => {
    const files = listFiles(INSTALL_DIR);
    const release = await lockFile(path.join(INSTALL_DIR, 'resources', 'app.asar'));
    const update = startUpdate(installer);
    try {
      await waitFor('retry dialog', () => pressDialogButton(update.pid, BUTTON.cancel), 60_000);
      await waitFor('failure dialog', () => pressDialogButton(update.pid, BUTTON.ok), 30_000);
      assert.equal(await update.exited, 2);
    } finally {
      await release();
    }
    assert.deepEqual(listFiles(INSTALL_DIR), files);
    assertAppRuns();
    assert.ok(!existsSync(STAGE_DIR));
  });
}

await test('a locked file: retrying after it is released finishes the update', async () => {
  const release = await lockFile(path.join(INSTALL_DIR, 'resources', 'app.asar'));
  const update = startUpdate(after);
  await sleep(12_000);
  await release();
  await waitFor(
    'new window',
    () => pressDialogButton(update.pid, BUTTON.retry) || appWindowVisible(),
    60_000
  );
  await finishUpdate(update);
  assertInstalled(after);
});

await test('killed while unpacking: the old version still works and the next update succeeds', async () => {
  const files = listFiles(INSTALL_DIR);
  const update = startUpdate(after);
  await waitFor('unpacking', () => existsSync(path.join(STAGE_DIR, 'EnsoCode.exe')), 60_000, 10);
  update.kill();
  await update.exited;
  assert.deepEqual(listFiles(INSTALL_DIR), files);
  assertAppRuns();
  await finishUpdate(startUpdate(after));
  assertInstalled(after);
});

await test('uninstall by hand also removes the lock screen service', async () => {
  await uninstallSilently();
  assert.ok(!lockServiceInstalled());
  assert.ok(!existsSync(INSTALL_DIR));
  assert.deepEqual(installedProducts(), []);
  assert.deepEqual(userPath(), { value: OTHER_PATH, kind: 'ExpandString' });
});
