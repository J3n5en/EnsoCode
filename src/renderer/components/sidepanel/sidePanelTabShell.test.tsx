/** 图标、标题、pin/unpin 与 × 参与同一 flex 布局并保持固定 gap：短标题不压字、长标题截断。
 *  shell 还必须把 ref/className/...rest 透传到根 div，否则 ContextMenuTrigger 的右键菜单失效。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { SidePanelTabShell } from './sidePanelTabShell';

/** 与 SidePanel.tsx 的 SidePanelTab 同构的 props：flex 操作组内的 pin/unpin 与 × 按钮 */
const tabUnderTest = (pinned: boolean, onToggle?: () => void) => (
  <SidePanelTabShell
    panelId="changes"
    active={false}
    pinned={pinned}
    icon={<i data-test-icon />}
    title={<span className="min-w-0 max-w-32 truncate">enso-code</span>}
    pinHoverButton={
      <button
        type="button"
        aria-label={pinned ? 'Unpin default tab' : 'Pin as default tab'}
        aria-pressed={pinned}
        title={pinned ? 'Unpin default tab' : 'Pin as default tab'}
        className="relative"
        onClick={onToggle}
      />
    }
    closeButton={<button type="button" aria-label="close" className="relative" />}
  />
);

const shell = (pinned: boolean) => renderToStaticMarkup(tabUnderTest(pinned));

describe('tab 操作组参与 flex 布局', () => {
  it('图标、标题与操作组固定 gap，操作组在流内、不覆盖标题', () => {
    for (const html of [shell(false), shell(true)]) {
      const rootTag = html.slice(0, html.indexOf('>') + 1);
      expect(rootTag).toContain('gap-1.5');
      expect(html).toContain('data-side-tab-overlay');
      expect(html).not.toContain('absolute inset-y-0 right-0');
      expect(html).not.toContain('pointer-events-none absolute');
      expect(html).not.toContain('bg-linear-to-l');
      expect(html).not.toContain('right-[');
      expect(html).toMatch(
        /data-side-tab-overlay[^>]*class="[^"]*flex shrink-0 items-center gap-1\.5/
      );
    }
  });

  it('操作组内 pin/unpin 与 × 相邻且同 gap，× 是最后一个子节点', () => {
    const { document } = parseHTML(`<div>${shell(true)}</div>`);
    const overlay = document.querySelector('[data-side-tab-overlay]');
    expect(overlay?.children).toHaveLength(2);
    expect(overlay?.lastElementChild?.getAttribute('aria-label')).toBe('close');
    expect(overlay?.firstElementChild?.getAttribute('aria-label')).toBe('Unpin default tab');
  });

  it('sidepanel-dock.css 不为 tab 预留右侧 padding', () => {
    const css = readFileSync(resolve(__dirname, 'sidepanel-dock.css'), 'utf8');
    const blocks = css.match(/\[data-side-tab\][^{]*\{[^}]*\}/g) ?? [];
    for (const block of blocks) {
      expect(block).not.toMatch(/padding-(right|inline-end)/);
    }
    // 历史回归：2.75rem 预留曾撑宽 pinned tab
    expect(css).not.toContain('2.75rem');
  });
});

/**
 * 触屏（手机/iPad PWA）没有 hover：Tailwind 的 group-hover 包在 @media (hover: hover) 里永不命中，
 * overlay 里的 × 一直 pointer-events:none；globals.css 窄屏触屏规则还会把它强制显形（看得见点不着）。
 * 触屏契约放在 sidepanel-dock.css 的 @media (pointer: coarse)：激活 tab 常显可点的 ×，
 * 其余操作不显示。操作组在 flex 流内，无需额外右侧 padding。
 */
