/**
 * 真的装、更新、卸载 EnsoCode，核对结果。会改系统，只在 CI 的一次性 Windows 上跑：
 *   node scripts/win-update/check.mjs <改前的安装包> <改后的安装包>
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APP_EXE,
  INSTALL_DIR,
  installedVersion,
  installSilently,
  killApp,
  powershell,
  run,
  UNINSTALLER,
  USER_DATA,
  uninstallSilently,
  waitFor,
} from './app.mjs';
import {
  BUTTON,
  describeWindows,
  dialogButton,
  hasVisibleWindow,
  listProcesses,
  lockFile,
} from './win32.mjs';

const [before, after] = process.argv.slice(2).map((file) => path.resolve(file));
const parent = path.dirname(INSTALL_DIR);
const neighbors = [
  `${INSTALL_DIR}.new`,
  `${INSTALL_DIR}.new-{12345678-1234-1234-1234-123456789abc}`,
];
const stages = () =>
  readdirSync(parent)
    .filter((name) => name.startsWith(`${path.basename(INSTALL_DIR)}.new-`))
    .sort();
let expectedStages;
const PATH_ENTRY = path.join(INSTALL_DIR, 'resources', 'bin');
const OTHER_PATH = '%USERPROFILE%\\tools;C:\\中文 目录\\bin';
const LONG_PATH = [
  OTHER_PATH,
  ...Array.from({ length: 220 }, (_, i) => `C:\\tools-${i}\\bin`),
].join(';');
let expectedPath = OTHER_PATH;
const MARKER = path.join(USER_DATA, 'win-update-check.txt');
const LOCK_SERVICE = 'EnsoCodeLockScreen';
const SHELL_KEYS = ['Directory\\shell\\EnsoCode', 'Directory\\Background\\shell\\EnsoCode'];

const versionOf = (installer) => /(\d+\.\d+\.\d+)\.exe$/.exec(installer)[1];
assert.notEqual(versionOf(before), versionOf(after));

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
    timeout: 10_000,
  });
  assert.ok(status === 0 || status === 1, `reg query failed: ${status}`);
  return status === 0 ? stdout : null;
};

function assertService(installed) {
  const result = spawnSync('sc.exe', ['query', LOCK_SERVICE], {
    timeout: 10_000,
    encoding: 'utf8',
  });
  assert.equal(result.status, installed ? 0 : 1060, result.stdout || String(result.error));
  if (installed) {
    assert.equal(
      powershell(`(Get-ItemProperty HKLM:\\SOFTWARE\\${LOCK_SERVICE}).Client`).toLowerCase(),
      APP_EXE.toLowerCase()
    );
  }
}

/** 安装目录里每个文件的相对路径和大小 */
const listFiles = (dir) =>
  readdirSync(dir, { recursive: true })
    .map((name) => [name, statSync(path.join(dir, name))])
    .filter(([, stat]) => stat.isFile())
    .map(([name, stat]) => `${name} ${stat.size}`)
    .sort();

function assertAppRuns() {
  const output = execFileSync(
    APP_EXE,
    [
      '-e',
      "const DB = require('better-sqlite3'); new DB(':memory:').close(); console.log('alive')",
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      cwd: path.join(INSTALL_DIR, 'resources', 'app.asar.unpacked'),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: ASAR_MODULES },
    }
  );
  assert.equal(output.trim(), 'alive');
}
const ASAR_MODULES = path.join(INSTALL_DIR, 'resources', 'app.asar', 'node_modules');

function assertPreserved() {
  assert.deepEqual(stages(), expectedStages);
  for (const dir of neighbors)
    assert.equal(readFileSync(path.join(dir, 'mine.txt'), 'utf8'), 'mine');
  assert.equal(readFileSync(MARKER, 'utf8'), 'keep me');
}

