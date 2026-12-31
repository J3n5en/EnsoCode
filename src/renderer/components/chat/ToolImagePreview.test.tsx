import { REMOTE_LOCAL_IMAGE_PREFIX_KEY } from '@shared/localImage';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';
import { ImageViewResult, ToolImagePreview } from './ToolImagePreview';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
const settings = vi.hoisted(() => ({ autoExpandImageViews: true, uiStyle: 'default' }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({
      projects: [],
      compactReadOnlyTools: false,
      expandLiveEdits: true,
      autoExpandImageViews: settings.autoExpandImageViews,
      uiStyle: settings.uiStyle,
    }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: object) => unknown) =>
    select({ conversations: {}, selectConversation: () => undefined }),
}));
vi.mock('@/stores/secretary', () => ({
  useSecretaryStore: (select: (state: object) => unknown) =>
    select({ secretary: { board: { todos: [] }, proposals: {} }, resolving: {} }),
}));
vi.mock('./Markdown', () => ({ Markdown: () => null }));

const image = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };
const output = JSON.stringify({
  path: '/tmp/shot.png',
  size: 2048,
  width: 1280,
  height: 720,
  mimeType: 'image/png',
});

afterEach(() => {
  settings.autoExpandImageViews = true;
  settings.uiStyle = 'default';
});

describe('image_view 详情', () => {
  it('液态玻璃将尺寸、大小、放大入口放在同一张可点击缩略图内', () => {
    settings.uiStyle = 'liquid-glass';
    const html = renderToStaticMarkup(createElement(ImageViewResult, { image, output }));
    const { document } = parseHTML(html);
    const caption = document.querySelector('[data-ui-slot="tool-media-zoom"]');
    expect(caption?.textContent).toContain('1280 × 720 · 2 KB');
    expect(caption?.textContent).toContain('Zoom in');
    expect(caption?.closest('button')?.querySelector('img')?.getAttribute('alt')).toBe(
      '/tmp/shot.png'
    );
    expect(html).not.toContain('local-image:');
  });

  it('玻璃预览保留导入图片的备用文件名，不伪造缺失的尺寸或文件大小', () => {
    settings.uiStyle = 'liquid-glass';
    const html = renderToStaticMarkup(
      createElement(ImageViewResult, {
        image,
        output: null,
        fallbackPath: 'docs/readme/chat.png',
      })
    );
    expect(html).toContain('alt="docs/readme/chat.png"');
    expect(html).toContain('Zoom in');
    expect(html).not.toContain(' × ');
  });

  it('用结果里的图片字节出缩略图，下方列路径、像素尺寸和大小', () => {
    const html = renderToStaticMarkup(createElement(ImageViewResult, { image, output }));
    expect(html).toContain(`src="data:image/png;base64,${image.data}"`);
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('max-h-64');
    expect(html).toContain('object-contain');
    expect(html).toContain('/tmp/shot.png');
    expect(html).toContain('1280 × 720');
    expect(html).toContain('2 KB');
  });

  it('结果里没有图片字节时显示占位文字，不按回报的路径回头读宿主文件', () => {
    const html = renderToStaticMarkup(createElement(ImageViewResult, { output }));
    expect(html).toContain('Image unavailable');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('local-image');
  });

  it('既没有图片也没有路径时显示文字，不出破图', () => {
    const html = renderToStaticMarkup(createElement(ToolImagePreview, { alt: 'x' }));
    expect(html).toContain('Image unavailable');
    expect(html).not.toContain('<img');
  });
});

describe('远程客户端取图', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[REMOTE_LOCAL_IMAGE_PREFIX_KEY];
  });

  it('远程桌面里也只用随消息到达的字节，不经 /desk/li 隧道按路径取宿主文件', () => {
    (globalThis as Record<string, unknown>)[REMOTE_LOCAL_IMAGE_PREFIX_KEY] = '/desk/li/pair-1/';
    const withBytes = renderToStaticMarkup(createElement(ImageViewResult, { image, output }));
    expect(withBytes).toContain(`src="data:image/png;base64,${image.data}"`);
    expect(withBytes).not.toContain('/desk/li/');

    const withoutBytes = renderToStaticMarkup(createElement(ImageViewResult, { output }));
    expect(withoutBytes).not.toContain('/desk/li/');
    expect(withoutBytes).not.toContain('<img');
    expect(withoutBytes).toContain('Image unavailable');
  });
});

