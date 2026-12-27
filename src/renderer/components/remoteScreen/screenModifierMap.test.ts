import type { RemoteScreenModifier } from '@shared/computer/remoteScreen';
import { describe, expect, it } from 'vitest';
import { remapKeyboardModifiers, systemKeyboardLockCodes } from './screenModifierMap';

function smart(
  mods: RemoteScreenModifier[],
  key: string,
  localPlatform: 'darwin' | 'win32' | 'other',
  remotePlatform: string
): RemoteScreenModifier[] {
  return remapKeyboardModifiers(mods, key, { mode: 'smart', localPlatform, remotePlatform });
}

describe('screenModifierMap', () => {
  it('passes modifiers through untouched in direct mode or same-platform smart mode', () => {
    expect(
      remapKeyboardModifiers(['cmd'], 'c', {
        mode: 'direct',
        localPlatform: 'darwin',
        remotePlatform: 'win32',
      })
    ).toEqual(['cmd']);
    expect(
      remapKeyboardModifiers(['cmd'], 'c', {
        mode: 'smart',
        localPlatform: 'darwin',
        remotePlatform: 'darwin',
      })
    ).toEqual(['cmd']);
  });

  it('swaps cmd and ctrl globally in swap mode', () => {
    expect(
      remapKeyboardModifiers(['cmd', 'shift'], 'p', {
        mode: 'swap',
        localPlatform: 'darwin',
        remotePlatform: 'darwin',
      })
    ).toEqual(['ctrl', 'shift']);
    expect(
      remapKeyboardModifiers(['ctrl'], 'c', {
        mode: 'swap',
        localPlatform: 'darwin',
        remotePlatform: 'win32',
      })
    ).toEqual(['cmd']);
  });

  it('remaps common edit shortcuts across Mac <-> Windows in smart mode while keeping Ctrl+C interrupt', () => {
    expect(
      remapKeyboardModifiers(['cmd'], 'c', {
        mode: 'smart',
        localPlatform: 'darwin',
        remotePlatform: 'win32',
      })
    ).toEqual(['ctrl']);
    // Mac 控 Windows 时物理 Ctrl+C 保留给终端中断
    expect(
      remapKeyboardModifiers(['ctrl'], 'c', {
        mode: 'smart',
        localPlatform: 'darwin',
        remotePlatform: 'win32',
      })
    ).toEqual(['ctrl']);
    // Windows 控 Mac 时 Ctrl+V 映为 Cmd+V
    expect(
      remapKeyboardModifiers(['ctrl'], 'v', {
        mode: 'smart',
        localPlatform: 'win32',
        remotePlatform: 'darwin',
      })
    ).toEqual(['cmd']);
  });

  it('maps every platform pair the way that pair expects', () => {
    // Mac 控 Windows：Cmd 组合变 Ctrl，Shift 跟着走，非编辑键不动
    expect(smart(['cmd'], 'c', 'darwin', 'win32')).toEqual(['ctrl']);
    expect(smart(['cmd', 'shift'], 'z', 'darwin', 'win32')).toEqual(['ctrl', 'shift']);
    expect(smart(['cmd', 'alt'], 'i', 'darwin', 'win32')).toEqual(['ctrl', 'alt']);
    expect(smart(['cmd'], 'q', 'darwin', 'win32')).toEqual(['cmd']);
    // Mac 控 Windows：物理 Ctrl 是终端/emacs 组合，原样保留
    expect(smart(['ctrl'], 'c', 'darwin', 'win32')).toEqual(['ctrl']);
    expect(smart(['ctrl'], 'a', 'darwin', 'win32')).toEqual(['ctrl']);

    // Windows 控 Mac：Ctrl 组合变 Cmd，Shift/Alt 不动，非编辑键不动
    expect(smart(['ctrl'], 'v', 'win32', 'darwin')).toEqual(['cmd']);
    expect(smart(['ctrl', 'shift'], 'z', 'win32', 'darwin')).toEqual(['cmd', 'shift']);
    expect(smart(['ctrl', 'alt'], 'i', 'win32', 'darwin')).toEqual(['cmd', 'alt']);
    expect(smart(['ctrl'], 'Tab', 'win32', 'darwin')).toEqual(['ctrl']);

    // Mac 控 Linux / Linux 控 Mac：与 Windows 同规则
    expect(smart(['cmd'], 'c', 'darwin', 'linux')).toEqual(['ctrl']);
    expect(smart(['ctrl'], 'c', 'other', 'darwin')).toEqual(['cmd']);

    // 同平台不动；远端平台未知时也不猜
    expect(smart(['cmd'], 'c', 'darwin', 'darwin')).toEqual(['cmd']);
    expect(smart(['ctrl'], 'c', 'win32', 'win32')).toEqual(['ctrl']);
    expect(smart(['cmd'], 'c', 'darwin', '')).toEqual(['cmd']);
  });

  it('leaves shortcuts without cmd or ctrl alone, including plain typing', () => {
    expect(smart([], 'c', 'darwin', 'win32')).toEqual([]);
    expect(smart(['shift'], 'Tab', 'darwin', 'win32')).toEqual(['shift']);
    expect(smart(['alt'], 'F4', 'win32', 'darwin')).toEqual(['alt']);
    // Cmd 与 Ctrl 同时按住时不猜方向
    expect(smart(['cmd', 'ctrl'], 'c', 'darwin', 'win32')).toEqual(['cmd', 'ctrl']);
  });

  it('keeps Escape in every fullscreen lock so Esc still reaches the remote', () => {
    expect(systemKeyboardLockCodes(false)).toEqual(['Escape']);
    const full = systemKeyboardLockCodes(true);
    expect(full).toContain('Escape');
    expect(full).toEqual(
      expect.arrayContaining(['Tab', 'MetaLeft', 'AltLeft', 'KeyW', 'KeyT', 'KeyN', 'KeyR'])
    );
    // 每次都给新数组，调用方改不坏共享常量
    expect(systemKeyboardLockCodes(true)).not.toBe(full);
  });
});
