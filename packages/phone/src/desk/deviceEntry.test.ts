// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnState } from '../client';
import { bindDeviceEntry, deviceEntrySpot, renderDeviceEntry } from './deviceEntry';

const DESK_HTML = readFileSync(path.resolve(import.meta.dirname, '../../desk.html'), 'utf8');

function mountShell(): void {
  document.body.innerHTML = new DOMParser().parseFromString(DESK_HTML, 'text/html').body.innerHTML;
}

const visible = () =>
  [...document.querySelectorAll<HTMLButtonElement>('button')]
    .filter((b) => !b.hidden)
    .map((b) => b.parentElement?.id);

afterEach(() => document.body.replaceChildren());

describe('deviceEntrySpot', () => {
  const base = { stopped: false, canOpen: true, splash: false, covered: false };

  it('桌面不在线、断网、连接中、配对失效、被顶替时界面上都有入口', () => {
    const away: ConnState[] = ['host-offline', 'offline', 'connecting', 'unauthorized', 'replaced'];
    for (const state of away) {
      expect(deviceEntrySpot({ ...base, state })).toBe('status');
      expect(deviceEntrySpot({ ...base, state, splash: true })).toBe('splash');
    }
  });

  it('在线且界面已揭开时交给 renderer 侧栏，不再叠入口', () => {
    expect(deviceEntrySpot({ ...base, state: 'online' })).toBeNull();
  });

  it('在线但还停在启动画面（等桌面响应、下载新构建）时仍给入口', () => {
    expect(deviceEntrySpot({ ...base, state: 'online', splash: true })).toBe('splash');
  });

  it('在线但上次的快照还盖着 renderer 时，状态胶囊里给入口', () => {
    expect(deviceEntrySpot({ ...base, state: 'online', covered: true })).toBe('status');
    expect(deviceEntrySpot({ ...base, state: 'online', covered: true, splash: true })).toBe(
      'splash'
    );
  });

  it('抽屉没建好或已判定无法使用时不给入口', () => {
    expect(deviceEntrySpot({ ...base, canOpen: false, state: 'host-offline' })).toBeNull();
    expect(deviceEntrySpot({ ...base, stopped: true, splash: true, state: 'offline' })).toBeNull();
  });
});

describe('desk.html 里的切换设备入口', () => {
  it('启动前两个入口都藏着', () => {
    mountShell();
    expect(document.querySelectorAll('button')).toHaveLength(2);
    expect(visible()).toEqual([]);
  });

  it('只在对应位置露出一个，点了打开设备抽屉', () => {
    mountShell();
    const open = vi.fn();
    bindDeviceEntry(document, open);

    renderDeviceEntry(document, 'splash');
    expect(visible()).toEqual(['splash']);
    document.querySelector<HTMLButtonElement>('#splash button:not([hidden])')?.click();
    expect(open).toHaveBeenCalledTimes(1);

    renderDeviceEntry(document, 'status');
    expect(visible()).toEqual(['status']);
    document.querySelector<HTMLButtonElement>('#status button:not([hidden])')?.click();
    expect(open).toHaveBeenCalledTimes(2);

    renderDeviceEntry(document, null);
    expect(visible()).toEqual([]);
  });

  it('入口不在 #frames 里，快照 iframe 盖不住它', () => {
    mountShell();
    for (const button of document.querySelectorAll('button')) {
      expect(button.closest('#frames')).toBeNull();
    }
  });
});
