import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildHtmlVizDocument,
  clampVizHeight,
  isHtmlVizLanguage,
  nextVizState,
  parseVizFollowUpMessage,
  parseVizImageReply,
  parseVizMessage,
  redactVizFollowUpText,
  scriptSafeJson,
  VIZ_CSP,
  VIZ_FOLLOWUP_MAX_CHARS,
  VIZ_IMAGE_MAX_CHARS,
  VIZ_INITIAL_STATE,
  VIZ_MAX_HEIGHT,
  VIZ_MIN_HEIGHT,
  VIZ_SANDBOX,
  VIZ_TOKEN_NAMES,
  vizExportRuntime,
  vizSaveImageMessage,
  vizTokens,
} from './htmlViz';

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('isHtmlVizLanguage', () => {
  it('识别 html-viz / htmlviz，大小写不敏感', () => {
    for (const lang of ['html-viz', 'HTML-VIZ', 'htmlviz', 'HtmlViz']) {
      expect(isHtmlVizLanguage(lang)).toBe(true);
    }
  });

  it('普通 html 与其它语言不识别', () => {
    for (const lang of ['html', 'HTML', 'xhtml', 'viz', 'html-vizz', '', undefined]) {
      expect(isHtmlVizLanguage(lang)).toBe(false);
    }
  });
});

describe('安全边界', () => {
  it('CSP 默认全禁，只放内联样式脚本与 data 图片', () => {
    expect(VIZ_CSP).toContain("default-src 'none'");
    expect(VIZ_CSP).toContain('img-src data:');
    expect(VIZ_CSP).toContain("font-src 'none'");
    expect(VIZ_CSP).not.toContain('allow-same-origin');
    expect(VIZ_CSP).not.toMatch(/https?:|\*/);
  });

  it('sandbox 只有 allow-scripts', () => {
    expect(VIZ_SANDBOX).toBe('allow-scripts');
  });

  it('CSP meta 位于 head 最前', () => {
    const doc = buildHtmlVizDocument({ code: '<p>x</p>', theme: 'light' });
    const head = doc.slice(doc.indexOf('<head>') + '<head>'.length);
    expect(
      head.startsWith(`<meta http-equiv="Content-Security-Policy" content="${VIZ_CSP}">`)
    ).toBe(true);
  });

  it('脚本内 JSON 转义 </script 与 <!--，且仍可还原', () => {
    const value = { a: '</script><script>alert(1)</script>', b: '<!-- x -->', c: '\u2028' };
    const out = scriptSafeJson(value);
    expect(out).not.toMatch(/<\/script/i);
    expect(out).not.toContain('<!--');
    expect(JSON.parse(out)).toEqual(value);
  });

  it('壳页面：内层 iframe 只给 allow-scripts，CSP 默认全禁', () => {
    const shell = readFileSync(new URL('../../public/html-viz.html', import.meta.url), 'utf8');
    const sandboxes = [...shell.matchAll(/'sandbox',\s*'([^']*)'/g)].map((m) => m[1]);
    expect(sandboxes).toEqual([VIZ_SANDBOX]);
    expect(shell).toContain("default-src 'none'");
    expect(shell).not.toMatch(/allow-(same-origin|popups|forms|modals|top-navigation|downloads)/);
  });
});

describe('buildHtmlVizDocument', () => {
  it('注入主题标记、color-scheme 与 tokens，用户代码原样进 body', () => {
    const doc = buildHtmlVizDocument({ code: '<svg id="u"></svg>', theme: 'dark' });
    expect(doc).toContain('data-enso-theme="dark"');
    expect(doc).toContain('color-scheme:dark');
    for (const [name, value] of Object.entries(vizTokens('dark'))) {
      expect(doc).toContain(`"${name}":"${value}"`);
    }
    expect(doc).toContain('<body><svg id="u"></svg></body>');
  });

  it('浅色同样注入', () => {
    const doc = buildHtmlVizDocument({ code: '', theme: 'light' });
    expect(doc).toContain('data-enso-theme="light"');
    expect(doc).toContain(vizTokens('light')['--enso-viz-bg']);
  });
});

