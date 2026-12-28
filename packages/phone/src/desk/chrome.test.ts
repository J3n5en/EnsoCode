import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindFrameChrome,
  clearChromeSampleCache,
  edgeColor,
  extractBackgroundImageUrl,
  type FrameChromeBinding,
  isLightColor,
  isOpaqueColor,
  paintDeskChrome,
  parseDeskChrome,
  relativeLuminance,
  serializeDeskChrome,
} from './chrome';

describe('desk chrome cache', () => {
  it('round-trips the edge colors used for the next launch', () => {
    const raw = serializeDeskChrome({ top: 'rgb(255, 255, 255)', bottom: 'rgb(9, 9, 16)' });
    expect(parseDeskChrome(raw)).toEqual({ top: 'rgb(255, 255, 255)', bottom: 'rgb(9, 9, 16)' });
  });

  it('ignores anything that is not a plain rgb color', () => {
    for (const raw of [
      null,
      '',
      '{',
      '{"top":"red","bottom":"rgb(1, 2, 3)"}',
      '{"top":"rgb(1, 2, 3); x: url(y)","bottom":"rgb(1, 2, 3)"}',
    ]) {
      expect(parseDeskChrome(raw)).toBeNull();
    }
  });
});

describe('frame chrome binding', () => {
  const root = { nodeName: 'HTML' } as unknown as Node;
  const body = { nodeName: 'BODY' } as unknown as HTMLElement;
  let observe: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    observe = vi.fn();
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe = observe;
        disconnect() {}
      }
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('skips a document that has no documentElement yet instead of observing a non-Node', () => {
    expect(bindFrameChrome({ documentElement: null, body: null }, undefined, () => {})).toBeNull();
    expect(observe).not.toHaveBeenCalled();
  });

  it('binds body once it appears, without rebinding the root', () => {
    const first = bindFrameChrome({ documentElement: root, body: null }, undefined, () => {});
    expect(first?.body).toBe(false);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith(root, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });

    const bound = first as FrameChromeBinding;
    expect(bindFrameChrome({ documentElement: root, body }, bound, () => {})).toBe(bound);
    expect(bound.body).toBe(true);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenLastCalledWith(body, { childList: true });

    bindFrameChrome({ documentElement: root, body }, bound, () => {});
    expect(observe).toHaveBeenCalledTimes(2);
  });
});

describe('isOpaqueColor', () => {
  it('rejects transparent and semi-transparent colors including CSS Color 4 backdrops', () => {
    for (const color of [
      '',
      'transparent',
      'rgba(0, 0, 0, 0)',
      'rgba(0, 0, 0, 0.4)',
      'hsla(0, 0%, 0%, 0.32)',
      'rgb(0 0 0 / 0.4)',
      'rgb(0 0 0 / 40%)',
      'oklab(0 0 0 / 0.4)',
      'oklab(0 0 0 / 0)',
      'oklch(0.985 0 0 / 0.15)',
      'color(srgb 0 0 0 / 0.4)',
      '#0006',
      '#00000066',
    ]) {
      expect(isOpaqueColor(color), color).toBe(false);
    }
  });

  it('accepts fully opaque colors', () => {
    for (const color of [
      'rgb(255, 255, 255)',
      'rgba(255, 255, 255, 1)',
      'rgb(255 255 255 / 1)',
      'rgb(255 255 255 / 100%)',
      'oklab(1 0 0)',
      'oklch(0.985 0 0)',
      'color(srgb 1 1 1)',
      '#fff',
      '#ffffff',
      '#ffffffff',
    ]) {
      expect(isOpaqueColor(color), color).toBe(true);
    }
  });
});

