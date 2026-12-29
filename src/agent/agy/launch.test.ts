import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agyBinaryNotFoundError,
  agyChildEnv,
  agyCommandArgs,
  agyOnPath,
  detectNativeBinaryFormat,
  inspectAgyExecutable,
  isIdeLauncherScript,
  locateAgyBinary,
  resolveAgyBinary,
} from './launch';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-launch-'));
  dirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, data: Uint8Array | string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, data);
  chmodSync(filePath, 0o755);
}

const MACH_O_64_LE = Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const MACH_O_64_BE = Uint8Array.from([0xfe, 0xed, 0xfa, 0xcf, 0x00, 0x00, 0x00, 0x00]);
const MACH_O_32_LE = Uint8Array.from([0xce, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]);
const MACH_O_32_BE = Uint8Array.from([0xfe, 0xed, 0xfa, 0xce, 0x00, 0x00, 0x00, 0x00]);
const FAT_MACH_O_BE = Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]);
const FAT_MACH_O_64_LE = Uint8Array.from([0xbf, 0xba, 0xfe, 0xca, 0x00, 0x00, 0x00, 0x02]);
const ELF_BIN = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const PE_MZ_BIN = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

const MAC_IDE_SHIM = `#!/usr/bin/env bash
CONTENTS="/Applications/Antigravity.app/Contents"
ELECTRON="$CONTENTS/MacOS/Electron"
CLI="$CONTENTS/Resources/app/out/cli.js"
ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" "$@"
`;

