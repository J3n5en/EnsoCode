// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { KEYBOARD_CLASS } from '../keyboard';
import {
  applyFrameSafeArea,
  FRAME_SAFE_AREA_STYLE_ID,
  IMMERSIVE_FRAME_CLASS,
  IMMERSIVE_SHELL_CLASS,
  installDeskImmersion,
  shouldEnableImmersion,
} from './immersion';

afterEach(() => {
  document.documentElement.className = '';
  document.documentElement.removeAttribute('style');
  document.body.replaceChildren();
});

describe('shouldEnableImmersion', () => {
  it('enables immersion on native shells even with zero insets', () => {
    expect(
      shouldEnableImmersion({
        nativeApp: true,
        standalone: false,
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
      })
    ).toBe(true);
  });

  it('enables immersion on standalone PWA only when safe area is non-zero', () => {
    expect(
      shouldEnableImmersion({
        nativeApp: false,
        standalone: true,
        insets: { top: 59, right: 0, bottom: 34, left: 0 },
      })
    ).toBe(true);
    expect(
      shouldEnableImmersion({
        nativeApp: false,
        standalone: true,
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
      })
    ).toBe(false);
  });

  it('keeps standard non-standalone browsers non-immersive', () => {
    expect(
      shouldEnableImmersion({
        nativeApp: false,
        standalone: false,
        insets: { top: 44, right: 0, bottom: 34, left: 0 },
      })
    ).toBe(false);
  });
});

describe('applyFrameSafeArea', () => {
  it('injects safe-area style once and propagates --enso-safe-* CSS vars', () => {
    const doc = document.implementation.createHTMLDocument('desk');
    applyFrameSafeArea(doc, {
      immersive: true,
      insets: { top: 48, right: 0, bottom: 24, left: 0, imeBottom: 0 },
      keyboardOpen: false,
    });

    expect(doc.documentElement.classList.contains(IMMERSIVE_FRAME_CLASS)).toBe(true);
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-top')).toBe('48px');
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('24px');
    expect(doc.querySelectorAll(`#${FRAME_SAFE_AREA_STYLE_ID}`)).toHaveLength(1);
    expect(doc.getElementById(FRAME_SAFE_AREA_STYLE_ID)?.textContent).toContain(
      `html.${IMMERSIVE_FRAME_CLASS}:not(.bg-image-enabled) [data-slot="background-layer"]`
    );

    // Calling again is idempotent on style injection and zeros bottom while keyboard is open
    applyFrameSafeArea(doc, {
      immersive: true,
      insets: { top: 48, right: 12, bottom: 24, left: 12, imeBottom: 0 },
      keyboardOpen: true,
    });
    expect(doc.querySelectorAll(`#${FRAME_SAFE_AREA_STYLE_ID}`)).toHaveLength(1);
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-right')).toBe('12px');
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('0px');

    // Native Android IME inset also zeros --enso-safe-bottom
    applyFrameSafeArea(doc, {
      immersive: true,
      insets: { top: 48, right: 0, bottom: 24, left: 0, imeBottom: 280 },
      keyboardOpen: false,
    });
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('0px');

    // Non-immersive clears class and resets vars to 0px
    applyFrameSafeArea(doc, {
      immersive: false,
      insets: { top: 48, right: 0, bottom: 24, left: 0, imeBottom: 0 },
      keyboardOpen: false,
    });
    expect(doc.documentElement.classList.contains(IMMERSIVE_FRAME_CLASS)).toBe(false);
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-top')).toBe('0px');
    expect(doc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('0px');
  });
});

describe('installDeskImmersion', () => {
  it('reads native --enso-inset-* vars, enables html.enso-immersive, and syncs mounted iframes on enso:insets and kb-open', async () => {
    const frameDoc = document.implementation.createHTMLDocument('desk-frame');
    const iframe = { contentDocument: frameDoc } as unknown as HTMLIFrameElement;

    document.documentElement.style.setProperty('--enso-inset-top', '42px');
    document.documentElement.style.setProperty('--enso-inset-bottom', '28px');

    const ctrl = installDeskImmersion({
      win: window,
      frames: () => [iframe],
      isNative: () => true,
      isStandaloneApp: () => false,
    });

    expect(ctrl.isImmersive()).toBe(true);
    expect(document.documentElement.classList.contains(IMMERSIVE_SHELL_CLASS)).toBe(true);
    expect(frameDoc.documentElement.style.getPropertyValue('--enso-safe-top')).toBe('42px');
    expect(frameDoc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('28px');

    // Native updates insets (e.g., Android IME opens)
    document.documentElement.style.setProperty('--enso-ime-bottom', '310px');
    window.dispatchEvent(new CustomEvent('enso:insets'));
    expect(ctrl.readInsets().imeBottom).toBe(310);
    expect(frameDoc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('0px');

    // Native closes IME -> safe bottom restored
    document.documentElement.style.setProperty('--enso-ime-bottom', '0px');
    window.dispatchEvent(new CustomEvent('enso:insets'));
    expect(frameDoc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('28px');

    // visualViewport keyboard (kb-open) zeros safe bottom via MutationObserver
    document.documentElement.classList.add(KEYBOARD_CLASS);
    await Promise.resolve();
    expect(frameDoc.documentElement.style.getPropertyValue('--enso-safe-bottom')).toBe('0px');

    ctrl.dispose();
  });
});