function assertInstalled(installer) {
  const products = installedProducts();
  assert.deepEqual(
    products.map((product) => product.DisplayVersion),
    [versionOf(installer)]
  );
  assert.equal(products[0].UninstallString, `"${UNINSTALLER}" /currentuser`);
  assert.ok(existsSync(UNINSTALLER));
  assertPreserved();
  assertAppRuns();
  assert.equal(installedVersion(), versionOf(installer));

  const { value, kind } = userPath();
  const entries = value.split(';');
  assert.equal(entries.filter((entry) => entry === PATH_ENTRY).length, 1, value);
  assert.equal(entries.filter((entry) => entry !== PATH_ENTRY).join(';'), expectedPath);
  assert.equal(kind, 'ExpandString');

  for (const key of SHELL_KEYS) {
    assert.ok(registryDefault(`${key}\\command`)?.includes(`"${APP_EXE}" "--open-folder=%V"`), key);
  }
}

/** 改名就位的目录要沿用上级目录的权限，否则换个权限启动就打不开 */
function assertInheritedPermissions() {
  const acl = (target) =>
    powershell(
      `[IO.Directory]::GetAccessControl('${target.replaceAll("'", "''")}').GetSecurityDescriptorSddlForm('Access')`
    );
  const reference = path.join(path.dirname(INSTALL_DIR), 'acl-reference');
  mkdirSync(reference, { recursive: true });
  const inherited = acl(reference);
  assert.match(inherited, /^D:/);
  assert.equal(acl(INSTALL_DIR), inherited);
}

/** 所有测试都等待退出，包括异常时终止的安装器。超时先记录现场，再清理。 */
async function withUpdate(installer, exercise) {
  const child = spawn(installer, ['--updated', '--force-run'], { stdio: 'ignore' });
  let failure;
  child.once('error', (error) => {
    failure = error;
  });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  async function until(label, probe, timeout = 120_000, interval = 200) {
    console.log(`installer pid=${child.pid}: waiting for ${label}`);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      const result = probe();
      if (result) return result;
      if (exited() && child.exitCode !== 0) throw new Error(`installer exited before ${label}`);
      await sleep(interval);
    }
    throw new Error(`timeout (${timeout}ms) waiting for ${label}`);
  }
  try {
    const expectedCode = await exercise({ child, until });
    await until('installer exit', exited, 30_000);
    if (expectedCode !== null) assert.equal(child.exitCode, expectedCode);
  } catch (error) {
    console.error(
      JSON.stringify({
        pid: child.pid,
        code: child.exitCode,
        signal: child.signalCode,
        windows: describeWindows(child.pid),
        children: listProcesses().filter((p) => p.parent === child.pid),
        stages: stages(),
      })
    );
    throw error;
  } finally {
    if (child.pid && !exited()) {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { timeout: 10_000 });
      if (!exited()) child.kill();
      await waitFor('terminated installer', exited, 10_000);
    }
    killApp();
  }
}

const appWindowVisible = () =>
  hasVisibleWindow(
    new Set(listProcesses().flatMap(({ pid, name }) => (name === 'EnsoCode.exe' ? [pid] : []))),
    300
  );

async function finishUpdate(beforeWindow) {
  await withUpdate(after, async (update) => {
    await beforeWindow?.(update);
    await update.until('new window', appWindowVisible);
    return 0;
  });
  await sleep(1000);
  assertInstalled(after);
}

function assertUninstalled() {
  assert.ok(!existsSync(INSTALL_DIR));
  assert.deepEqual(installedProducts(), []);
  assert.deepEqual(userPath(), { value: expectedPath, kind: 'ExpandString' });
  for (const key of SHELL_KEYS) assert.equal(registryDefault(key), null);
  assertPreserved();
  assertService(false);
}

for (const dir of neighbors) {
  mkdirSync(parent, { recursive: true });
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'mine.txt'), 'mine');
}
expectedStages = stages();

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
  assertUninstalled();
});

await test('first install refuses a non-empty directory without touching its files', async () => {
  mkdirSync(INSTALL_DIR);
  const sentinel = path.join(INSTALL_DIR, 'mine.txt');
  writeFileSync(sentinel, 'mine', { flag: 'wx' });
  assert.equal(await run(after, ['/S']), 2);
  assert.deepEqual(readdirSync(INSTALL_DIR), ['mine.txt']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'mine');
  unlinkSync(sentinel);
  rmdirSync(INSTALL_DIR);
  assertUninstalled();
});

await test('first install deduplicates existing PATH entries', async () => {
  setUserPath(`${PATH_ENTRY};${expectedPath};"${PATH_ENTRY.toUpperCase()}\\"`);
  await installSilently(after);
  assertInstalled(after);
  await uninstallSilently();
  assertUninstalled();
});