const WIN_IDE_SHIM = `@echo off
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\\Antigravity.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*
`;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('agy launch', () => {
  it('uses the spec args and does not override a user auto-update setting', () => {
    expect(agyCommandArgs(false)).toEqual(['acp', '--disable-telemetry']);
    expect(agyCommandArgs(true)).toEqual([
      'acp',
      '--disable-telemetry',
      '--dangerously-skip-permissions',
    ]);
    expect(
      agyCommandArgs(false, {
        disableDefaultCustomizations: true,
        geminiDir: '/tmp/enso-agy',
      })
    ).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--gemini-dir=/tmp/enso-agy',
    ]);
    expect(agyChildEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: 'false', PATH: '/bin' })).toMatchObject({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '95%',
    });
    expect(agyChildEnv({ agy_cli_auto_compact_override: '80%', PATH: '/bin' })).not.toHaveProperty(
      'AGY_CLI_AUTO_COMPACT_OVERRIDE'
    );
    expect(agyChildEnv({ PATH: '/bin' }).AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
  });

  // `agy acp --agent <x>` 让 agy 把请求记成 custom_agent（调研称按 4× 计配额）。会话和探测都只从这里取参数。
  it('never selects a custom agent', () => {
    for (const skip of [false, true]) {
      expect(
        agyCommandArgs(skip).some((arg) => arg === '--agent' || arg.startsWith('--agent='))
      ).toBe(false);
    }
  });

  it('prefers a configured binary, then PATH, then ~/.local/bin/agy', () => {
    const exists = (target: string) =>
      target === '/opt/agy' || target === '/usr/bin/agy' || target === '/home/u/.local/bin/agy';
    expect(resolveAgyBinary({ configured: '/opt/agy', exists })).toBe('/opt/agy');
    expect(resolveAgyBinary({ configured: '/missing', pathHit: '/usr/bin/agy', exists })).toBe(
      '/usr/bin/agy'
    );
    expect(resolveAgyBinary({ home: '/home/u', exists })).toBe('/home/u/.local/bin/agy');
    expect(resolveAgyBinary({ home: '/home/u', exists: () => false })).toBeUndefined();
  });

  it('detects Mach-O, Fat Mach-O, ELF, and PE/MZ magic bytes and rejects scripts', () => {
    expect(detectNativeBinaryFormat(MACH_O_64_LE)).toBe('mach-o');
    expect(detectNativeBinaryFormat(MACH_O_64_BE)).toBe('mach-o');
    expect(detectNativeBinaryFormat(MACH_O_32_LE)).toBe('mach-o');
    expect(detectNativeBinaryFormat(MACH_O_32_BE)).toBe('mach-o');
    expect(detectNativeBinaryFormat(FAT_MACH_O_BE)).toBe('fat-mach-o');
    expect(detectNativeBinaryFormat(FAT_MACH_O_64_LE)).toBe('fat-mach-o');
    expect(detectNativeBinaryFormat(ELF_BIN)).toBe('elf');
    expect(detectNativeBinaryFormat(PE_MZ_BIN)).toBe('pe');
    expect(detectNativeBinaryFormat(Buffer.from(MAC_IDE_SHIM, 'utf8'))).toBeUndefined();
    expect(detectNativeBinaryFormat(Buffer.from('#!/bin/sh\necho hi\n', 'utf8'))).toBeUndefined();
  });

  it('identifies IDE launcher scripts across macOS, Linux, and Windows patterns', () => {
    expect(isIdeLauncherScript(MAC_IDE_SHIM)).toBe(true);
    expect(isIdeLauncherScript(WIN_IDE_SHIM)).toBe(true);
    expect(isIdeLauncherScript('#!/bin/sh\nopen -a "/Applications/Antigravity.app" "$@"\n')).toBe(
      true
    );
    expect(
      isIdeLauncherScript(
        '#!/bin/sh\nexec "$0"\n',
        '/Applications/Antigravity.app/Contents/Resources/app/bin/agy'
      )
    ).toBe(true);
    expect(isIdeLauncherScript('#!/bin/sh\nexec /opt/agy/bin/agy "$@"\n')).toBe(false);
  });

  it('accepts native binaries and native wrappers while rejecting IDE shims and unknown scripts', () => {
    const dir = tempDir();
    const machoPath = path.join(dir, 'agy-macho');
    const elfPath = path.join(dir, 'agy-elf');
    const pePath = path.join(dir, 'agy.exe');
    const ideShimPath = path.join(dir, 'agy-ide-shim');
    const bundleShimPath = path.join(
      dir,
      'Antigravity.app',
      'Contents',
      'Resources',
      'app',
      'bin',
      'agy'
    );
    const symlinkToBundle = path.join(dir, 'agy-symlink-shim');
    const wrapperToNative = path.join(dir, 'agy-wrapper-native');
    const wrapperToShim = path.join(dir, 'agy-wrapper-shim');
    const unknownScript = path.join(dir, 'agy-unknown-script');

    writeExecutable(machoPath, MACH_O_64_LE);
    writeExecutable(elfPath, ELF_BIN);
    writeExecutable(pePath, PE_MZ_BIN);
    writeExecutable(ideShimPath, MAC_IDE_SHIM);
    writeExecutable(bundleShimPath, '#!/bin/sh\nexec ./launcher "$@"\n');
    symlinkSync(bundleShimPath, symlinkToBundle);
    writeExecutable(wrapperToNative, `#!/bin/sh\nexec "${machoPath}" "$@"\n`);
    writeExecutable(wrapperToShim, `#!/bin/sh\nexec "${ideShimPath}" "$@"\n`);
    writeExecutable(unknownScript, '#!/bin/sh\necho "not a real cli"\n');

    expect(inspectAgyExecutable(machoPath)).toMatchObject({
      ok: true,
      kind: 'native',
      format: 'mach-o',
    });
    expect(inspectAgyExecutable(elfPath)).toMatchObject({
      ok: true,
      kind: 'native',
      format: 'elf',
    });
    expect(inspectAgyExecutable(pePath)).toMatchObject({ ok: true, kind: 'native', format: 'pe' });
    expect(inspectAgyExecutable(wrapperToNative)).toMatchObject({
      ok: true,
      kind: 'wrapper',
      format: 'mach-o',
    });

    expect(inspectAgyExecutable(ideShimPath)).toMatchObject({ ok: false, reason: 'ide-shim' });
    expect(inspectAgyExecutable(symlinkToBundle)).toMatchObject({ ok: false, reason: 'ide-shim' });
    expect(inspectAgyExecutable(wrapperToShim)).toMatchObject({ ok: false, reason: 'ide-shim' });
    expect(inspectAgyExecutable(unknownScript)).toMatchObject({ ok: false, reason: 'not-native' });
  });

  it('skips IDE shell shims on PATH in favor of a later native binary', () => {
    const dir = tempDir();
    const shimDir = path.join(dir, 'shim-bin');
    const nativeDir = path.join(dir, 'native-bin');
    const shimPath = path.join(shimDir, 'agy');
    const nativePath = path.join(nativeDir, 'agy');

    writeExecutable(shimPath, MAC_IDE_SHIM);
    writeExecutable(nativePath, MACH_O_64_LE);

    const found = agyOnPath({ PATH: `${shimDir}:${nativeDir}` }, 'darwin');
    expect(found).toBe(nativePath);

    // Windows PATH skips agy.cmd IDE shim and finds agy.exe PE binary
    const winShimDir = path.join(dir, 'win-shim');
    const winNativeDir = path.join(dir, 'win-native');
    writeExecutable(path.join(winShimDir, 'agy.cmd'), WIN_IDE_SHIM);
    writeExecutable(path.join(winNativeDir, 'agy.exe'), PE_MZ_BIN);
    expect(agyOnPath({ PATH: `${winShimDir};${winNativeDir}` }, 'win32')).toBe(
      path.join(winNativeDir, 'agy.exe')
    );
  });

  it('用户自己的启动脚本（设代理后再 exec、node 启动器）不是 IDE 壳，照常可用', () => {
    const dir = tempDir();
    const home = path.join(dir, 'home');
    const proxyWrapper = path.join(dir, 'bin', 'agy');
    const nodeLauncher = path.join(dir, 'npm', 'agy');
    writeExecutable(
      proxyWrapper,
      '#!/bin/bash\nexport HTTPS_PROXY=http://127.0.0.1:7890\nexec "$HOME/tools/agy" "$@"\n'
    );
    writeExecutable(nodeLauncher, "#!/usr/bin/env node\nrequire('./native.js').run();\n");

    for (const script of [proxyWrapper, nodeLauncher]) {
      expect(
        locateAgyBinary({ configured: script, env: { PATH: '' }, home, exists: existsSync })
      ).toMatchObject({ ok: true, path: script });
      expect(agyOnPath({ PATH: path.dirname(script) }, 'darwin')).toBe(script);
      expect(
        locateAgyBinary({
          env: { PATH: path.dirname(script) },
          platform: 'darwin',
          home,
          exists: existsSync,
        })
      ).toMatchObject({ ok: true, path: script });
    }
  });

  it('Windows 启动不了 #! 脚本：npm 的无扩展名 shim 不挡住后面的 agy.exe', () => {
    const dir = tempDir();
    const home = path.join(dir, 'home');
    const exe = path.join(home, '.local', 'bin', 'agy.exe');
    const npmDir = path.join(dir, 'npm');
    writeExecutable(path.join(npmDir, 'agy'), '#!/bin/sh\nexec node "$basedir/cli.js" "$@"\n');
    writeExecutable(exe, PE_MZ_BIN);
    expect(agyOnPath({ PATH: npmDir }, 'win32')).toBeUndefined();
    expect(
      locateAgyBinary({ env: { PATH: npmDir }, platform: 'win32', home, exists: existsSync })
    ).toMatchObject({ ok: true, path: exe });
  });

  it('falls back to ~/.local/bin/agy when PATH only has an IDE shim, and reports actionable error if only a shim exists', () => {
    const dir = tempDir();
    const shimDir = path.join(dir, 'shim-bin');
    const homeDir = path.join(dir, 'home');
    const shimPath = path.join(shimDir, 'agy');
    const homeNative = path.join(homeDir, '.local', 'bin', 'agy');

    writeExecutable(shimPath, MAC_IDE_SHIM);

    // Only IDE shim exists -> ide-shim-only with actionable error message
    const shimOnly = locateAgyBinary({
      env: { PATH: shimDir },
      platform: 'darwin',
      home: homeDir,
      exists: existsSync,
    });
    expect(shimOnly).toEqual({
      ok: false,
      reason: 'ide-shim-only',
      rejectedShims: [shimPath],
    });
    if (!shimOnly.ok) {
      const message = agyBinaryNotFoundError(shimOnly);
      expect(message).toContain('IDE launcher shell shim');
      expect(message).toContain(shimPath);
      expect(message).toContain('~/.local/bin/agy');
    }

    // Adding native binary at ~/.local/bin/agy resolves cleanly even with shim earlier on PATH
    writeExecutable(homeNative, ELF_BIN);
    const resolved = locateAgyBinary({
      env: { PATH: shimDir },
      platform: 'darwin',
      home: homeDir,
      exists: existsSync,
    });
    expect(resolved).toEqual({ ok: true, path: homeNative, format: 'elf' });
    expect(
      resolveAgyBinary({
        pathHit: agyOnPath({ PATH: shimDir }, 'darwin'),
        home: homeDir,
        exists: existsSync,
      })
    ).toBe(homeNative);
  });
});
