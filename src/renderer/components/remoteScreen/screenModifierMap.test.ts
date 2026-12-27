import { describe, expect, it } from 'vitest';
import { remapKeyboardModifiers } from './screenModifierMap';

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
});
