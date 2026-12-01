import { describe, expect, it } from 'vitest';
import { phoneLinkEntry } from './phoneLinkEntry';

const link = { linkStatus: () => ({}) as never, onLinkStatus: () => () => {} };
const noop = () => {};

describe('phoneLinkEntry', () => {
  it('新版手机壳：显示电脑标签入口', () => {
    const remote = { ...link, openDevices: noop };
    expect(phoneLinkEntry(remote)).toBe('devices');
  });

  it('旧版壳没有 openDevices：保留 Info 弹层入口', () => {
    expect(phoneLinkEntry(link)).toBe('info');
  });

  it('电脑上（Electron 无 remote、节点层没有手机链路）不显示', () => {
    expect(phoneLinkEntry(undefined)).toBeNull();
    expect(phoneLinkEntry({})).toBeNull();
  });
});