const archive = path.join(INSTALL_DIR, 'resources', 'app.asar');
async function cancelLockedUpdate(installer) {
  const files = listFiles(INSTALL_DIR);
  const release = lockFile(archive);
  try {
    await withUpdate(installer, async ({ child, until }) => {
      const cancel = await until('retry/cancel dialog', () =>
        dialogButton(child.pid, BUTTON.cancel)
      );
      console.log('before cancel', JSON.stringify(describeWindows(child.pid)));
      cancel();
      for (const ms of [500, 1500, 4000]) {
        await sleep(ms);
        console.log(`after cancel ${ms}ms`, JSON.stringify(describeWindows(child.pid)));
      }
      const ok = await until('failure dialog', () => dialogButton(child.pid, BUTTON.ok), 30_000);
      ok();
      return 2;
    });
  } finally {
    release();
  }
  assert.deepEqual(listFiles(INSTALL_DIR), files);
  assertPreserved();
}

await test('a locked file: cancelling the baseline installer restores its files', async () => {
  await installSilently(before);
  assertInstalled(before);
  await cancelLockedUpdate(before);
  // 旧卸载器在尝试移动文件前已删除 PATH 和右键菜单。后续更新必须补回两项。
  assertAppRuns();
  assert.equal(installedVersion(), versionOf(before));
});

await test('update from the version before this change', async () => {
  await finishUpdate();
  assertInheritedPermissions();
});

const lockScreenExe = path.join(
  INSTALL_DIR,
  'resources',
  'win-lock-service',
  'enso-lock-screen.exe'
);

await test('update keeps the lock screen service and deduplicates PATH', async () => {
  const sha256 = createHash('sha256').update(readFileSync(lockScreenExe)).digest('hex');
  execFileSync(lockScreenExe, ['setup-install', sha256, APP_EXE], {
    stdio: 'inherit',
    timeout: 60_000,
  });
  assertService(true);
  setUserPath(`${PATH_ENTRY};${expectedPath};${PATH_ENTRY.toUpperCase()}`);
  await finishUpdate();
  assertService(true);
});

await test('update stops a program that keeps running from the install directory and restores a missing PATH entry', async () => {
  expectedPath = LONG_PATH;
  setUserPath(expectedPath);
  const stuck = spawn(APP_EXE, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  await once(stuck, 'spawn');
  try {
    await finishUpdate(async ({ until }) => {
      await until('stuck process exit', () => stuck.exitCode !== null || stuck.signalCode !== null);
    });
  } finally {
    if (stuck.exitCode === null && stuck.signalCode === null) stuck.kill();
  }
});

await test('a locked file: cancelling preserves files, registry and service', async () => {
  await cancelLockedUpdate(after);
  assertInstalled(after);
  assertService(true);
});

await test('a locked file: retrying after it is released finishes the update', async () => {
  await finishUpdate(async ({ child, until }) => {
    const release = lockFile(archive);
    let retry;
    try {
      retry = await until('retry dialog', () => dialogButton(child.pid, BUTTON.retry));
    } finally {
      release();
    }
    retry();
  });
});

await test('killed while unpacking: the old version still works and the next update succeeds', async () => {
  const files = listFiles(INSTALL_DIR);
  let interrupted;
  await withUpdate(after, async ({ child, until }) => {
    interrupted = await until(
      'unpacking',
      () =>
        stages().find(
          (name) =>
            !expectedStages.includes(name) && readdirSync(path.join(parent, name)).length > 0
        ),
      60_000,
      10
    );
    assert.match(interrupted, /^enso-code\.new-\{[0-9a-f-]{36}\}$/i);
    assert.ok(child.kill());
    return null;
  });
  // 强制终止没有执行清理。下次更新不能按前缀删除遗留目录或其他用户文件。
  expectedStages = [...expectedStages, interrupted].sort();
  assert.deepEqual(listFiles(INSTALL_DIR), files);
  assertInstalled(after);
  assertService(true);
  await finishUpdate();
  assertService(true);
});

await test('uninstall by hand also removes the lock screen service', async () => {
  await uninstallSilently();
  assertUninstalled();
});