describe('edgeColor', () => {
  function fakeEl(
    style: { backgroundColor: string; opacity?: string },
    parentElement: Element | null = null
  ): { el: Element; style: { backgroundColor: string; opacity: string } } {
    return {
      el: { parentElement } as unknown as Element,
      style: { backgroundColor: style.backgroundColor, opacity: style.opacity ?? '1' },
    };
  }

  it('skips translucent drawer backdrop and samples the opaque surface behind it', () => {
    const root = fakeEl({ backgroundColor: 'rgba(0, 0, 0, 0)' });
    const header = fakeEl({ backgroundColor: 'rgb(255, 255, 255)' }, root.el);
    const backdrop = fakeEl({ backgroundColor: 'oklab(0 0 0 / 0.4)' }, root.el);
    const styles = new Map([
      [root.el, root.style],
      [header.el, header.style],
      [backdrop.el, backdrop.style],
    ]);
    const doc = {
      defaultView: {
        innerWidth: 440,
        getComputedStyle: (el: Element) => styles.get(el),
      },
      elementsFromPoint: () => [backdrop.el, header.el, root.el],
      elementFromPoint: () => backdrop.el,
    } as unknown as Document;

    expect(edgeColor(doc, 1)).toBe('rgb(255, 255, 255)');
  });

  it('skips fading overlays with opacity < 1 even if their backgroundColor is opaque', () => {
    const page = fakeEl({ backgroundColor: 'rgb(255, 255, 255)' });
    const fading = fakeEl({ backgroundColor: 'rgb(0, 0, 0)', opacity: '0.35' });
    const styles = new Map([
      [page.el, page.style],
      [fading.el, fading.style],
    ]);
    const doc = {
      defaultView: {
        innerWidth: 440,
        getComputedStyle: (el: Element) => styles.get(el),
      },
      elementsFromPoint: () => [fading.el, page.el],
      elementFromPoint: () => fading.el,
    } as unknown as Document;

    expect(edgeColor(doc, 1)).toBe('rgb(255, 255, 255)');
  });
});

describe('luminance and background image url parsing', () => {
  it('computes relative luminance and light/dark classification', () => {
    expect(relativeLuminance('rgb(255, 255, 255)')).toBeCloseTo(1, 3);
    expect(relativeLuminance('rgb(0, 0, 0)')).toBeCloseTo(0, 3);
    expect(isLightColor('rgb(255, 255, 255)')).toBe(true);
    expect(isLightColor('#f4f4f5')).toBe(true);
    expect(isLightColor('rgb(24, 24, 27)')).toBe(false);
    expect(isLightColor('#252529')).toBe(false);
    expect(relativeLuminance('not-a-color')).toBeNull();
    expect(isLightColor('not-a-color')).toBe(false);
  });

  it('extracts url(...) from CSS background-image values', () => {
    expect(extractBackgroundImageUrl('url("https://example.com/a.jpg")')).toBe(
      'https://example.com/a.jpg'
    );
    expect(extractBackgroundImageUrl("url('/desk/li/p1/bg.png')")).toBe('/desk/li/p1/bg.png');
    expect(extractBackgroundImageUrl('url(/bg.webp)')).toBe('/bg.webp');
    expect(extractBackgroundImageUrl('none')).toBeNull();
    expect(extractBackgroundImageUrl('linear-gradient(#000, #fff)')).toBeNull();
  });
});

