import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelRevealFlash, REVEAL_FLASH_MS, revealConversationRow } from './sidebarRevealRow';

// linkedom 的 parseHTML 把节点挂在 document 上，document.body 是空的
const mount = (html: string): HTMLElement => parseHTML(html).document as unknown as HTMLElement;

const scrollSpy = (root: HTMLElement) => {
  const calls: unknown[] = [];
  for (const row of root.querySelectorAll('[data-enso="session-row"]')) {
    (row as unknown as HTMLElement).scrollIntoView = (options?: unknown) => calls.push(options);
  }
  return calls;
};

const rowInProject = `
  <div data-enso="sidebar-scroll">
    <div data-enso="session-row" data-conversation-id="c1">pinned copy</div>
    <div data-enso="project-sessions">
      <div data-enso="session-row" data-conversation-id="c1">project copy</div>
    </div>
  </div>
`;

const rowInCustomList = `
  <div data-enso="sidebar-scroll">
    <div data-slot="active-section">
      <div data-enso="session-row" data-conversation-id="c1">active copy</div>
    </div>
    <div data-enso="custom-sidebar-list">
      <div data-enso="session-row" data-conversation-id="c1">section copy</div>
    </div>
  </div>
`;

afterEach(() => vi.useRealTimers());

describe('revealConversationRow', () => {
  it('会话同时出现在置顶栏与项目分组时，定位到项目分组里的那一行', () => {
    const root = mount(rowInProject);
    const row = revealConversationRow(root, 'c1');
    expect(row?.textContent).toBe('project copy');
  });

  it('分节视图里会话同时出现在活跃区与分节列表时，定位到分节列表里的那一行', () => {
    const root = mount(rowInCustomList);
    const row = revealConversationRow(root, 'c1');
    expect(row?.textContent).toBe('section copy');
  });

  it('滚动到视口中线，并闪一下高亮', () => {
    vi.useFakeTimers();
    const root = mount(rowInProject);
    const calls = scrollSpy(root);
    const row = revealConversationRow(root, 'c1');
    expect(calls).toEqual([{ block: 'center', behavior: 'smooth' }]);
    expect(row?.hasAttribute('data-reveal-flash')).toBe(true);
    vi.advanceTimersByTime(REVEAL_FLASH_MS);
    expect(row?.hasAttribute('data-reveal-flash')).toBe(false);
  });

  it('减少动画时不做平滑滚动，高亮直接到位', () => {
    vi.useFakeTimers();
    const root = mount(rowInProject);
    const calls = scrollSpy(root);
    const row = revealConversationRow(root, 'c1', { reducedMotion: true });
    expect(calls).toEqual([{ block: 'center', behavior: 'auto' }]);
    expect(row?.hasAttribute('data-reveal-flash')).toBe(true);
    vi.advanceTimersByTime(REVEAL_FLASH_MS);
    expect(row?.hasAttribute('data-reveal-flash')).toBe(false);
  });

  it('没有这一行时什么也不做', () => {
    const root = mount(rowInProject);
    const calls = scrollSpy(root);
    expect(revealConversationRow(root, 'missing')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('取消高亮立刻收掉属性并清掉定时器', () => {
    vi.useFakeTimers();
    const root = mount(rowInProject);
    const row = revealConversationRow(root, 'c1');
    expect(row?.hasAttribute('data-reveal-flash')).toBe(true);
    cancelRevealFlash();
    expect(row?.hasAttribute('data-reveal-flash')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
