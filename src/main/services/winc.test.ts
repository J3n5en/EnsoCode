import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveWincExecutable } from './winc';

let root = '';
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'enso-winc-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function executable(file: string, mode = 0o755) {
  writeFileSync(file, '');
  if (process.platform !== 'win32') chmodSync(file, mode);
  return file;
}

describe('resolveWincExecutable', () => {
  it('macOS / Linux 按 PATH 查找可执行的 winc', () => {
    const dir = path.join(root, 'bin');
    mkdirSync(dir);
    const target = executable(path.join(dir, 'winc'));
    expect(resolveWincExecutable({ platform: 'linux', env: { PATH: `/missing:${dir}` } })).toEqual({
      ok: true,
      executable: target,
    });
    expect(resolveWincExecutable({ platform: 'darwin', env: { PATH: dir } })).toEqual({
      ok: true,
      executable: target,
    });
  });

  it('Linux 忽略不可执行文件和目录', () => {
    const dir = path.join(root, 'bin');
    mkdirSync(dir);
    executable(path.join(dir, 'winc'), 0o644);
    expect(resolveWincExecutable({ platform: 'linux', env: { PATH: dir } })).toEqual({
      ok: false,
      error: 'winc-not-found',
    });
  });

  it('Windows 默认查找 winc.exe 并支持 PATH / Path', () => {
    const dir = path.join(root, 'win bin');
    mkdirSync(dir);
    const target = executable(path.join(dir, 'winc.exe'));
    expect(resolveWincExecutable({ platform: 'win32', env: { PATH: dir } })).toEqual({
      ok: true,
      executable: target,
    });
    expect(resolveWincExecutable({ platform: 'win32', env: { Path: dir } })).toEqual({
      ok: true,
      executable: target,
    });
  });

  it('portable ZIP 可填带空格的绝对路径，缺文件或不可执行给出明确错误', () => {
    const portableDir = path.join(root, 'Winc Portable');
    mkdirSync(portableDir);
    const portable = executable(path.join(portableDir, 'winc.exe'));
    expect(resolveWincExecutable({ platform: 'win32', configured: portable })).toEqual({
      ok: true,
      executable: portable,
    });
    expect(
      resolveWincExecutable({
        platform: 'win32',
        configured: path.join(portableDir, 'missing.exe'),
      })
    ).toEqual({ ok: false, error: 'winc-not-found' });
    expect(
      resolveWincExecutable({ platform: 'win32', configured: executable(path.join(root, 'winc')) })
    ).toEqual({ ok: false, error: 'winc-not-executable' });
    const noExec = path.join(root, 'winc-noexec');
    writeFileSync(noExec, '');
    expect(resolveWincExecutable({ platform: 'linux', configured: noExec })).toEqual({
      ok: false,
      error: 'winc-not-executable',
    });
    const posixPortable = executable(path.join(root, 'Winc Portable', 'winc'));
    expect(resolveWincExecutable({ platform: 'darwin', configured: posixPortable })).toEqual({
      ok: true,
      executable: posixPortable,
    });
  });

  it('PATH 中没有 winc 时返回 not-found', () => {
    expect(
      resolveWincExecutable({ platform: 'linux', env: { PATH: path.join(root, 'empty') } })
    ).toEqual({ ok: false, error: 'winc-not-found' });
  });
});