describe('wallpaper edge color sampling & native system bar style', () => {
  afterEach(() => {
    clearChromeSampleCache();
    vi.unstubAllGlobals();
    if (typeof window !== 'undefined') {
      delete (window as unknown as Record<string, unknown>).__ensoNative;
    }
  });

  function makeCanvasMock(
    topRgba: [number, number, number, number],
    bottomRgba: [number, number, number, number],
    opts?: { throwOnRead?: boolean }
  ) {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => {
      if (opts?.throwOnRead) throw new DOMException('Tainted canvas', 'SecurityError');
      const data = new Uint8ClampedArray(w * h * 4);
      for (let x = 0; x < w; x += 1) {
        const topIdx = x * 4;
        data[topIdx] = topRgba[0];
        data[topIdx + 1] = topRgba[1];
        data[topIdx + 2] = topRgba[2];
        data[topIdx + 3] = topRgba[3];
        const botIdx = ((h - 1) * w + x) * 4;
        data[botIdx] = bottomRgba[0];
        data[botIdx + 1] = bottomRgba[1];
        data[botIdx + 2] = bottomRgba[2];
        data[botIdx + 3] = bottomRgba[3];
      }
      return { data };
    });
    const ctx = {
      fillStyle: '',
      globalAlpha: 1,
      save: vi.fn(),
      restore: vi.fn(),
      fillRect,
      drawImage,
      getImageData,
    };
    return {
      canvas: { width: 0, height: 0, getContext: () => ctx },
      drawImage,
      fillRect,
      getImageData,
    };
  }

  it('samples top and bottom edges from [data-slot="background-media"] img when foreground is transparent', () => {
    const mock = makeCanvasMock([18, 32, 64, 255], [240, 238, 232, 255]);
    const imgEl = {
      tagName: 'IMG',
      complete: true,
      naturalWidth: 1920,
      naturalHeight: 1080,
      src: '/desk/li/p1/wall.jpg',
      currentSrc: '/desk/li/p1/wall.jpg',
      parentElement: null,
    } as unknown as HTMLImageElement;
    const mediaEl = {
      tagName: 'DIV',
      children: [imgEl],
      parentElement: null,
    } as unknown as Element;
    const bodyEl = { tagName: 'BODY', parentElement: null } as unknown as Element;
    const styles = new Map<Element, Record<string, string>>([
      [bodyEl, { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '1' }],
      [mediaEl, { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '1' }],
      [imgEl, { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '1', objectFit: 'cover' }],
    ]);
    const doc = {
      baseURI: 'https://app.local/',
      documentElement: {
        getPropertyValue: () => '',
      },
      defaultView: {
        innerWidth: 390,
        innerHeight: 844,
        location: { origin: 'https://app.local', href: 'https://app.local/' },
        getComputedStyle: (el: Element) => ({
          ...(styles.get(el) ?? { backgroundColor: 'transparent', opacity: '1' }),
          getPropertyValue: (name: string) => (name === '--background' ? 'rgb(255, 255, 255)' : ''),
        }),
      },
      elementsFromPoint: () => [bodyEl],
      elementFromPoint: () => bodyEl,
      querySelector: (sel: string) => (sel === '[data-slot="background-media"]' ? mediaEl : null),
      createElement: (tag: string) => (tag === 'canvas' ? mock.canvas : {}),
    } as unknown as Document;

    expect(edgeColor(doc, 1)).toBe('rgb(18, 32, 64)');
    expect(edgeColor(doc, 843)).toBe('rgb(240, 238, 232)');
    expect(mock.drawImage).toHaveBeenCalledTimes(1); // second call hits sample cache
  });

  it('samples CSS background-image url(...) asynchronously and invokes onImageReady on load', () => {
    const mock = makeCanvasMock([10, 20, 30, 255], [220, 230, 240, 255]);
    const loadedImgs: {
      src: string;
      crossOrigin: string;
      complete: boolean;
      naturalWidth: number;
      naturalHeight: number;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }[] = [];

    class FakeImage {
      src = '';
      crossOrigin = '';
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        loadedImgs.push(this);
      }
    }

    const bgChild = { tagName: 'DIV', parentElement: null } as unknown as Element;
    const mediaEl = {
      tagName: 'DIV',
      children: [bgChild],
      parentElement: null,
    } as unknown as Element;
    const bodyEl = { tagName: 'BODY', parentElement: null } as unknown as Element;
    const styles = new Map<Element, Record<string, string>>([
      [bodyEl, { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '1' }],
      [mediaEl, { backgroundColor: 'rgba(0, 0, 0, 0)', opacity: '0.9' }],
      [
        bgChild,
        {
          backgroundColor: 'transparent',
          backgroundImage: 'url("/desk/li/p1/bg.png")',
          backgroundSize: 'cover',
          backgroundRepeat: 'no-repeat',
          opacity: '1',
        },
      ],
    ]);
    const doc = {
      baseURI: 'https://app.local/',
      defaultView: {
        Image: FakeImage,
        innerWidth: 390,
        innerHeight: 844,
        location: { origin: 'https://app.local', href: 'https://app.local/' },
        getComputedStyle: (el: Element) => ({
          ...(styles.get(el) ?? { backgroundColor: 'transparent', opacity: '1' }),
          getPropertyValue: () => '',
        }),
      },
      elementsFromPoint: () => [bodyEl],
      elementFromPoint: () => bodyEl,
      querySelector: (sel: string) => (sel === '[data-slot="background-media"]' ? mediaEl : null),
      createElement: (tag: string) => (tag === 'canvas' ? mock.canvas : {}),
    } as unknown as Document;

    const onReady = vi.fn();
    expect(edgeColor(doc, 1, onReady)).toBeNull();
    expect(loadedImgs).toHaveLength(1);
    expect(loadedImgs[0]?.crossOrigin).toBe(''); // same-origin does not force CORS

    loadedImgs[0].complete = true;
    loadedImgs[0].naturalWidth = 800;
    loadedImgs[0].naturalHeight = 600;
    loadedImgs[0].onload?.();
    expect(onReady).toHaveBeenCalledTimes(1);

    expect(edgeColor(doc, 1, onReady)).toBe('rgb(10, 20, 30)');
    expect(edgeColor(doc, 843, onReady)).toBe('rgb(220, 230, 240)');
  });

  it('falls back gracefully when offscreen canvas read throws SecurityError', () => {
    const mock = makeCanvasMock([0, 0, 0, 255], [0, 0, 0, 255], { throwOnRead: true });
    const imgEl = {
      tagName: 'IMG',
      complete: true,
      naturalWidth: 100,
      naturalHeight: 100,
      src: 'https://other.example/wall.jpg',
      currentSrc: 'https://other.example/wall.jpg',
    } as unknown as HTMLImageElement;
    const mediaEl = { tagName: 'DIV', children: [imgEl] } as unknown as Element;
    const doc = {
      defaultView: {
        innerWidth: 390,
        innerHeight: 844,
        getComputedStyle: () => ({
          backgroundColor: 'rgba(0, 0, 0, 0)',
          opacity: '1',
          getPropertyValue: () => '',
        }),
      },
      elementsFromPoint: () => [],
      elementFromPoint: () => null,
      querySelector: (sel: string) => (sel === '[data-slot="background-media"]' ? mediaEl : null),
      createElement: (tag: string) => (tag === 'canvas' ? mock.canvas : {}),
    } as unknown as Document;

    expect(edgeColor(doc, 1)).toBeNull();
  });

  it('paintDeskChrome notifies window.__ensoNative.setSystemBarStyle with luminance flags', () => {
    const setSystemBarStyle = vi.fn();
    const head = { prepend: vi.fn() };
    const docEl = {
      style: { background: '' },
      classList: { contains: (c: string) => c === 'enso-immersive' },
    };
    const body = { style: { background: '' } };
    vi.stubGlobal('window', {
      __ensoNative: { platform: 'android', chrome: true, setSystemBarStyle },
    });
    vi.stubGlobal('document', {
      documentElement: docEl,
      body,
      head,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ name: '', content: '' }),
    });
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: vi.fn(),
    });

    const topEl = { parentElement: null } as unknown as Element;
    const botEl = { parentElement: null } as unknown as Element;
    const frameDoc = {
      documentElement: {} as Element,
      body: {} as HTMLElement,
      defaultView: {
        innerWidth: 390,
        innerHeight: 844,
        getComputedStyle: (el: Element) => {
          if (el === topEl) return { backgroundColor: 'rgb(20, 24, 30)', opacity: '1' };
          if (el === botEl) return { backgroundColor: 'rgb(248, 248, 250)', opacity: '1' };
          return {
            backgroundColor: 'transparent',
            opacity: '1',
            getPropertyValue: (n: string) => (n === '--background' ? 'rgb(255, 255, 255)' : ''),
          };
        },
      },
      elementsFromPoint: (_x: number, y: number) => (y < 10 ? [topEl] : [botEl]),
      elementFromPoint: (_x: number, y: number) => (y < 10 ? topEl : botEl),
      querySelector: () => null,
    } as unknown as Document;

    const iframe = {
      contentDocument: frameDoc,
      style: { background: '' },
    } as unknown as HTMLIFrameElement;
    paintDeskChrome(iframe);

    expect(setSystemBarStyle).toHaveBeenCalledWith({
      topColor: 'rgb(20, 24, 30)',
      bottomColor: 'rgb(248, 248, 250)',
      lightStatusBar: false,
      lightNavBar: true,
      immersive: true,
    });
  });
});
