/** 右侧面板顶栏行按钮：全部只显示图标不显示文字，保留 Tooltip（title）与 aria-label。 */
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SidePanelCloseButton,
  SidePanelCollapseButton,
  SidePanelFullscreenButton,
} from './sidePanelHeaderClose';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const textOf = (markup: string) =>
  (parseHTML(`<div>${markup}</div>`).document.querySelector('div')?.textContent ?? '').trim();

describe('折叠/展开右侧面板按钮', () => {
  it('常显面板图标，不再换成需要 hover 的「…」，保留 Tooltip 与 aria-label', () => {
    const markup = renderToStaticMarkup(<SidePanelCollapseButton onClick={() => {}} />);
    expect(markup).toContain('aria-label="Toggle side panel"');
    expect(markup).toContain('title="Toggle side panel"');
    expect(markup).toContain('lucide-panel-right');
    expect(markup).not.toContain('lucide-ellipsis');
    expect(markup).not.toContain('group-hover');
    expect(markup).not.toContain('group-focus-within');
    expect(textOf(markup)).toBe('');
  });
});

describe('全屏按钮', () => {
  it('未全屏显示放大图标与 Expand side panel，只有图标无文字', () => {
    const markup = renderToStaticMarkup(
      <SidePanelFullscreenButton fullscreen={false} onClick={() => {}} />
    );
    expect(markup).toContain('aria-label="Expand side panel"');
    expect(markup).toContain('title="Expand side panel"');
    expect(markup).toContain('lucide-maximize-2');
    expect(markup).not.toContain('lucide-minimize-2');
    expect(textOf(markup)).toBe('');
  });

  it('全屏时显示退出图标与 Exit side panel fullscreen', () => {
    const markup = renderToStaticMarkup(
      <SidePanelFullscreenButton fullscreen onClick={() => {}} />
    );
    expect(markup).toContain('aria-label="Exit side panel fullscreen"');
    expect(markup).toContain('title="Exit side panel fullscreen"');
    expect(markup).toContain('lucide-minimize-2');
    expect(markup).not.toContain('lucide-maximize-2');
    expect(textOf(markup)).toBe('');
  });
});

describe('按钮交互', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.document.getElementById('root') as unknown as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('收起/展开按钮点一次调用一次', async () => {
    const onClick = vi.fn();
    await act(async () => root.render(<SidePanelCollapseButton onClick={onClick} />));
    const button = container.querySelector('button');
    expect(button?.getAttribute('aria-label')).toBe('Toggle side panel');
    await act(async () => button?.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('全屏按钮点一次调用一次', async () => {
    const onClick = vi.fn();
    await act(async () =>
      root.render(<SidePanelFullscreenButton fullscreen={false} onClick={onClick} />)
    );
    const button = container.querySelector('button');
    expect(button?.getAttribute('aria-label')).toBe('Expand side panel');
    await act(async () => button?.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('窄屏关闭按钮带清晰的关闭语义，点一次就调用一次关闭', async () => {
    const onClick = vi.fn();
    await act(async () => root.render(<SidePanelCloseButton onClick={onClick} />));
    const button = container.querySelector(
      'button[aria-label="Close side panel"]'
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button?.getAttribute('title')).toBe('Close side panel');
    expect(button?.querySelector('svg.lucide-x')).not.toBeNull();
    expect(button?.textContent?.trim()).toBe('');
    await act(async () => button?.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
