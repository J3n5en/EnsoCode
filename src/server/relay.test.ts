import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_FILE, readServerConfig, writeServerConfig } from './config';
import {
  applyStartupRelay,
  createServerRelaySettings,
  type RelayControl,
  relayEnvError,
} from './relay';

/** 与 pairHost 同语义：设置会落盘（phone-relay.json），空串回到默认中继 */
function fakePair(persisted: string | null) {
  const state = { relayUrl: persisted, allowSelfSigned: false };
  const pair: RelayControl = {
    setRelayUrl: vi.fn((url: string) => {
      state.relayUrl = url.trim() || null;
    }),
    setRelayAllowSelfSigned: vi.fn((allow: boolean) => {
      state.allowSelfSigned = allow;
    }),
  };
  return { pair, state };
}

describe('applyStartupRelay', () => {
  it('falls back to the default relay when neither env nor config sets one', () => {
    const { pair, state } = fakePair('https://old.example.com');
    applyStartupRelay({}, false, pair);
    expect(state.relayUrl).toBeNull();
  });

  it('uses the configured relay', () => {
    const { pair, state } = fakePair(null);
    applyStartupRelay({ ENSO_RELAY_URL: 'https://relay.example.com' }, false, pair);
    expect(state.relayUrl).toBe('https://relay.example.com');
  });

  it('leaves the relay alone with the built-in web', () => {
    const { pair, state } = fakePair('https://old.example.com');
    applyStartupRelay({ ENSO_RELAY_URL: 'https://relay.example.com' }, true, pair);
    expect(state.relayUrl).toBe('https://old.example.com');
  });

  it('applies the self-signed switch on every start', () => {
    const { pair, state } = fakePair(null);
    applyStartupRelay({ ENSO_RELAY_SELF_SIGNED: '1' }, false, pair);
    expect(state.allowSelfSigned).toBe(true);
    applyStartupRelay({}, false, pair);
    expect(state.allowSelfSigned).toBe(false);
  });
});

describe('createServerRelaySettings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'enso-relay-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const saved = () => {
    const result = readServerConfig(dir);
    if (!result.ok) throw new Error(result.error);
    return result.config;
  };

  it('writes the relay from the settings page back to config.toml, keeping other keys', () => {
    writeServerConfig(dir, { npmRegistry: 'https://registry.example.com' });
    const { pair, state } = fakePair(null);
    const settings = createServerRelaySettings({ dataDir: dir, pinned: new Set(), pair });
    settings.setRelayUrl(' https://relay.example.com/ ');
    expect(saved()).toEqual({
      npmRegistry: 'https://registry.example.com',
      relayUrl: 'https://relay.example.com',
    });
    expect(state.relayUrl).toBe('https://relay.example.com');

    settings.setRelayUrl('');
    expect(saved()).toEqual({ npmRegistry: 'https://registry.example.com' });
    expect(state.relayUrl).toBeNull();
  });

  it('writes the self-signed switch back to config.toml', () => {
    const { pair, state } = fakePair(null);
    const settings = createServerRelaySettings({ dataDir: dir, pinned: new Set(), pair });
    settings.setRelayAllowSelfSigned(true);
    expect(saved()).toEqual({ relaySelfSigned: true });
    expect(state.allowSelfSigned).toBe(true);
    settings.setRelayAllowSelfSigned(false);
    expect(saved()).toEqual({});
  });

  it('refuses relays that would fail at pairing and keeps everything as is', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pair, state } = fakePair('https://relay.example.com');
    const settings = createServerRelaySettings({ dataDir: dir, pinned: new Set(), pair });
    settings.setRelayUrl('wss://relay.example.com/relay');
    expect(pair.setRelayUrl).not.toHaveBeenCalled();
    expect(state.relayUrl).toBe('https://relay.example.com');
    expect(() => readFileSync(path.join(dir, CONFIG_FILE))).toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not fight an environment variable that pins the relay', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pair } = fakePair('https://relay.example.com');
    const settings = createServerRelaySettings({
      dataDir: dir,
      pinned: new Set(['ENSO_RELAY_URL']),
      pair,
    });
    settings.setRelayUrl('https://other.example.com');
    expect(pair.setRelayUrl).not.toHaveBeenCalled();
    expect(warn.mock.calls.join(' ')).toContain('ENSO_RELAY_URL');
    warn.mockRestore();
  });
});

describe('relayEnvError', () => {
  it('names ENSO_RELAY_URL and the right form when it is not a bare http(s) origin', () => {
    expect(relayEnvError({})).toBeNull();
    expect(relayEnvError({ ENSO_RELAY_URL: 'https://relay.example.com/' })).toBeNull();
    const error = relayEnvError({ ENSO_RELAY_URL: 'wss://relay.example.com' }) ?? '';
    expect(error).toContain('ENSO_RELAY_URL=wss://relay.example.com');
    expect(error).toContain('relay_url = "https://relay.example.com"');
  });
});
