import type { SlashCommand } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerCommandList } from './ComposerCommandList';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const skills = (count: number): SlashCommand[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `/skill:bulk-${String(i).padStart(3, '0')}`,
    description: `skill ${i}`,
  }));

let root: Root;
let host: HTMLElement;
let scrolled: Element[];

function render(items: readonly SlashCommand[], activeIndex: number) {
  act(() => {
    root.render(
      <ComposerCommandList
        items={items}
        activeIndex={activeIndex}
        skillQuery=""
        onActiveIndexChange={() => {}}
        onPick={() => {}}
      />
    );
  });
}

const options = () => Array.from(host.querySelectorAll('[role="option"]')) as HTMLElement[];
const texts = () => options().map((option) => option.textContent);

beforeEach(() => {
  const { window } = parseHTML('<html><body><div id="host"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  scrolled = [];
  (window.Element.prototype as unknown as Record<string, unknown>).scrollIntoView = function (
    this: Element
  ) {
    scrolled.push(this);
  };
  host = window.document.getElementById('host') as HTMLElement;
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('ComposerCommandList 候选不截断且键盘导航跟随滚动', () => {
  it('lists every candidate when there are more than ten', () => {
    render(skills(30), 0);
    expect(options()).toHaveLength(30);
    expect(texts()[29]).toContain('$bulk-029');
  });

  it('scrolls the active row into view when keyboard navigation passes item ten', () => {
    render(skills(30), 0);
    scrolled = [];
    render(skills(30), 15);
    expect(scrolled.at(-1)).toBe(options()[15]);
    expect(scrolled.at(-1)?.textContent).toContain('$bulk-015');
  });

  it('renders a single candidate and no popup at all for zero candidates', () => {
    render(skills(1), 0);
    expect(options()).toHaveLength(1);
    render([], 0);
    expect(host.innerHTML).toBe('');
  });
});