function imageViewItem(state: 'ok' | 'error', withImage: boolean): TimelineItem {
  return {
    kind: 'tool',
    key: `iv-${state}`,
    name: 'image_view',
    summary: '/tmp/shot.png',
    output: state === 'ok' ? output : 'path is out of scope',
    state,
    edits: null,
    writeContent: null,
    todos: null,
    durationMs: 1,
    agentMeta: null,
    ...(withImage ? { image } : {}),
  } as TimelineItem;
}

describe('image_view 的图默认摆在时间线上', () => {
  it.each([false, true])('secretarySession=%s：成功行默认展开出图', (secretarySession) => {
    const html = renderToStaticMarkup(
      createElement(TimelineRow, { item: imageViewItem('ok', true), secretarySession })
    );
    expect(html).toContain(`src="data:image/png;base64,${image.data}"`);
    expect(html).toContain('max-h-64');
    expect(html).toContain(secretarySession ? 'data-enso="tool-card"' : 'data-enso="tool-row"');
  });

  it.each([false, true])(
    'secretarySession=%s：失败行只显示错误文字，不出图',
    (secretarySession) => {
      const html = renderToStaticMarkup(
        createElement(TimelineRow, { item: imageViewItem('error', false), secretarySession })
      );
      expect(html).toContain(secretarySession ? 'data-enso="tool-card"' : 'data-enso="tool-row"');
      if (!secretarySession) expect(html).toContain('path is out of scope');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('Image unavailable');
    }
  );
});

describe('收起与直播到达', () => {
  afterEach(() => vi.unstubAllGlobals());

  function mount() {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const container = dom.document.getElementById('root') as unknown as HTMLElement;
    const root = createRoot(container);
    const render = (item: TimelineItem, secretarySession: boolean) =>
      act(async () => root.render(createElement(TimelineRow, { item, secretarySession })));
    return { container, root, render };
  }

  const running = (): TimelineItem =>
    ({ ...imageViewItem('ok', false), state: 'running', output: null }) as TimelineItem;

  it.each([
    [false, 'button'],
    [true, '[data-enso="tool-card-expand"]'],
  ])(
    'secretarySession=%s：结果后到也展开；点行头收起后，同一行再投影不再弹开',
    async (secretarySession, header) => {
      const { container, root, render } = mount();
      await render(running(), secretarySession);
      expect(container.querySelector('img')).toBeNull();

      await render(imageViewItem('ok', true), secretarySession);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        `data:image/png;base64,${image.data}`
      );

      await act(async () => (container.querySelector(header) as unknown as HTMLElement).click());
      expect(container.querySelector('img')).toBeNull();

      await render(
        { ...imageViewItem('ok', true), durationMs: 2 } as TimelineItem,
        secretarySession
      );
      expect(container.querySelector('img')).toBeNull();
      await act(async () => root.unmount());
    }
  );

  it.each([false, true])(
    'secretarySession=%s：关闭 autoExpandImageViews 后默认是带元信息的紧凑占位，点击占位展开，点行头收回占位',
    async (secretarySession) => {
      settings.autoExpandImageViews = false;
      const { container, root, render } = mount();
      await render(imageViewItem('ok', true), secretarySession);
      expect(container.querySelector('img')).toBeNull();

      const placeholder = container.querySelector(
        '[data-enso="image-view-placeholder"]'
      ) as HTMLElement | null;
      expect(placeholder).not.toBeNull();
      expect(placeholder?.textContent).toContain('shot.png');
      expect(placeholder?.textContent).toContain('1280 × 720');
      expect(placeholder?.textContent).toContain('2 KB');

      await act(async () => placeholder?.click());
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        `data:image/png;base64,${image.data}`
      );
      expect(container.querySelector('[data-enso="image-view-placeholder"]')).toBeNull();

      const header = secretarySession
        ? '[data-enso="tool-card-expand"]'
        : '[data-enso="tool-row"] button';
      await act(async () => (container.querySelector(header) as unknown as HTMLElement).click());
      expect(container.querySelector('img')).toBeNull();
      expect(container.querySelector('[data-enso="image-view-placeholder"]')).not.toBeNull();
      await act(async () => root.unmount());
    }
  );

  it('关闭 autoExpandImageViews 不影响 MCP 截图等其他工具结果图', () => {
    settings.autoExpandImageViews = false;
    const item = {
      ...imageViewItem('ok', true),
      key: 'shot',
      name: 'mcp__srv__take_screenshot',
      output: 'Took a screenshot',
    } as TimelineItem;
    const html = renderToStaticMarkup(createElement(TimelineRow, { item }));
    expect(html).toContain(`src="data:image/png;base64,${image.data}"`);
    expect(html).not.toContain('data-enso="image-view-placeholder"');
    settings.autoExpandImageViews = true;
  });
});
