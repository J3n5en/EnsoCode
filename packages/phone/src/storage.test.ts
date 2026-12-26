import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDeviceData,
  loadActiveDeviceId,
  loadDevices,
  saveActiveDeviceId,
  saveDevices,
} from './storage';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('storage', () => {
  it('saves and loads paired devices and active device id', () => {
    saveDevices([
      {
        pairId: 'p1',
        token: 'tok',
        contentKey: 'key',
        deviceName: 'iPhone',
        relayUrl: 'https://relay.example.com',
        pairedAt: 1,
        label: 'Mac',
      },
    ]);
    saveActiveDeviceId('p1');
    expect(loadDevices().map((d) => d.pairId)).toEqual(['p1']);
    expect(loadActiveDeviceId()).toBe('p1');
    saveActiveDeviceId(null);
    expect(loadActiveDeviceId()).toBeNull();
  });

  it('migrates legacy single-pairing key into device list', () => {
    localStorage.setItem(
      'enso-phone-pairing',
      JSON.stringify({
        pairId: 'legacy-1',
        token: 'tok',
        contentKey: 'key',
        deviceName: 'Phone',
        relayUrl: 'https://relay.example.com',
        pairedAt: 1,
      })
    );
    const list = loadDevices();
    expect(list.map((d) => d.pairId)).toEqual(['legacy-1']);
    expect(localStorage.getItem('enso-phone-pairing')).toBeNull();
    expect(loadActiveDeviceId()).toBe('legacy-1');
  });

  it('clears legacy per-device keys, outbox, link-drop journal, and remote screen options on unpair without touching other devices', () => {
    localStorage.setItem('enso-phone-cursors:p1', '{}');
    localStorage.setItem('enso-phone-last-session:p1', 's1');
    localStorage.setItem('enso-phone-last-bot-chat:p1', 'g1');
    localStorage.setItem('enso-phone-outbox:p1', '[{"clientMsgId":"m1"}]');
    localStorage.setItem('enso-phone-link-drops:p1', '[{"id":"d1"}]');
    localStorage.setItem('enso-phone-last-session:p2', 's2');
    localStorage.setItem('enso-phone-outbox:p2', '[{"clientMsgId":"m2"}]');
    localStorage.setItem('enso-remote-screen-quality:p1', '{"fps":60}');
    localStorage.setItem('enso-remote-screen-quality:p2', '{"fps":30}');
    clearDeviceData('p1');
    expect(localStorage.getItem('enso-remote-screen-quality:p1')).toBeNull();
    expect(localStorage.getItem('enso-remote-screen-quality:p2')).toBe('{"fps":30}');
    expect(localStorage.getItem('enso-phone-cursors:p1')).toBeNull();
    expect(localStorage.getItem('enso-phone-last-session:p1')).toBeNull();
    expect(localStorage.getItem('enso-phone-last-bot-chat:p1')).toBeNull();
    expect(localStorage.getItem('enso-phone-outbox:p1')).toBeNull();
    expect(localStorage.getItem('enso-phone-link-drops:p1')).toBeNull();
    expect(localStorage.getItem('enso-phone-last-session:p2')).toBe('s2');
    expect(localStorage.getItem('enso-phone-outbox:p2')).toBe('[{"clientMsgId":"m2"}]');
  });
});
