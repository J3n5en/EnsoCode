import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let chromeKind: 'mac' | 'windows' | 'linux' | 'web' | 'mobile' = 'windows';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ locale: 'zh', t: (key: string) => key }),
}));
vi.mock('@/hooks/useColorScheme', () => ({ useColorScheme: () => 'light' }));
vi.mock('@/hooks/useOverlayGuard', () => ({ useOverlayGuard: () => {} }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/components/app/WindowChrome', () => ({
  useWindowChromeKind: () => chromeKind,
}));
// linkedom 的 CSS 解析器不接受 env()/calc()，这里用可解析的哨兵值证「接线」；
// 表达式本身由 shared/windowControls.test.ts 钉住
vi.mock('@shared/windowControls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/windowControls')>();
  return { ...actual, nativeCaptionInsetCss: () => '137px' };
});
vi.mock('./mermaidSvg', () => ({
  MERMAID_OFFSCREEN_HOST_STYLE: 'position:absolute;left:-9999px',
  mermaidConfig: () => ({}),
  decorateMermaidSvg: (svg: string) => svg,
  neutralizeMermaidLinks: (svg: string) => svg,
}));
vi.mock('mermaid', () => ({
  default: {
    initialize: () => {},
    render: async () => ({ svg: '<svg data-enso="mermaid-svg"></svg>' }),
  },
}));

import { MermaidRenderer } from './MermaidRenderer';

/**
 * 全屏预览的关闭按钮不能落进 Windows 原生窗口按钮的占位：那块矩形由系统绘制、
 * 收不到 DOM 事件，压在上面等于把「退出预览」变成「关窗口」。
 */
describe('MermaidRenderer 全屏预览顶栏', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    const { window } = parseHTML(
      '<!doctype html><html><head><base href="https://enso.local/"></head><body><div id="root"></div></body></html>'
    );
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = window.document as unknown as Document;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0)
    );
    container = document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  async function openFullscreen(): Promise<HTMLElement> {
    await act(async () => {
      root.render(createElement(MermaidRenderer, { code: 'graph TD;A-->B' }));
    });
    // mermaid 渲染是异步的：svg 状态写回后才有全屏入口
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const enter = [...container.querySelectorAll('button')].find(
      (button) => button.getAttribute('title') === 'View fullscreen'
    );
    expect(enter).toBeTruthy();
    await act(async () => {
      enter?.click();
    });
    // 内联视图在这一步也画了「退出全屏」按钮，必须取浮层自己的那颗
    const overlay = container.querySelector('[data-enso-float]');
    expect(overlay).toBeTruthy();
    const exit = overlay?.querySelector('button[title="Exit fullscreen"]');
    expect(exit).toBeTruthy();
    return exit?.parentElement as HTMLElement;
  }

  it('Windows：顶栏按原生窗口按钮占位留出右内边距', async () => {
    chromeKind = 'windows';
    const header = await openFullscreen();
    expect(header.style.paddingRight).toBe('137px');
  });

  it('macOS：红绿灯在左上，右侧不预留原生占位', async () => {
    chromeKind = 'mac';
    const header = await openFullscreen();
    expect(header.style.paddingRight).toBe('');
  });

  it('Linux：窗口按钮是自绘的 web 内容，不属于原生占位', async () => {
    chromeKind = 'linux';
    const header = await openFullscreen();
    expect(header.style.paddingRight).toBe('');
  });
});