describe('vizTokens', () => {
  it('浅/深两套字段齐全', () => {
    for (const theme of ['light', 'dark'] as const) {
      expect(Object.keys(vizTokens(theme)).sort()).toEqual(
        VIZ_TOKEN_NAMES.map((n) => `--enso-viz-${n}`).sort()
      );
    }
  });

  it('浅色背景明显亮于深色，且都不是纯白 / 纯黑', () => {
    const light = vizTokens('light')['--enso-viz-bg'];
    const dark = vizTokens('dark')['--enso-viz-bg'];
    expect(luminance(light) - luminance(dark)).toBeGreaterThan(0.7);
    expect(light.toLowerCase()).not.toBe('#ffffff');
    expect(dark.toLowerCase()).not.toBe('#000000');
  });

  it('两套主题对比度：正文 ≥7，次要文字 ≥4.5，强调色 ≥3', () => {
    for (const theme of ['light', 'dark'] as const) {
      const t = vizTokens(theme);
      for (const bg of [t['--enso-viz-bg'], t['--enso-viz-surface']]) {
        expect(contrast(t['--enso-viz-fg'], bg)).toBeGreaterThanOrEqual(7);
        expect(contrast(t['--enso-viz-muted'], bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t['--enso-viz-accent'], bg)).toBeGreaterThanOrEqual(3);
        expect(contrast(t['--enso-viz-accent2'], bg)).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('clampVizHeight', () => {
  it('限制在 [80, 1200]，非法值取下限', () => {
    expect(clampVizHeight(0)).toBe(VIZ_MIN_HEIGHT);
    expect(clampVizHeight(79.9)).toBe(VIZ_MIN_HEIGHT);
    expect(clampVizHeight(80)).toBe(80);
    expect(clampVizHeight(300.2)).toBe(301);
    expect(clampVizHeight(1200)).toBe(1200);
    expect(clampVizHeight(5000)).toBe(VIZ_MAX_HEIGHT);
    expect(clampVizHeight(Number.NaN)).toBe(VIZ_MIN_HEIGHT);
    expect(clampVizHeight(Number.POSITIVE_INFINITY)).toBe(VIZ_MIN_HEIGHT);
  });
});

describe('parseVizMessage', () => {
  it('只认高度与错误两种消息', () => {
    expect(parseVizMessage({ type: 'enso-viz-height', height: 120 })).toEqual({
      type: 'enso-viz-height',
      height: 120,
    });
    expect(parseVizMessage({ type: 'enso-viz-error', message: 'boom' })).toEqual({
      type: 'enso-viz-error',
      message: 'boom',
    });
    expect(parseVizMessage({ type: 'enso-viz-height', height: '1' })).toBeNull();
    expect(parseVizMessage({ type: 'enso-viz-theme' })).toBeNull();
    expect(parseVizMessage(null)).toBeNull();
    expect(parseVizMessage('enso-viz-height')).toBeNull();
  });
});

describe('nextVizState', () => {
  it('超时只是占位：随后收到高度即恢复渲染', () => {
    const timedOut = nextVizState(VIZ_INITIAL_STATE, { type: 'enso-viz-timeout' });
    expect(timedOut).toEqual({ height: null, failure: { kind: 'timedOut' } });
    const recovered = nextVizState(timedOut, { type: 'enso-viz-height', height: 240 });
    expect(recovered).toEqual({ height: 240, failure: null });
  });

  it('脚本错误粘住：随后收到高度也不恢复', () => {
    const failed = nextVizState(VIZ_INITIAL_STATE, { type: 'enso-viz-error', message: 'boom' });
    expect(failed.failure).toEqual({ kind: 'error', message: 'boom' });
    expect(nextVizState(failed, { type: 'enso-viz-height', height: 240 })).toBe(failed);
  });

  it('已收到高度后不再超时；高度仍按边界收敛', () => {
    const sized = nextVizState(VIZ_INITIAL_STATE, { type: 'enso-viz-height', height: 5 });
    expect(sized).toEqual({ height: VIZ_MIN_HEIGHT, failure: null });
    expect(nextVizState(sized, { type: 'enso-viz-timeout' })).toBe(sized);
  });
});

describe('harness 脚本', () => {
  function bootHarness(theme: 'light' | 'dark') {
    const doc = buildHtmlVizDocument({ code: '', theme });
    const script = doc.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    if (!script) throw new Error('找不到 harness 脚本');
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const style = new Map<string, string>();
    const documentElement = {
      dataset: {} as Record<string, string>,
      style: {
        colorScheme: '',
        setProperty: (k: string, v: string) => style.set(k, v),
      },
    };
    const posted: unknown[] = [];
    const parent = { postMessage: (m: unknown) => posted.push(m) };
    const context = createContext({
      parent,
      document: { documentElement, body: null },
      addEventListener: (type: string, fn: (event: unknown) => void) =>
        listeners.set(type, [...(listeners.get(type) ?? []), fn]),
      String,
      Object,
      Math,
    });
    runInContext(script, context);
    const emit = (type: string, event: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };
    return { documentElement, style, posted, parent, emit };
  }

  it('启动即写入主题变量；收到父窗口主题消息就地切换', () => {
    const h = bootHarness('light');
    expect(h.documentElement.dataset.ensoTheme).toBe('light');
    expect(h.style.get('--enso-viz-bg')).toBe(vizTokens('light')['--enso-viz-bg']);
    h.emit('message', {
      source: h.parent,
      data: { type: 'enso-viz-theme', theme: 'dark', tokens: vizTokens('dark') },
    });
    expect(h.documentElement.dataset.ensoTheme).toBe('dark');
    expect(h.documentElement.style.colorScheme).toBe('dark');
    expect(h.style.get('--enso-viz-bg')).toBe(vizTokens('dark')['--enso-viz-bg']);
  });

  it('忽略非父窗口与未知 token', () => {
    const h = bootHarness('light');
    h.emit('message', {
      source: {},
      data: { type: 'enso-viz-theme', theme: 'dark', tokens: vizTokens('dark') },
    });
    h.emit('message', {
      source: h.parent,
      data: { type: 'enso-viz-theme', theme: 'dark', tokens: { color: 'red' } },
    });
    expect(h.style.get('--enso-viz-bg')).toBe(vizTokens('light')['--enso-viz-bg']);
    expect(h.style.has('color')).toBe(false);
  });

  it('脚本错误与未处理 rejection 上报', () => {
    const h = bootHarness('dark');
    h.emit('error', { message: 'x is not defined' });
    h.emit('unhandledrejection', { reason: new Error('nope') });
    expect(h.posted).toEqual([
      { type: 'enso-viz-error', message: 'x is not defined' },
      { type: 'enso-viz-error', message: 'nope' },
    ]);
  });
});

describe('parseVizImageReply', () => {
  const png = {
    type: 'enso-viz-image',
    id: 3,
    kind: 'png',
    dataUrl: 'data:image/png;base64,AAAA',
    width: 800,
    height: 400,
  };

  it('认 PNG / 降级 SVG / 失败三种回包', () => {
    expect(parseVizImageReply(png)).toEqual(png);
    expect(
      parseVizImageReply({
        type: 'enso-viz-image',
        id: 4,
        kind: 'svg',
        svg: '<svg/>',
        reason: 'blank',
      })
    ).toEqual({ type: 'enso-viz-image', id: 4, kind: 'svg', svg: '<svg/>', reason: 'blank' });
    expect(
      parseVizImageReply({ type: 'enso-viz-image', id: 5, kind: 'failed', reason: 'x' })
    ).toEqual({ type: 'enso-viz-image', id: 5, kind: 'failed', reason: 'x' });
  });

  it('脏输入一律不认：坏类型、坏前缀、缺字段、超体积', () => {
    expect(parseVizImageReply(null)).toBeNull();
    expect(parseVizImageReply('enso-viz-image')).toBeNull();
    expect(parseVizImageReply({ type: 'enso-viz-height', height: 1 })).toBeNull();
    expect(parseVizImageReply({ ...png, id: '3' })).toBeNull();
    expect(parseVizImageReply({ ...png, id: Number.NaN })).toBeNull();
    expect(parseVizImageReply({ ...png, kind: 'gif' })).toBeNull();
    expect(parseVizImageReply({ ...png, dataUrl: 'data:image/svg+xml;base64,AA' })).toBeNull();
    expect(parseVizImageReply({ ...png, dataUrl: 'javascript:alert(1)' })).toBeNull();
    expect(parseVizImageReply({ ...png, width: 0 })).toBeNull();
    expect(parseVizImageReply({ ...png, height: '400' })).toBeNull();
    expect(
      parseVizImageReply({ type: 'enso-viz-image', id: 1, kind: 'svg', svg: 'oops' })
    ).toBeNull();
    expect(
      parseVizImageReply({
        ...png,
        dataUrl: `data:image/png;base64,${'A'.repeat(VIZ_IMAGE_MAX_CHARS)}`,
      })
    ).toBeNull();
  });

  it('请求消息带 id，供内层回包对上号', () => {
    expect(vizSaveImageMessage(9)).toEqual({ type: 'enso-viz-save-image', id: 9 });
  });
});

describe('导出脚本（跑在内层沙箱）', () => {
  const SVGNS = 'http://www.w3.org/2000/svg';
  const HTMLNS = 'http://www.w3.org/1999/xhtml';

  interface StubElement {
    nodeType: number;
    localName: string;
    namespaceURI: string;
    children: StubElement[];
    childNodes: any[];
    scrollHeight: number;
    scrollWidth: number;
    attributes: unknown[];
    attrs: Map<string, string>;
    style: Record<string, string>;
    setAttribute(name: string, value: unknown): void;
    getAttribute(name: string): string | null;
    removeAttribute(name: string): void;
    getBoundingClientRect(): { width: number; height: number };
    cloneNode(): StubElement;
    querySelectorAll(): StubElement[];
    appendChild(child: any): void;
  }

  interface NodeInit {
    ns?: string;
    style?: Record<string, string>;
    rect?: { width: number; height: number };
    children?: StubElement[];
    scrollHeight?: number;
    scrollWidth?: number;
  }

  function node(tag: string, init: NodeInit = {}): StubElement {
    const attrs = new Map<string, string>();
    const created: StubElement = {
      nodeType: 1,
      localName: tag,
      namespaceURI: init.ns ?? HTMLNS,
      children: init.children ?? [],
      childNodes: init.children ? [...init.children] : [],
      scrollHeight: init.scrollHeight ?? 0,
      scrollWidth: init.scrollWidth ?? 0,
      attributes: [],
      attrs,
      style: init.style ?? {},
      setAttribute: (name, value) => void attrs.set(name, String(value)),
      getAttribute: (name) => attrs.get(name) ?? null,
      removeAttribute: (name) => void attrs.delete(name),
      getBoundingClientRect: () => ({
        width: init.rect?.width ?? 0,
        height: init.rect?.height ?? 0,
      }),
      cloneNode: () => node(tag, { ...init, ns: created.namespaceURI }),
      querySelectorAll: () => [],
      appendChild: (child) => void created.childNodes.push(child),
    };
    return created;
  }

  function computed(el: StubElement) {
    const style = el.style ?? {};
    return {
      backgroundColor: style['background-color'] ?? 'rgba(0, 0, 0, 0)',
      marginTop: style['margin-top'] ?? '0px',
      marginBottom: style['margin-bottom'] ?? '0px',
      getPropertyValue: (name: string) => style[name] ?? '',
    };
  }

  function dump(el: StubElement): string {
    const attrs = [...el.attrs.entries()].map(([k, v]) => `${k}=${v}`).join(' ');
    const kids = el.childNodes
      .map((child) => (child.nodeType === 3 ? `#text(${child.nodeValue})` : dump(child)))
      .join(',');
    return `<${el.localName} ${attrs}>[${kids}]`;
  }

  function rgbOf(value: string): [number, number, number] {
    const rgb = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(value);
    if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    const hex = /^#([0-9a-fA-F]{6})$/.exec(value);
    if (hex)
      return [0, 2, 4].map((i) => Number.parseInt(hex[1].slice(i, i + 2), 16)) as [
        number,
        number,
        number,
      ];
    return [255, 255, 255];
  }

  function canvasStub(bg: [number, number, number], opts: { ink: boolean; taint: boolean }) {
    const ctx = {
      fillStyle: '',
      imageSmoothingEnabled: true,
      fillRect: () => {},
      drawImage: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = bg[0];
          data[i + 1] = bg[1];
          data[i + 2] = bg[2];
          data[i + 3] = 255;
        }
        if (opts.ink) {
          data[0] = 0;
          data[1] = 0;
          data[2] = 0;
        }
        return { data };
      },
    };
    return {
      width: 0,
      height: 0,
      ctx,
      getContext: () => ctx,
      toDataURL: () => {
        if (opts.taint) throw new Error('SecurityError');
        return 'data:image/png;base64,AAAA';
      },
    };
  }

  interface BootOptions {
    bodyBg?: string;
    tokenBg?: string;
    width?: number;
    height?: number;
    scrollWidth?: number;
    roots?: 'html' | 'svg';
    withCanvas?: boolean;
    canvasTainted?: boolean;
    ink?: boolean;
    taint?: boolean;
    decodeFails?: boolean;
  }

  function bootExport(options: BootOptions = {}) {
    const bodyBg = options.bodyBg ?? 'rgb(247, 247, 249)';
    const tokenBg = options.tokenBg ?? '#f7f7f9';
    const width = options.width ?? 400;
    const height = options.height ?? 200;
    const bg = rgbOf(bodyBg.startsWith('rgb(0, 0, 0') ? tokenBg : bodyBg);

    const svg = node('svg', {
      ns: SVGNS,
      rect: { width: 260, height: 90 },
      style: { fill: 'rgb(91, 75, 213)' },
    });
    const div = node('div', {
      rect: { width, height: 100 },
      style: { color: 'rgb(29, 28, 35)', 'background-color': 'rgb(231, 230, 236)' },
    });
    const canvas = Object.assign(node('canvas', { rect: { width: 120, height: 40 } }), {
      width: 120,
      height: 40,
      toDataURL: () => {
        if (options.canvasTainted) throw new Error('SecurityError');
        return 'data:image/png;base64,CV';
      },
    });
    const kids = [div];
    if (options.withCanvas) kids.push(canvas);
    const body = node('body', {
      rect: { width, height },
      scrollHeight: height,
      scrollWidth: options.scrollWidth ?? width,
      style: { 'background-color': bodyBg },
      children: options.roots === 'svg' ? [svg] : kids,
    });
    const documentElement = node('html', { style: { '--enso-viz-bg': tokenBg } });

    const canvases: ReturnType<typeof canvasStub>[] = [];
    const document = {
      body,
      documentElement,
      createElement: (tag: string) => {
        if (tag !== 'canvas') return node(tag);
        const made = canvasStub(bg, { ink: options.ink ?? true, taint: options.taint ?? false });
        canvases.push(made);
        return made;
      },
      createElementNS: (ns: string, tag: string) => node(tag, { ns }),
      createTextNode: (value: string) => ({ nodeType: 3, nodeValue: value }),
    };

    const sources: string[] = [];
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(value: string) {
        sources.push(value);
        void Promise.resolve().then(() => {
          if (options.decodeFails) this.onerror?.();
          else this.onload?.();
        });
      }
      get src() {
        return sources[sources.length - 1] ?? '';
      }
    }

    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const posted: any[] = [];
    const parent = { postMessage: (message: unknown) => void posted.push(message) };
    const context = createContext({
      parent,
      document,
      getComputedStyle: (el: StubElement) => computed(el),
      Image: FakeImage,
      XMLSerializer: class {
        serializeToString(el: StubElement) {
          return dump(el);
        }
      },
      setTimeout,
      encodeURIComponent,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
    });
    runInContext(vizExportRuntime(), context);

    const emit = (event: unknown) => {
      for (const fn of listeners.get('message') ?? []) fn(event);
    };
    return {
      posted,
      sources,
      canvases,
      parent,
      save: (id: number) => emit({ source: parent, data: vizSaveImageMessage(id) }),
      emit,
      markup: () =>
        decodeURIComponent((sources[0] ?? '').replace('data:image/svg+xml;charset=utf-8,', '')),
    };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('含 HTML 时整页塞进 foreignObject，2x 出 PNG，底色用 body 解析后的主题色', async () => {
    const boot = bootExport();
    boot.save(7);
    await flush();
    expect(boot.posted).toHaveLength(1);
    expect(boot.posted[0]).toMatchObject({
      type: 'enso-viz-image',
      id: 7,
      kind: 'png',
      dataUrl: 'data:image/png;base64,AAAA',
      width: 800,
      height: 400,
    });
    // 画布先按主题底色铺满，再叠图片
    expect(boot.canvases[0].ctx.fillStyle).toBe('rgb(247, 247, 249)');
    const markup = boot.markup();
    expect(markup).toContain('<foreignObject');
    expect(markup).toContain('fill="rgb(247, 247, 249)"');
    // 子元素的计算样式被摊平进导出文档，图片文档里没有样式表也能画
    expect(markup).toContain('background-color:rgb(231, 230, 236)');
  });

  it('body 背景透明时退回 --enso-viz-bg，深色主题不会导成白底', async () => {
    const boot = bootExport({ bodyBg: 'rgba(0, 0, 0, 0)', tokenBg: '#1e1e23' });
    boot.save(1);
    await flush();
    expect(boot.canvases[0].ctx.fillStyle).toBe('#1e1e23');
    const markup = boot.markup();
    expect(markup).toContain('fill="#1e1e23"');
    expect(markup).toContain('background-color:rgb(231, 230, 236)');
  });

  it('只有一个 <svg> 时走纯矢量路径，尺寸取实际渲染尺寸，不裹 foreignObject', async () => {
    const boot = bootExport({ roots: 'svg' });
    boot.save(2);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'png', width: 520, height: 180 });
    const markup = boot.markup();
    expect(markup).not.toContain('foreignObject');
    expect(markup).toContain('width=260');
    expect(markup).toContain('height=90');
    // CSS 变量在图片文档里解析不到，强调色必须已经烤成实际颜色
    expect(markup).toContain('fill:rgb(91, 75, 213)');
  });

  it('<canvas> 的位图内联成 <img>，画布内容跟着导出', async () => {
    const boot = bootExport({ withCanvas: true });
    boot.save(3);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'png' });
    expect(boot.markup()).toContain('src=data:image/png;base64,CV');
  });

  it('被污染的 canvas 读不出位图：序列化阶段就失败，直接报错而不是给个缺内容的图', async () => {
    const boot = bootExport({ withCanvas: true, canvasTainted: true });
    boot.save(4);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'failed', reason: 'canvas-tainted' });
  });

  it('超过画布上限时降级成 SVG，不再去栅格化', async () => {
    const boot = bootExport({ width: 20000, height: 20000 });
    boot.save(5);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'svg', reason: 'too-large' });
    expect(boot.sources).toHaveLength(0);
  });

  it('内层横向溢出时按 scrollWidth 导出，不把右边裁掉', async () => {
    const boot = bootExport({ width: 300, scrollWidth: 420, height: 120 });
    boot.save(10);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'png', width: 840, height: 240 });
  });

  it('画完仍是空白时降级成 SVG（引擎不画 foreignObject 的静默失败）', async () => {
    const boot = bootExport({ ink: false });
    boot.save(6);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'svg', reason: 'blank' });
  });

  it('图片解码失败时降级成 SVG', async () => {
    const boot = bootExport({ decodeFails: true });
    boot.save(7);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'svg', reason: 'svg-decode-failed' });
  });

  it('画布被污染（toDataURL 抛错）时降级成 SVG', async () => {
    const boot = bootExport({ taint: true });
    boot.save(8);
    await flush();
    expect(boot.posted[0]).toMatchObject({ kind: 'svg', reason: 'SecurityError' });
  });

  it('iframe 被隐藏、视口为 0 时直接报失败，不产出空图', () => {
    const boot = bootExport({ width: 0, height: 0 });
    boot.save(9);
    expect(boot.posted[0]).toMatchObject({ kind: 'failed', reason: 'hidden' });
  });

  it('只认父窗口发来的导出请求', () => {
    const boot = bootExport();
    boot.emit({ source: {}, data: vizSaveImageMessage(1) });
    boot.emit({ source: boot.parent, data: { type: 'enso-viz-save-image', id: '1' } });
    boot.emit({ source: boot.parent, data: { type: 'enso-viz-theme', id: 1 } });
    boot.emit({ source: boot.parent, data: null });
    expect(boot.posted).toHaveLength(0);
  });
});

