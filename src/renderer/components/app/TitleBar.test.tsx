import type { RemoteApi } from '@shared/remoteBridge';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TitleBar } from './TitleBar';

// SSR 渲染只需要 env.platform；useWindowMaximized 的 effect 不在服务端跑
vi.stubGlobal('window', {
  electronAPI: { env: { platform: 'darwin' }, remote: undefined },
});
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
let mobile = false;
vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => mobile }));

const remoteBrowserStub: RemoteApi = {
  isLeader: () => true,
  onLeaderChanged: () => () => {},
  upload: async () => null,
  localImagePrefix: '',
};

const setPlatform = (platform: 'darwin' | 'win32' | 'linux') => {
  window.electronAPI.env.platform = platform;
};
const render = (props: Parameters<typeof TitleBar>[0]) =>
  renderToStaticMarkup(createElement(TitleBar, props));
const centered = createElement('div', { 'data-testid': 'mode-switch' });

describe('TitleBar centered content', () => {
  it('centers over the entire window while reserving native controls only for actions', () => {
    setPlatform('win32');
    const html = render({ centered });
    expect(html).toContain('padding-right:');
    expect(html).not.toContain('style="right:');
  });
  it('renders centered content as an overlay sibling of title and actions', () => {
    setPlatform('win32');
    const html = render({
      title: 'EnsoCode',
      centered,
      actions: createElement('button', { type: 'button' }, 'act'),
    });
    // 居中覆盖层：绝对定位铺满、自身不可点，内部内容可点且不参与拖拽
    expect(html).toContain('absolute inset-0 flex items-center justify-center');
    expect(html).toContain('pointer-events-auto');
    expect(html).toContain('data-testid="mode-switch"');
    // 标题不被居中内容替换，仍在左侧
    expect(html).toContain('EnsoCode');
    expect(html).toContain('act');
  });

  it('keeps the window drag region under the overlay', () => {
    setPlatform('win32');
    const html = render({ title: 'EnsoCode', centered });
    // 覆盖层 pointer-events:none，空处仍可拖动窗口
    expect(html).toContain('pointer-events-none absolute inset-0');
    expect(html).toContain('no-drag');
  });

  it('macOS: hides the title beside traffic lights when centered', () => {
    setPlatform('darwin');
    const html = render({ title: 'EnsoCode', centered });
    expect(html).toContain('data-testid="mode-switch"');
    expect(html).not.toContain('EnsoCode');
    // 红绿灯预留仍在
    expect(html).toContain('pl-[84px]');
  });

  it('leading still replaces the title and stays left (no centering)', () => {
    setPlatform('win32');
    const html = render({
      title: 'EnsoCode',
      leading: createElement('span', { 'data-testid': 'lead' }),
    });
    expect(html).toContain('data-testid="lead"');
    expect(html).not.toContain('absolute inset-0');
    expect(html).not.toContain('EnsoCode');
  });

  it('preserves titles and platform-specific caption controls', () => {
    setPlatform('darwin');
    const html = render({ title: 'Settings' });
    expect(html).toContain('Settings');
    expect(html).not.toContain('absolute inset-0');
    // macOS 不渲染自绘窗口控制
    expect(html).not.toContain('aria-label="Close"');
    setPlatform('win32');
    const win = render({ title: 'Settings' });
    expect(win).not.toContain('aria-label="Close"');
    expect(win).not.toContain('aria-label="Maximize"');
    expect(win).toContain('data-native-window-controls="true"');
    setPlatform('linux');
    expect(render({ title: 'Settings' })).toContain('aria-label="Close"');
  });
});

describe('TitleBar drag region', () => {
  // macOS 原生命中测试不认 drag 祖先里的 no-drag 例外：拖拽区只能是不包含任何可交互元素的独立空元素
  const dragSpacer = /<div aria-hidden="true" class="drag-region[^"]*"><\/div>/;
  const leading = createElement('button', { type: 'button', 'data-testid': 'lead' });
  const actions = createElement('button', { type: 'button' }, 'act');

  it.each(['darwin', 'win32', 'linux'] as const)(
    '%s: header itself is not draggable and an empty spacer carries the drag',
    (platform) => {
      setPlatform(platform);
      const html = render({ leading, actions });
      const header = html.match(/<header[^>]*>/)?.[0] ?? '';
      expect(header).not.toContain('drag-region');
      expect(html).toMatch(dragSpacer);
      expect(html.match(/drag-region/g)).toHaveLength(1);
    }
  );

  it('spacer fills the gap between leading and actions without overlapping them', () => {
    setPlatform('darwin');
    const html = render({ leading, actions });
    expect(html.match(dragSpacer)?.[0]).toContain('flex-1');
    expect(html.indexOf('data-testid="lead"')).toBeLessThan(html.search(dragSpacer));
    expect(html.search(dragSpacer)).toBeLessThan(html.indexOf('>act<'));
  });
});

