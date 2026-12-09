import { MotionGlobalConfig } from 'framer-motion';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FoldableSection,
  SidebarFoldSection,
  useStoredSectionFold,
} from './SidebarFoldSection';

function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
  };
}

function Section({ section }: { section: FoldableSection }) {
  const fold = useStoredSectionFold(section);
  return (
    <>
      <button type="button" data-testid="expand" onClick={fold.expand}>
        new
      </button>
      <SidebarFoldSection
        section={section}
        title={section}
        count={2}
        folded={fold.folded}
        onToggle={fold.toggle}
      >
        <div data-testid="row">first</div>
        <div data-testid="row">second</div>
      </SidebarFoldSection>
    </>
  );
}

let container: HTMLElement;
let root: Root;
let storage: ReturnType<typeof memoryStorage>;
const prevSkipAnimations = MotionGlobalConfig.skipAnimations;

function mount(section: FoldableSection) {
  root = createRoot(container);
  act(() => root.render(<Section section={section} />));
}

function remount(section: FoldableSection) {
  act(() => root.unmount());
  mount(section);
}

const rows = () => [...container.querySelectorAll('[data-testid="row"]')].map((n) => n.textContent);
const header = (section: FoldableSection) =>
  container.querySelector(
    `[data-section="${section}"] button[aria-expanded]`
  ) as unknown as HTMLButtonElement;

async function click(node: Element | null) {
  expect(node).not.toBeNull();
  await act(async () => {
    (node as HTMLElement).click();
  });
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  MotionGlobalConfig.skipAnimations = true;
  container = dom.document.getElementById('root') as unknown as HTMLElement;
});

afterEach(() => {
  act(() => root.unmount());
  MotionGlobalConfig.skipAnimations = prevSkipAnimations;
  vi.unstubAllGlobals();
});

describe('SidebarFoldSection', () => {
  it('点标题收起分组：行不再渲染，再点恢复，aria-expanded 跟随', async () => {
    mount('pinned');
    expect(rows()).toEqual(['first', 'second']);
    expect(header('pinned').getAttribute('aria-expanded')).toBe('true');
    expect(header('pinned').textContent).toContain('2');

    await click(header('pinned'));
    expect(rows()).toEqual([]);
    expect(header('pinned').getAttribute('aria-expanded')).toBe('false');

    await click(header('pinned'));
    expect(rows()).toEqual(['first', 'second']);
    expect(header('pinned').getAttribute('aria-expanded')).toBe('true');
  });

  it('置顶分组折叠状态写入 enso-collapsed-pinned，重新挂载仍折叠', async () => {
    mount('pinned');
    await click(header('pinned'));
    expect(storage.data.get('enso-collapsed-pinned')).toBe('1');

    remount('pinned');
    expect(rows()).toEqual([]);
    expect(header('pinned').getAttribute('aria-expanded')).toBe('false');

    await click(header('pinned'));
    expect(storage.data.get('enso-collapsed-pinned')).toBe('0');
    remount('pinned');
    expect(rows()).toEqual(['first', 'second']);
  });

  it('临时会话沿用旧键 enso-collapsed-scratch，与置顶互不影响', async () => {
    storage = memoryStorage({ 'enso-collapsed-scratch': '1' });
    vi.stubGlobal('localStorage', storage);
    mount('scratch');
    expect(rows()).toEqual([]);
    expect(header('scratch').getAttribute('aria-expanded')).toBe('false');

    remount('pinned');
    expect(rows()).toEqual(['first', 'second']);
  });

  it('expand 展开已折叠分组并持久化', async () => {
    mount('scratch');
    await click(header('scratch'));
    expect(rows()).toEqual([]);

    await click(container.querySelector('[data-testid="expand"]'));
    expect(rows()).toEqual(['first', 'second']);
    expect(storage.data.get('enso-collapsed-scratch')).toBe('0');
  });

  it('localStorage 不可用时仍可在内存里折叠', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    });
    mount('pinned');
    expect(rows()).toEqual(['first', 'second']);
    await click(header('pinned'));
    expect(rows()).toEqual([]);
  });
});
