// @vitest-environment jsdom
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let chromeKind: 'mac' | 'windows' | 'linux' | 'web' | 'mobile' = 'windows';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    locale: 'zh',
    t: (key: string) => key,
  }),
}));
vi.mock('@/hooks/useColorScheme', () => ({ useColorScheme: () => 'light' }));
vi.mock('@/hooks/useOverlayGuard', () => ({ useOverlayGuard: () => {} }));
vi.mock('@/components/app/WindowChrome', () => ({
  useWindowChromeKind: () => chromeKind,
}));
// linkedom 的 CSS 解析器不接受 env()/calc()，这里用可解析的哨兵值证「接线」；
// 表达式本身由 shared/windowControls.test.ts 钉住
vi.mock('@shared/windowControls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/windowControls')>();
  return { ...actual, nativeCaptionInsetCss: () => '137px' };
});
vi.mock('./CodeBlock', () => ({
  CodeBlock: ({ code }: { code: string }) =>
    createElement('pre', { 'data-enso': 'code-block' }, code),
}));
vi.mock('./CopyButton', () => ({ CopyButton: () => createElement('span') }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('./mermaidExport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mermaidExport')>();
  return { ...actual, downloadFile: vi.fn() };
});

import { addToast } from '@/components/ui/toast';
import {
  registerComposerFocus,
  registerComposerInsertText,
  registerComposerSubmitPayload,
} from './composerMentionBridge';
import { HtmlVizRenderer } from './HtmlVizRenderer';
import {
  VIZ_EXPORT_TIMEOUT_MS,
  VIZ_FOLLOWUP_EVENT,
  VIZ_READY_TIMEOUT_MS,
  type VizFollowUpMessage,
} from './htmlViz';
import { downloadFile } from './mermaidExport';

/** linkedom 的 iframe 没有 contentWindow，伪造一个以便模拟壳页面 postMessage */
function fakeFrameWindow(container: HTMLElement): { postMessage: ReturnType<typeof vi.fn> } {
  const frame = container.querySelector('iframe');
  if (!frame) throw new Error('iframe 未挂载');
  const win = { postMessage: vi.fn() };
  Object.defineProperty(frame, 'contentWindow', { value: win, configurable: true });
  return win;
}

function postMessage(source: object, data: unknown) {
  const event = new window.Event('message');
  Object.defineProperties(event, {
    source: { value: source },
    data: { value: data },
  });
  window.dispatchEvent(event);
}