describe('触屏：激活 tab 的 × 一次点击可关', () => {
  type Rule = { selector: string; body: string; media: string[] };
  const rules = (): Rule[] => {
    const css = readFileSync(resolve(__dirname, 'sidepanel-dock.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      ''
    );
    const out: Rule[] = [];
    const stack: string[] = [];
    let buf = '';
    for (const ch of css) {
      if (ch === '{') {
        stack.push(buf.trim());
        buf = '';
      } else if (ch === '}') {
        const head = stack.pop() ?? '';
        if (!head.startsWith('@')) {
          for (const selector of head.split(',').map((s) => s.trim())) {
            out.push({ selector, body: buf, media: stack.filter((s) => s.startsWith('@media')) });
          }
        }
        buf = '';
      } else {
        buf += ch;
      }
    }
    return out;
  };
  const coarse = (r: Rule) => r.media.some((m) => m.includes('pointer: coarse'));
  /** 类、属性、伪类个数：须高过 globals.css 的 `.opacity-0[class*="group-hover"]`（2 个） */
  const weight = (selector: string) => (selector.match(/\.[\w-]|\[|:(?!:)/g) ?? []).length;

  it('shell 标记 overlay，× 是 overlay 的最后一个子节点（CSS 契约依赖此结构）', () => {
    const { document } = parseHTML(`<div>${shell(true)}</div>`);
    const overlay = document.querySelector('[data-side-tab-overlay]');
    expect(overlay).not.toBeNull();
    expect(overlay?.lastElementChild?.getAttribute('aria-label')).toBe('close');
  });

  it('触屏下激活 tab 的 × 常显且接收点击，权重盖过窄屏触屏的强制显形规则', () => {
    const close = rules().filter(
      (r) =>
        coarse(r) &&
        r.selector.includes('[data-side-tab][data-active]') &&
        r.selector.includes('[data-side-tab-overlay] > :last-child')
    );
    expect(close.some((r) => /pointer-events:\s*auto/.test(r.body))).toBe(true);
    expect(close.some((r) => /opacity:\s*1/.test(r.body))).toBe(true);
    for (const r of close) expect(weight(r.selector)).toBeGreaterThan(2);
  });

  it('触屏下非激活 tab 与 pin/unpin 浮出按钮不显示，避免看得见点不着', () => {
    const all = rules().filter(coarse);
    const hiddenOverlay = all.find(
      (r) =>
        /\[data-side-tab\]\s+\[data-side-tab-overlay\]$/.test(r.selector) &&
        /display:\s*none/.test(r.body)
    );
    expect(hiddenOverlay).toBeDefined();
    expect(weight(hiddenOverlay?.selector ?? '')).toBeGreaterThan(2);
    const others = all.find(
      (r) =>
        r.selector.includes('[data-side-tab-overlay] > :not(:last-child)') &&
        /display:\s*none/.test(r.body)
    );
    expect(others).toBeDefined();
  });

  it('触屏不再为 tab 额外预留右侧 padding（操作组参与 flex 布局）', () => {
    const padded = rules().filter(
      (r) => /\[data-side-tab\]/.test(r.selector) && /padding-(right|inline-end)/.test(r.body)
    );
    expect(padded).toHaveLength(0);
  });
});

describe('真实 DOM 回归', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('navigator', { userAgent: 'Windows' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.document.getElementById('root') as unknown as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  const buttons = (label: string) =>
    [...container.querySelectorAll(`button[aria-label="${label}"]`)] as HTMLButtonElement[];

  it('ref/className/onContextMenu 透传到根 div：真实 ContextMenuTrigger 右键能打开菜单', async () => {
    const onContextMenu = vi.fn();
    let outerRef: HTMLDivElement | null = null;
    let innerRef: HTMLDivElement | null = null;
    await act(async () =>
      root.render(
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <SidePanelTabShell
                panelId="changes"
                active={false}
                pinned={false}
                icon={<i data-test-icon />}
                title={<span>enso-code</span>}
                closeButton={<button type="button" aria-label="close" />}
                className="test-extra-class"
                onContextMenu={onContextMenu}
                ref={(node) => {
                  outerRef = node;
                }}
                tabRef={(node) => {
                  innerRef = node;
                }}
              />
            }
          />
          <ContextMenuPopup>
            <ContextMenuItem>Close</ContextMenuItem>
          </ContextMenuPopup>
        </ContextMenu>
      )
    );
    const tab = container.querySelector('[data-side-tab]') as HTMLDivElement | null;
    expect(tab).not.toBeNull();
    expect(tab?.className).toContain('test-extra-class');
    // Trigger 通过 render 注入的 data-slot 必须落到根 div（...rest 透传）
    expect(tab?.getAttribute('data-slot')).toBe('context-menu-trigger');
    // 外部 ref（ContextMenuTrigger 注入的那类）与内部 tabRef 都指向同一个根节点
    expect(outerRef).toBe(tab);
    expect(innerRef).toBe(tab);
    await act(async () => {
      tab?.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(onContextMenu).toHaveBeenCalled();
    // base-ui 的 Popup 在 linkedom 下不真正挂载，但 Trigger 翻入 open 态
    // （data-popup-open）即证明右键事件穿过 shell 真正打开了菜单
    expect(tab?.hasAttribute('data-popup-open')).toBe(true);
  });

  it('pinned：操作组内并排 Unpin（aria-pressed=true）与 ×，全 DOM 只有一个 Unpin 按钮', async () => {
    const onToggle = vi.fn();
    await act(async () => root.render(tabUnderTest(true, onToggle)));
    const unpin = buttons('Unpin default tab');
    expect(unpin).toHaveLength(1);
    expect(unpin[0]?.getAttribute('aria-pressed')).toBe('true');
    const close = buttons('close');
    expect(close).toHaveLength(1);
    // 两个按钮同在 flex 流内的操作组里并排，不再有静态指示器重影
    const overlay = unpin[0]?.parentElement;
    expect(overlay?.className).toContain('flex shrink-0 items-center gap-1.5');
    expect(overlay?.className).not.toContain('absolute');
    expect(close[0]?.parentElement).toBe(overlay);
    expect(container.querySelector('[data-pinned-indicator]')).toBeNull();
    unpin[0]?.click();
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('unpinned：操作组内并排 Pin（aria-pressed=false）与 ×', async () => {
    await act(async () => root.render(tabUnderTest(false)));
    expect(container.querySelector('[data-pinned-indicator]')).toBeNull();
    const pin = buttons('Pin as default tab');
    expect(pin).toHaveLength(1);
    expect(pin[0]?.getAttribute('aria-pressed')).toBe('false');
    const close = buttons('close');
    expect(close).toHaveLength(1);
    expect(close[0]?.parentElement).toBe(pin[0]?.parentElement);
    expect(pin[0]?.parentElement?.className).not.toContain('absolute');
  });
});
