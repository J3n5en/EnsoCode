// @vitest-environment jsdom
import { buildPairLink, buildPairUri } from '@enso/pair';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPairPayload, mountPairView, takeInviteFromUrl } from './pairView';

const PUB = new Uint8Array(32).fill(9);
const URI = buildPairUri({ relay: 'https://relay.example.com', publicKey: PUB });
const LINK = buildPairLink({
  relay: 'https://relay.example.com',
  publicKey: PUB,
});

afterEach(() => {
  document.body.replaceChildren();
  document.getElementById('pv-style')?.remove();
});

describe('pairView helpers', () => {
  it('recognizes both enso:// and https://#pk= payloads', () => {
    expect(isPairPayload(URI)).toBe(true);
    expect(isPairPayload(LINK)).toBe(true);
    expect(isPairPayload('https://relay.example.com/')).toBe(false);
    expect(isPairPayload('not-a-uri')).toBe(false);
  });

  it('extracts invite from URL hash and scrubs hash via replaceState', () => {
    const url = new URL(LINK);
    const replaceState = vi.fn();
    const invite = takeInviteFromUrl(
      { href: url.href, pathname: url.pathname, search: url.search, hash: url.hash },
      { replaceState }
    );
    expect(invite).toBe(LINK);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
  });

  it('returns null when URL has no invite', () => {
    const replaceState = vi.fn();
    expect(
      takeInviteFromUrl(
        {
          href: 'https://relay.example.com/?device=a',
          pathname: '/',
          search: '?device=a',
          hash: '',
        },
        { replaceState }
      )
    ).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('mountPairView', () => {
  it('auto-claims invite and emits paired device', async () => {
    const onPaired = vi.fn();
    const claim = vi.fn(async () => ({
      pairId: 'pair-1',
      deviceToken: 'tok-1',
      contentKey: new Uint8Array(32).fill(3),
    }));
    const view = mountPairView({
      autoInvite: URI,
      notice: '存储可能被清理',
      onPaired,
      claim,
    });
    expect(document.body.textContent).toContain('存储可能被清理');
    await vi.waitFor(() => expect(onPaired).toHaveBeenCalledTimes(1));
    expect(onPaired.mock.calls[0]?.[0]).toMatchObject({
      pairId: 'pair-1',
      token: 'tok-1',
      relayUrl: 'https://relay.example.com',
    });
    view.unmount();
    expect(document.querySelector('.pv-root')).toBeNull();
  });

  it('supports manual URI paste and cancel button', async () => {
    const onPaired = vi.fn();
    const onCancel = vi.fn();
    const claim = vi.fn(async () => ({
      pairId: 'pair-2',
      deviceToken: 'tok-2',
      contentKey: new Uint8Array(32).fill(4),
    }));
    const view = mountPairView({ onPaired, onCancel, claim });
    const input = document.querySelector<HTMLInputElement>('.pv-input')!;
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
    const pairBtn = buttons.find((b) => b.textContent === '配对')!;
    const cancelBtn = buttons.find((b) => b.textContent === '返回')!;
    expect(pairBtn.disabled).toBe(true);

    input.value = URI;
    input.dispatchEvent(new Event('input'));
    expect(pairBtn.disabled).toBe(false);
    pairBtn.click();
    await vi.waitFor(() => expect(onPaired).toHaveBeenCalledTimes(1));

    cancelBtn.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('uses native QR scanner on iOS app and reports invalid QR payload', async () => {
    const onPaired = vi.fn();
    const nativeScan = vi.fn(async () => 'https://example.com/not-pair');
    const view = mountPairView({
      onPaired,
      isNative: () => true,
      nativeScan,
    });
    const scanBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('扫描二维码')
    )!;
    scanBtn.click();
    await vi.waitFor(() =>
      expect(document.querySelector('.pv-err')?.textContent).toContain('未识别到有效的')
    );
    expect(onPaired).not.toHaveBeenCalled();
    view.unmount();
  });

  it('uses native QR scanner on Android native shell by default', async () => {
    const onPaired = vi.fn();
    const scanQr = vi.fn(async () => URI);
    const claim = vi.fn(async () => ({
      pairId: 'pair-android',
      deviceToken: 'tok-android',
      contentKey: new Uint8Array(32).fill(5),
    }));
    (window as unknown as Record<string, unknown>).__ensoNative = {
      platform: 'android',
      scanQr,
    };
    try {
      const view = mountPairView({ onPaired, claim });
      const scanBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('扫描二维码')
      )!;
      scanBtn.click();
      await vi.waitFor(() => expect(onPaired).toHaveBeenCalledTimes(1));
      expect(scanQr).toHaveBeenCalledTimes(1);
      expect(onPaired.mock.calls[0]?.[0]).toMatchObject({ pairId: 'pair-android' });
      view.unmount();
    } finally {
      delete (window as unknown as Record<string, unknown>).__ensoNative;
    }
  });
});