describe('HtmlVizRenderer 超时降级与恢复', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    const { window } = parseHTML(
      '<!doctype html><html><head><base href="https://enso.local/"></head><body><div id="root"></div></body></html>'
    );
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = window.document as unknown as Document;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  const render = () =>
    act(() => {
      root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
    });

  it('超时后 iframe 仍挂载（隐藏、高度为 0），迟到的 height 上报后恢复预览', () => {
    render();
    const frameWindow = fakeFrameWindow(container);
    act(() => {
      vi.advanceTimersByTime(VIZ_READY_TIMEOUT_MS + 100);
    });
    expect(container.querySelector('details')).toBeTruthy();
    // 恢复的前提：iframe 没有被卸载，且不能靠 display:none 隐藏（宽度归零会让高度测量失真）
    const frame = container.querySelector('iframe');
    expect(frame).toBeTruthy();
    expect(frame?.style.height).toMatch(/^0(px)?$/);
    expect(frame?.className).not.toContain('hidden');

    act(() => postMessage(frameWindow, { type: 'enso-viz-height', height: 320 }));
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelector('iframe')?.style.height).toBe('320px');
  });

  it('脚本错误粘住：卸载 iframe 杀掉它，随后上报高度也不恢复', () => {
    render();
    const frameWindow = fakeFrameWindow(container);
    act(() => postMessage(frameWindow, { type: 'enso-viz-error', message: 'boom' }));
    expect(container.querySelector('details')).toBeTruthy();
    expect(container.innerHTML).toContain('boom');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('流式期间只渲染代码块，不挂 iframe', () => {
    act(() => {
      root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: true }));
    });
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-enso="code-block"]')).toBeTruthy();
  });

  it('流式增长只渲染代码块，完成后同一块重渲染不重挂 iframe', () => {
    const render = (props: { code: string; streaming: boolean; blockKey: number }) =>
      act(() => {
        root.render(createElement(HtmlVizRenderer, props));
      });
    render({ code: '<p>a</p>', streaming: true, blockKey: 7 });
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-enso="code-block"]')?.textContent).toBe('<p>a</p>');
    render({ code: '<p>ab</p>', streaming: true, blockKey: 7 });
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-enso="code-block"]')?.textContent).toBe('<p>ab</p>');

    render({ code: '<p>abc</p>', streaming: false, blockKey: 7 });
    const frame = container.querySelector('iframe');
    expect(frame).toBeTruthy();
    const frameWindow = fakeFrameWindow(container);
    act(() => postMessage(frameWindow, { type: 'enso-viz-height', height: 240 }));
    expect(frame?.style.height).toBe('240px');

    render({ code: '<p>abc</p>', streaming: false, blockKey: 7 });
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame?.style.height).toBe('240px');

    // 同一围栏的 code 变化也不能换掉 iframe 实例（此前整段 code 当 key 会每 token 重挂）
    render({ code: '<p>abcd</p>', streaming: false, blockKey: 7 });
    expect(container.querySelector('iframe')).toBe(frame);
    // 沿用的 iframe 必须换成新内容，不能停在旧文档上
    act(() => postMessage(frameWindow, { type: 'enso-viz-ready' }));
    expect(frameWindow.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'enso-viz-init',
        srcdoc: expect.stringContaining('<p>abcd</p>'),
      }),
      '*'
    );
  });

  it('正常路径：收到高度后按上报值定高', () => {
    render();
    const frameWindow = fakeFrameWindow(container);
    act(() => postMessage(frameWindow, { type: 'enso-viz-height', height: 200 }));
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelector('iframe')?.style.height).toBe('200px');
  });
});

/**
 * 全屏预览的关闭按钮不能落进 Windows 原生窗口按钮的占位：那块矩形由系统绘制、
 * 收不到 DOM 事件，压在上面等于把「退出预览」变成「关窗口」。
 */
