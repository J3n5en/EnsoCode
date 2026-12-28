/**
 * 真的装、更新、卸载 EnsoCode，核对结果。会改系统，只在 CI 的一次性 Windows 上跑：
 *   node scripts/win-update/check.mjs <改前的安装包> <改后的安装包> <per-machine 安装包>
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
  rmSync,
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
  preextract,
  readStageRecord,
  run,
  STAGE_RECORD,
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

const [before, after, perMachine] = process.argv.slice(2).map((file) => path.resolve(file));
const parent = path.dirname(INSTALL_DIR);
const STAGED_PREFIX = `${path.basename(INSTALL_DIR)}.staged-`;
const neighbors = [
  `${INSTALL_DIR}.new`,
  `${INSTALL_DIR}.new-{12345678-1234-1234-1234-123456789abc}`,
  // 名字和预解压暂存目录一模一样，但没有任何记录指名它：安装器绝不能碰
  `${INSTALL_DIR}.staged-{deadbeef-dead-beef-dead-beefdeadbeef}`,
];
const stages = () =>
  readdirSync(parent)
    .filter((name) => name.startsWith(`${path.basename(INSTALL_DIR)}.new-`))
    .sort();
const staged = () =>
  readdirSync(parent)
    .filter((name) => name.startsWith(STAGED_PREFIX))
    .sort();
let expectedStages;
let expectedStaged;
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
      "ConvertTo-Json -Compress @(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* | Where-Object DisplayName -like 'EnsoCode*' | Select-Object DisplayVersion, UninstallString, EstimatedSize)"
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

/** 安装目录里文件字节数合计（KB） */
const installedKb = () =>
  readdirSync(INSTALL_DIR, { recursive: true })
    .map((name) => statSync(path.join(INSTALL_DIR, name)))
    .filter((stat) => stat.isFile())
    .reduce((sum, stat) => sum + stat.size, 0) / 1024;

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
  assert.deepEqual(staged(), expectedStaged);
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
  // EstimatedSize 由安装器的编译期常量算出；偏太多说明「设置 → 应用」里的体积不对
  const onDiskKb = installedKb();
  assert.ok(
    Math.abs(products[0].EstimatedSize - onDiskKb) / onDiskKb < 0.1,
    `EstimatedSize ${products[0].EstimatedSize} KB vs ${onDiskKb.toFixed(0)} KB on disk`
  );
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
expectedStaged = staged();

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
      cancel();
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

// 外部残留进程（如独立插件进程 browse.exe）的 exe 不在 $INSTDIR 内、查杀不会动它，
// 但若它继承了 $INSTDIR 或空子目录作为 cwd，旧卸载器 RMDir 会留空目录，更新仍必须经 CopyFiles 兜底完成。
for (const [label, heldDir] of [
  ['install directory', INSTALL_DIR],
  ['install subdirectory', path.join(INSTALL_DIR, 'resources')],
]) {
  await test(`update succeeds when an external process holds ${label} as its cwd`, async () => {
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: heldDir,
      stdio: 'ignore',
    });
    await once(holder, 'spawn');
    try {
      await finishUpdate();
      assertService(true);
      assert.equal(holder.exitCode, null);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await waitFor(
        'cwd holder exit',
        () => holder.exitCode !== null || holder.signalCode !== null,
        10_000
      );
    }
  });
}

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

/**
 * 让安装器必须走回退路径：既不能认领，也不能删掉预解压留下的目录。
 * 断言完把这些目录清掉 —— 它们都是本用例自己造的，留着会把 CI 的盘吃满。
 */
function dropStaged() {
  if (existsSync(STAGE_RECORD)) unlinkSync(STAGE_RECORD);
  for (const name of staged()) {
    if (neighbors.some((dir) => path.basename(dir) === name)) continue;
    rmSync(path.join(parent, name), { recursive: true, force: true, maxRetries: 5 });
  }
  expectedStaged = staged();
}

async function expectFallback(tamper) {
  assert.equal(await preextract(after), 0);
  const record = readStageRecord();
  assert.ok(record, 'pre-extraction wrote no record');
  tamper(record);
  expectedStaged = staged();
  await finishUpdate();
  assert.deepEqual(staged(), expectedStaged);
}

await test('a background pre-extraction is adopted on restart and the record is cleaned up', async () => {
  assert.equal(await preextract(after), 0);
  const record = readStageRecord();
  assert.ok(record, 'pre-extraction wrote no record');
  assert.equal(record.version, versionOf(after));
  assert.equal(record.arch, '64');
  assert.ok(record.bytes > 0 && record.files > 0, JSON.stringify(record));
  // 时间戳来自 FILETIME 换算，跑偏一天以上说明这段算错了
  assert.ok(
    Math.abs(record.completedAt - Date.now() / 1000) < 86_400,
    `completedAt ${record.completedAt}`
  );
  assert.equal(path.dirname(record.dir), parent);
  assert.match(path.basename(record.dir), /^enso-code\.staged-\{[0-9a-f-]{36}\}$/i);
  assert.deepEqual(staged(), [path.basename(record.dir), ...expectedStaged].sort());

  // 认领会把目录改名就位：目录消失、记录消失，才算真的没走解压
  expectedStaged = expectedStaged.filter((name) => name !== path.basename(record.dir));
  await finishUpdate();
  assert.equal(existsSync(STAGE_RECORD), false);
  assert.deepEqual(staged(), expectedStaged);
});