describe('TitleBar on narrow viewports', () => {
  it('remote browser drops traffic-light inset, native caption inset and custom caption buttons', () => {
    mobile = true;
    window.electronAPI.remote = remoteBrowserStub;
    try {
      setPlatform('darwin');
      const mac = render({ title: 'EnsoCode', centered });
      expect(mac).not.toContain('pl-[84px]');
      expect(mac).toContain('EnsoCode');
      setPlatform('win32');
      const win = render({ title: 'EnsoCode', centered });
      expect(win).not.toContain('data-native-window-controls');
      expect(win).not.toContain('padding-right');
      setPlatform('linux');
      expect(render({ title: 'EnsoCode' })).not.toContain('aria-label="Close"');
    } finally {
      window.electronAPI.remote = undefined;
      mobile = false;
    }
  });

  it('remote browser keeps the right-edge actions off the screen edge (same inset as macOS)', () => {
    mobile = true;
    window.electronAPI.remote = remoteBrowserStub;
    try {
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        setPlatform(platform);
        const header = render({ title: 'EnsoCode', actions }).match(/<header[^>]*>/)?.[0] ?? '';
        expect(header).toMatch(/\bpr-3\b/);
      }
    } finally {
      window.electronAPI.remote = undefined;
      mobile = false;
    }
  });

  it.each(['win32', 'linux'] as const)(
    '%s: narrow windows lay the centered content out in flow so it cannot cover the actions',
    (platform) => {
      setPlatform(platform);
      const props = {
        leading: createElement('button', { type: 'button' }, 'menu'),
        centered,
        actions: createElement('button', { type: 'button' }, 'act'),
      };
      expect(render(props)).toContain('absolute inset-0');
      mobile = true;
      try {
        const html = render(props);
        expect(html).not.toContain('absolute inset-0');
        const order = ['>menu<', 'data-testid="mode-switch"', '>act<'].map((s) => html.indexOf(s));
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(order).not.toContain(-1);
        // 两侧各留一段空的拖拽区
        expect(
          html.match(/<div aria-hidden="true" class="drag-region[^"]*"><\/div>/g)
        ).toHaveLength(2);
      } finally {
        mobile = false;
      }
    }
  );

  it('macOS and remote browsers keep the centered overlay on narrow viewports', () => {
    mobile = true;
    try {
      setPlatform('darwin');
      expect(render({ centered })).toContain('absolute inset-0');
      window.electronAPI.remote = remoteBrowserStub;
      setPlatform('win32');
      expect(render({ centered })).toContain('absolute inset-0');
    } finally {
      window.electronAPI.remote = undefined;
      mobile = false;
    }
  });

  it('native desktop windows keep OS window controls and insets on narrow viewports', () => {
    mobile = true;
    window.electronAPI.remote = undefined;
    try {
      setPlatform('darwin');
      const mac = render({ title: 'EnsoCode', centered });
      expect(mac).toContain('pl-[84px]');
      expect(mac).not.toContain('EnsoCode');
      setPlatform('win32');
      const win = render({ title: 'EnsoCode', centered });
      expect(win).toContain('data-native-window-controls="true"');
      expect(win).toContain('padding-right:');
      setPlatform('linux');
      const linux = render({ title: 'EnsoCode', actions });
      expect(linux).toContain('aria-label="Close"');
      const linuxHeader = linux.match(/<header[^>]*>/)?.[0] ?? '';
      expect(linuxHeader).not.toMatch(/\bpr-3\b/);
    } finally {
      window.electronAPI.remote = undefined;
      mobile = false;
    }
  });

  it('linux desktop keeps its caption buttons flush with the window edge', () => {
    setPlatform('linux');
    const header = render({ title: 'EnsoCode', actions }).match(/<header[^>]*>/)?.[0] ?? '';
    expect(header).not.toMatch(/\bpr-3\b/);
  });
});

const actions = createElement('button', { type: 'button' }, 'act');