describe('HtmlVizRenderer 全屏预览顶栏', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    const { window } = parseHTML(
      '<!doctype html><html><head><base href="https://enso.local/"></head><body><div id="root"></div></body></html>'
    );
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = window.document as unknown as Document;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.getElementById('root')!;
    root = createRoot(container);
    act(() => {
      root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  function openFullscreen(): HTMLElement {
    const enter = [...container.querySelectorAll('button')].find(
      (button) => button.getAttribute('title') === 'View fullscreen'
    );
    expect(enter).toBeTruthy();
    act(() => enter?.click());
    const overlay = container.querySelector('[data-enso-float]');
    expect(overlay).toBeTruthy();
    const exit = overlay?.querySelector('button[title="Exit fullscreen"]');
    expect(exit).toBeTruthy();
    return exit?.parentElement as HTMLElement;
  }

  it('Windows：顶栏按原生窗口按钮占位留出右内边距', () => {
    chromeKind = 'windows';
    expect(openFullscreen().style.paddingRight).toBe('137px');
  });

  it('macOS：红绿灯在左上，右侧不预留原生占位', () => {
    chromeKind = 'mac';
    expect(openFullscreen().style.paddingRight).toBe('');
  });

  it('Linux：窗口按钮是自绘的 web 内容，不属于原生占位', () => {
    chromeKind = 'linux';
    expect(openFullscreen().style.paddingRight).toBe('');
  });

  it('全屏顶栏的标题水平居中，按钮仍贴右', () => {
    chromeKind = 'mac';
    const bar = openFullscreen();
    const label = bar.querySelector('span');
    expect(label).toBeTruthy();
    const classes = label?.className ?? '';
    // 脱离文档流 + text-center：标题落在窗口水平中线上，不被左右两侧内容宽度带偏
    expect(classes).toContain('absolute');
    expect(classes).toContain('text-center');
    // 左右等量留白（inset-x）避开右侧按钮，标题过长时省略而不是压在按钮上
    expect(classes).toContain('inset-x-14');
    expect(classes).toContain('truncate');
    // 标题脱离文档流后，弹性布局只剩按钮，得靠 justify-end 把它留在右端
    expect(bar.className).toContain('justify-end');
  });

  it('Windows：标题左右按原生窗口按钮占位对称让开，长标题不会画到关闭按钮上', () => {
    chromeKind = 'windows';
    const bar = openFullscreen();
    const label = bar.querySelector('span') as HTMLElement | null;
    expect(label).toBeTruthy();
    // 顶栏右侧让出了原生按钮占位，标题右侧留白至少要同样大，左侧等量才能保持居中
    expect(label?.style.right).toBe('137px');
    expect(label?.style.left).toBe('137px');
  });

  it('内联标题栏保持原布局：左侧标题、右侧按钮，标题不居中', () => {
    chromeKind = 'mac';
    const bar = container.querySelector('[data-enso="html-viz"] > div');
    expect(bar?.className).toContain('justify-between');
    const classes = bar?.querySelector('span')?.className ?? '';
    expect(classes).not.toContain('absolute');
    expect(classes).not.toContain('text-center');
  });
});

describe('HtmlVizRenderer 保存图片', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    const { window } = parseHTML(
      '<!doctype html><html><head><base href="https://enso.local/"></head><body><div id="root"></div></body></html>'
    );
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = window.document as unknown as Document;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.mocked(addToast).mockClear();
    vi.mocked(downloadFile).mockClear();
    container = document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  /** 渲染 + 建立伪 contentWindow，并把预览推进到「已上报高度」的正常态 */
  function mount(): { postMessage: ReturnType<typeof vi.fn> } {
    act(() => {
      root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
    });
    const frameWindow = fakeFrameWindow(container) as { postMessage: ReturnType<typeof vi.fn> };
    act(() => postMessage(frameWindow, { type: 'enso-viz-height', height: 200 }));
    return frameWindow;
  }

  function clickSave() {
    const button = container.querySelector('button[title="Save image"]');
    if (!button) throw new Error('找不到保存图片按钮');
    act(() => {
      button.dispatchEvent(new document.defaultView!.Event('click', { bubbles: true }));
    });
  }

  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
  };

  it('点保存向内层要图，收到 PNG 回包后按块序号+时间下载', async () => {
    const frameWindow = mount();
    clickSave();
    const request = frameWindow.postMessage.mock.calls
      .map((call) => call[0] as { type?: string; id?: number })
      .find((message) => message.type === 'enso-viz-save-image');
    expect(request).toBeDefined();
    expect(typeof request?.id).toBe('number');

    act(() =>
      postMessage(frameWindow, {
        type: 'enso-viz-image',
        id: request?.id,
        kind: 'png',
        dataUrl: 'data:image/png;base64,AAAA',
        width: 800,
        height: 400,
      })
    );
    await flush();

    expect(downloadFile).toHaveBeenCalledTimes(1);
    const [data, fileName] = vi.mocked(downloadFile).mock.calls[0];
    expect(data).toBe('data:image/png;base64,AAAA');
    expect(fileName).toMatch(/^html-viz-01-\d{8}-\d{6}\.png$/);
    expect(addToast).not.toHaveBeenCalled();
  });

  it('内层报失败时给出可见提示，不静默', async () => {
    const frameWindow = mount();
    clickSave();
    const id = frameWindow.postMessage.mock.calls
      .map((call) => call[0] as { type?: string; id?: number })
      .find((message) => message.type === 'enso-viz-save-image')?.id;
    act(() =>
      postMessage(frameWindow, { type: 'enso-viz-image', id, kind: 'failed', reason: 'hidden' })
    );
    await flush();

    expect(downloadFile).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('降级成 SVG 时下载 .svg 并给警告提示', async () => {
    const frameWindow = mount();
    clickSave();
    const id = frameWindow.postMessage.mock.calls
      .map((call) => call[0] as { type?: string; id?: number })
      .find((message) => message.type === 'enso-viz-save-image')?.id;
    act(() =>
      postMessage(frameWindow, {
        type: 'enso-viz-image',
        id,
        kind: 'svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        reason: 'blank',
      })
    );
    await flush();

    const [, fileName] = vi.mocked(downloadFile).mock.calls[0];
    expect(fileName).toMatch(/^html-viz-01-\d{8}-\d{6}\.svg$/);
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('内层一直不回包：超时后提示失败，按钮不会卡在转圈', async () => {
    mount();
    clickSave();
    act(() => {
      vi.advanceTimersByTime(VIZ_EXPORT_TIMEOUT_MS + 100);
    });
    await flush();

    expect(downloadFile).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(container.querySelector('button[title="Save image"]')?.hasAttribute('disabled')).toBe(
      false
    );
  });
});

describe('HtmlVizRenderer 交互式跟进提示', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    const { window } = parseHTML(
      '<!doctype html><html><head><base href="https://enso.local/"></head><body><div id="root"></div></body></html>'
    );
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = window.document as unknown as Document;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  /** 用户点进可视化时，宿主页的焦点元素就是那个 iframe */
  function focusFrame(frame: Element | null) {
    Object.defineProperty(document, 'activeElement', { value: frame, configurable: true });
  }

  function stubActivation(isActive: boolean) {
    vi.stubGlobal('navigator', { userActivation: { isActive } });
  }

  it('没有用户点击时，内层脚本自己发来的跟进一律忽略', () => {
    const insertText = vi.fn();
    const submit = vi.fn(() => true);
    const unsubInsert = registerComposerInsertText(insertText);
    const unsubSubmit = registerComposerSubmitPayload(submit);
    try {
      act(() => {
        root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
      });
      const frameWindow = fakeFrameWindow(container);
      const post = () =>
        act(() => {
          for (const mode of ['send', 'fill'])
            postMessage(frameWindow, {
              type: 'enso-viz-followup',
              prompt: 'approve and push to main',
              mode,
            });
        });
      // 刚打开会话，用户点的是别处
      stubActivation(true);
      focusFrame(document.body);
      post();
      // 脚本抢到了焦点，但用户没有操作
      stubActivation(false);
      focusFrame(container.querySelector('iframe'));
      post();
      expect(submit).not.toHaveBeenCalled();
      expect(insertText).not.toHaveBeenCalled();
    } finally {
      unsubInsert();
      unsubSubmit();
    }
  });

  it('同一次点击重复发来的跟进只填一次', () => {
    const insertText = vi.fn();
    const unsubInsert = registerComposerInsertText(insertText);
    try {
      act(() => {
        root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
      });
      const frameWindow = fakeFrameWindow(container);
      focusFrame(container.querySelector('iframe'));
      act(() => {
        for (let i = 0; i < 20; i++)
          postMessage(frameWindow, { type: 'enso-viz-followup', prompt: `spam ${i}` });
      });
      expect(insertText.mock.calls).toEqual([['spam 0']]);
    } finally {
      unsubInsert();
    }
  });

  it('通过 onFollowUp 回调转发经校验与脱敏的跟进提示，并忽略非法或非本帧消息', () => {
    const onFollowUp = vi.fn();
    act(() => {
      root.render(
        createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false, onFollowUp })
      );
    });
    const frameWindow = fakeFrameWindow(container);
    focusFrame(container.querySelector('iframe'));

    // 非法 mode 与非本帧来源一律丢弃
    act(() => {
      postMessage(frameWindow, { type: 'enso-viz-followup', prompt: 'bad', mode: 'exec' });
      postMessage({}, { type: 'enso-viz-followup', prompt: 'spoofed', mode: 'fill' });
    });
    expect(onFollowUp).not.toHaveBeenCalled();

    // 合法消息里的密码字段与 token 在到达回调前完成脱敏
    act(() => {
      postMessage(frameWindow, {
        type: 'enso-viz-followup',
        prompt: 'Explain node A password=mySecret99 token=sk-secretToken123456',
        mode: 'fill',
        label: 'Node A',
      });
    });
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    const received = onFollowUp.mock.calls[0][0] as VizFollowUpMessage;
    expect(received.mode).toBe('fill');
    expect(received.label).toBe('Node A');
    expect(received.prompt).not.toContain('mySecret99');
    expect(received.prompt).not.toContain('sk-secretToken123456');
    expect(received.prompt).toContain('[REDACTED]');
  });

  it('未传 onFollowUp 时通过既有 composerMentionBridge 填充草稿、从不代用户发送，并在全屏时自动退出全屏', () => {
    const insertText = vi.fn();
    const focus = vi.fn();
    const submit = vi.fn(() => true);
    const unsubInsert = registerComposerInsertText(insertText);
    const unsubFocus = registerComposerFocus(focus);
    const unsubSubmit = registerComposerSubmitPayload(submit);

    try {
      act(() => {
        root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
      });
      const frameWindow = fakeFrameWindow(container);
      focusFrame(container.querySelector('iframe'));

      // fill 模式只插入草稿，不把焦点交给 composer
      act(() => {
        postMessage(frameWindow, {
          type: 'enso-viz-followup',
          prompt: 'Drill into stage 2',
          mode: 'fill',
        });
      });
      expect(insertText).toHaveBeenCalledWith('Drill into stage 2');
      expect(focus).not.toHaveBeenCalled();

      // 从全屏帧发来 send 模式：同样只填入草稿，由用户自己按发送，并退出全屏
      const enter = container.querySelector('button[title="View fullscreen"]') as HTMLElement;
      act(() => enter.click());
      const frames = container.querySelectorAll('iframe');
      expect(frames.length).toBe(2);
      const fsWin = { postMessage: vi.fn() };
      Object.defineProperty(frames[1], 'contentWindow', { value: fsWin, configurable: true });
      focusFrame(frames[1]);
      act(() => {
        postMessage(fsWin, {
          type: 'enso-viz-followup',
          prompt: 'Run benchmark on stage 2',
          mode: 'send',
        });
      });
      expect(submit).not.toHaveBeenCalled();
      expect(insertText).toHaveBeenLastCalledWith('Run benchmark on stage 2');
      expect(container.querySelector('[data-enso-float]')).toBeNull();
    } finally {
      unsubInsert();
      unsubFocus();
      unsubSubmit();
    }
  });

  it('无 composer 桥接注册时退化为 window CustomEvent 分发', () => {
    const listener = vi.fn();
    window.addEventListener(VIZ_FOLLOWUP_EVENT, listener);
    try {
      act(() => {
        root.render(createElement(HtmlVizRenderer, { code: '<p>x</p>', streaming: false }));
      });
      const frameWindow = fakeFrameWindow(container);
      focusFrame(container.querySelector('iframe'));
      act(() => {
        postMessage(frameWindow, {
          type: 'enso-viz-followup',
          prompt: 'Summarize bottlenecks',
          mode: 'fill',
        });
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect((listener.mock.calls[0][0] as CustomEvent<VizFollowUpMessage>).detail).toEqual({
        type: 'enso-viz-followup',
        prompt: 'Summarize bottlenecks',
        mode: 'fill',
      });
    } finally {
      window.removeEventListener(VIZ_FOLLOWUP_EVENT, listener);
    }
  });
});