await test('a truncated pre-extraction is neither adopted nor deleted', async () => {
  let asar;
  await expectFallback((record) => {
    asar = path.join(record.dir, 'resources', 'app.asar');
    assert.ok(existsSync(asar), 'the staged payload is missing a sentinel');
    writeFileSync(asar, 'truncated');
  });
  // 认领一定要先做全量复验，否则截断的产物会被当成好的一起动过去
  assert.equal(readFileSync(asar, 'utf8'), 'truncated');
  dropStaged();
});

await test('a pre-extraction without a record falls back to the normal extraction path', async () => {
  await expectFallback(() => unlinkSync(STAGE_RECORD));
  dropStaged();
});

await test('a record for another version is ignored', async () => {
  await expectFallback(() => {
    const text = readFileSync(STAGE_RECORD, 'utf8');
    const line = `"version": "${versionOf(after)}"`;
    assert.ok(text.includes(line), text);
    writeFileSync(STAGE_RECORD, text.replace(line, '"version": "1.0.0"'));
  });
  dropStaged();
});

await test('a record naming another volume or a missing directory is ignored', async () => {
  await expectFallback((record) => {
    const text = readFileSync(STAGE_RECORD, 'utf8');
    const line = text.split('\r\n').find((item) => item.startsWith('  "dir": '));
    assert.ok(line, text);
    const other = 'D:\\nowhere\\enso-code.staged-{11111111-2222-3333-4444-555555555555}';
    writeFileSync(STAGE_RECORD, text.replace(line, `  "dir": "${other.replaceAll('\\', '\\\\')}"`));
    assert.ok(existsSync(record.dir), 'the real staging directory must stay untouched');
  });
  dropStaged();
});

await test('killing a pre-extraction leaves nothing to adopt and nothing to delete', async () => {
  const child = spawn(after, ['--enso-preextract', '/S'], { stdio: 'ignore' });
  const interrupted = await waitFor(
    'staging directory',
    () =>
      staged().find(
        (name) => !expectedStaged.includes(name) && readdirSync(path.join(parent, name)).length > 0
      ),
    120_000,
    10
  );
  spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { timeout: 20_000 });
  await waitFor(
    'pre-extraction exit',
    () => child.exitCode !== null || child.signalCode !== null,
    60_000
  );
  // 强制终止没有写记录，旧版还能跑
  assert.equal(existsSync(STAGE_RECORD), false);
  assertAppRuns();

  expectedStaged = [...expectedStaged, interrupted].sort();
  await finishUpdate();
  assert.deepEqual(staged(), expectedStaged);
  dropStaged();
});

await test('pre-extraction refuses a per-machine installation', async () => {
  assert.ok(perMachine, 'pass the per-machine installer as the third argument');
  const installed = staged();
  assert.equal(await run(perMachine, ['--enso-preextract', '/S']), 3);
  assert.equal(existsSync(STAGE_RECORD), false);
  assert.deepEqual(staged(), installed);
  // 已安装的 per-user 版本一个字没动
  assertInstalled(after);
});

await test('a restart-to-update is not aborted by a pre-extraction still running', async () => {
  const child = spawn(after, ['--enso-preextract', '/S'], { stdio: 'ignore' });
  let interrupted;
  try {
    interrupted = await waitFor(
      'staging directory',
      () =>
        staged().find(
          (name) =>
            !expectedStaged.includes(name) && readdirSync(path.join(parent, name)).length > 0
        ),
      120_000,
      10
    );
    assert.equal(child.exitCode, null, 'pre-extraction finished before the update started');
    // 预解压正跑着，正式安装器必须能起来装完，而不是被单实例互斥 Abort
    await withUpdate(after, async ({ until }) => {
      await until('new window', appWindowVisible);
      return 0;
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { timeout: 20_000 });
    }
    await waitFor(
      'pre-extraction exit',
      () => child.exitCode !== null || child.signalCode !== null,
      60_000
    );
  }
  // 预解压可能在这期间跑完、被认领走，也可能还留着目录：两种都行，这条用例只证明
  // 正式安装器没有被单实例互斥 Abort，而且装完是对的。
  assert.ok(interrupted);
  expectedStaged = staged();
  assertInstalled(after);
  assertService(true);
  dropStaged();
});

await test('uninstall by hand also removes the lock screen service', async () => {
  await uninstallSilently();
  assertUninstalled();
});