describe('壳页面转发', () => {
  it('放行导出请求与导出结果，其余消息仍按白名单转', () => {
    const shell = readFileSync(new URL('../../public/html-viz.html', import.meta.url), 'utf8');
    expect(shell).toContain("'enso-viz-save-image'");
    expect(shell).toContain("'enso-viz-image'");
    expect(shell).not.toContain('allow-same-origin');
  });
});

describe('parseVizFollowUpMessage 与密码脱敏', () => {
  it('校验合法 fill/send 跟进消息并默认使用 fill 模式', () => {
    expect(
      parseVizFollowUpMessage({
        type: 'enso-viz-followup',
        prompt: 'Explain the auth flow in node B',
      })
    ).toEqual({
      type: 'enso-viz-followup',
      prompt: 'Explain the auth flow in node B',
      mode: 'fill',
    });

    expect(
      parseVizFollowUpMessage({
        type: 'enso-viz-followup',
        prompt: 'Inspect retry backoff',
        mode: 'send',
        label: '  Retry   Node  ',
      })
    ).toEqual({
      type: 'enso-viz-followup',
      prompt: 'Inspect retry backoff',
      mode: 'send',
      label: 'Retry Node',
    });
  });

  it('拒绝非法形状、空提示、超长提示与非法 mode', () => {
    expect(parseVizFollowUpMessage(null)).toBeNull();
    expect(parseVizFollowUpMessage('enso-viz-followup')).toBeNull();
    expect(parseVizFollowUpMessage([])).toBeNull();
    expect(parseVizFollowUpMessage({ type: 'enso-viz-height', height: 100 })).toBeNull();
    expect(parseVizFollowUpMessage({ type: 'enso-viz-followup', prompt: '   ' })).toBeNull();
    expect(parseVizFollowUpMessage({ type: 'enso-viz-followup', prompt: 123 })).toBeNull();
    expect(
      parseVizFollowUpMessage({
        type: 'enso-viz-followup',
        prompt: 'a'.repeat(VIZ_FOLLOWUP_MAX_CHARS + 1),
      })
    ).toBeNull();
    expect(
      parseVizFollowUpMessage({
        type: 'enso-viz-followup',
        prompt: 'ok',
        mode: 'exec',
      })
    ).toBeNull();
    expect(
      parseVizFollowUpMessage({
        type: 'enso-viz-followup',
        prompt: 'ok',
        label: 42,
      })
    ).toBeNull();
  });

  it('宿主侧解析前脱敏密码输入框属性与常见密钥 token', () => {
    const parsed = parseVizFollowUpMessage({
      type: 'enso-viz-followup',
      prompt:
        'Check <input type="password" value="SuperSecret#99"> with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123 and sk-liveSecretToken123456 password=hunter2',
      label: 'api_key=ghp_1234567890abcdefghij123456',
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.prompt).not.toContain('SuperSecret#99');
    expect(parsed?.prompt).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(parsed?.prompt).not.toContain('sk-liveSecretToken123456');
    expect(parsed?.prompt).not.toContain('hunter2');
    expect(parsed?.prompt).toContain('[REDACTED]');
    expect(parsed?.label).not.toContain('ghp_1234567890abcdefghij123456');
    expect(parsed?.label).toContain('[REDACTED]');
  });

  it('redactVizFollowUpText 同步替换显式密码字段值（支持任意属性顺序）', () => {
    const out = redactVizFollowUpText(
      'Login failed for MyPass!2026 in <input value="RawPass777" name="pw" type="password">',
      ['MyPass!2026']
    );
    expect(out).not.toContain('MyPass!2026');
    expect(out).not.toContain('RawPass777');
    expect(out).toContain('value="[REDACTED]"');
  });

  it('沙箱 harness 在 postMessage 出沙箱前即脱敏 password 输入值与 token，并忽略密码框直接点击', () => {
    const doc = buildHtmlVizDocument({ code: '', theme: 'light' });
    const script = doc.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    if (!script) throw new Error('找不到 harness 脚本');

    const docListeners = new Map<string, ((event: unknown) => void)[]>();
    const posted: unknown[] = [];
    const parent = { postMessage: (m: unknown) => posted.push(m) };
    const passwordInput = {
      nodeType: 1,
      tagName: 'INPUT',
      type: 'password',
      value: 'TopSecretPass!42',
      getAttribute: (name: string) => (name === 'type' ? 'password' : null),
      hasAttribute: () => false,
      parentElement: null,
    };
    const tokenInput = {
      nodeType: 1,
      tagName: 'INPUT',
      type: 'text',
      name: 'api_token',
      value: 'tok_custom_99887766',
      getAttribute: (name: string) => (name === 'name' ? 'api_token' : null),
      hasAttribute: () => false,
      parentElement: null,
    };
    const field = (name: string, type: string, value: string) => ({
      ...tokenInput,
      type,
      name,
      value,
      getAttribute: (key: string) => (key === 'name' ? name : key === 'type' ? type : null),
    });
    const fields: unknown[] = [passwordInput, tokenInput];
    const nodeButton = {
      nodeType: 1,
      tagName: 'BUTTON',
      textContent: 'Inspect Cache (TopSecretPass!42)',
      getAttribute: (name: string) => {
        if (name === 'data-enso-followup') {
          return 'Explain cache miss using TopSecretPass!42 and tok_custom_99887766 with Bearer abcdefgh12345678';
        }
        if (name === 'data-enso-followup-mode') return 'send';
        return null;
      },
      hasAttribute: () => false,
      parentElement: null,
    };
    const sandboxWindow: Record<string, unknown> = {};
    const context = createContext({
      window: sandboxWindow,
      parent,
      document: {
        documentElement: {
          dataset: {} as Record<string, string>,
          style: { colorScheme: '', setProperty: () => {} },
        },
        body: null,
        querySelectorAll: () => fields,
        addEventListener: (type: string, fn: (event: unknown) => void) =>
          docListeners.set(type, [...(docListeners.get(type) ?? []), fn]),
      },
      addEventListener: () => {},
      String,
      Object,
      Math,
    });
    runInContext(script, context);

    const api = sandboxWindow.ensoViz as {
      followUp: (prompt: string, opts?: { mode?: string; label?: string }) => boolean;
    };
    expect(api).toBeDefined();
    expect(api.followUp('Debug auth with TopSecretPass!42 and sk-abcd1234efgh5678')).toBe(true);
    expect(posted[0]).toEqual({
      type: 'enso-viz-followup',
      prompt: 'Debug auth with [REDACTED] and [REDACTED]',
      mode: 'fill',
    });

    // 滑块、数字框与 author 之类普通字段不是密钥：其取值不能把正文里的数字、名字一起抹掉
    fields.splice(
      0,
      fields.length,
      field('max-tokens', 'range', '8'),
      field('token_budget', 'number', '80'),
      field('tokens', 'text', '4'),
      field('author', 'text', 'Bob')
    );
    api.followUp('Use 8 workers at 80% for 4 stages, as Bob asked');
    expect(posted.pop()).toMatchObject({
      prompt: 'Use 8 workers at 80% for 4 stages, as Bob asked',
    });
    fields.splice(0, fields.length, passwordInput, tokenInput);

    // 声明式点击节点触发 send 模式，同时出沙箱前已把密码输入与 Bearer token 脱敏
    for (const fn of docListeners.get('click') ?? []) fn({ target: nodeButton });
    expect(posted[1]).toEqual({
      type: 'enso-viz-followup',
      prompt: 'Explain cache miss using [REDACTED] and [REDACTED] with Bearer [REDACTED]',
      mode: 'send',
      label: 'Inspect Cache ([REDACTED])',
    });

    // 直接点击密码输入框不会外发消息
    const countBefore = posted.length;
    for (const fn of docListeners.get('click') ?? []) fn({ target: passwordInput });
    expect(posted).toHaveLength(countBefore);
  });
});
