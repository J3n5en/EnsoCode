import { parseHTML } from 'linkedom';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSidePanelStore } from '@/stores/sidePanel';
import { ChangesView } from './ChangesView';

// 会话 c1 里有 2 个编辑过的文件，写死工具项跳过 timeline 投影，只留 Changes 自己的一致性
const harness = vi.hoisted(() => {
  const memory = new Map<string, string>();
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
    removeItem: (key: string) => {
      memory.delete(key);
    },
  };
  // persist 中间件需要 localStorage；node 环境下装一份内存实现，测试可以读回写入的内容
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  const tool = (path: string) => ({
    kind: 'tool' as const,
    name: 'write',
    state: 'ok' as const,
    summary: path,
    writeContent: '',
    edits: [],
  });
  return {
    storage,
    tool,
    toolItems: [tool('src/a.ts'), tool('src/b.ts')],
    state: {
      activeId: 'c1' as string | null,
      conversations: {
        c1: {
          projectId: 'p1',
          status: 'idle',
          messages: [],
          customEntries: [],
          worktree: { path: '/tmp/changes-view-test' },
        },
      },
      workspaceRevisionByConversation: { c1: 1 } as Record<string, number>,
    },
  };
});

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/chat/codeHighlighter', () => ({
  CODE_THEME: {},
  ensureHighlighter: () => Promise.resolve(),
}));
vi.mock('@/hooks/useColorScheme', () => ({
  useCodeHighlightOptions: (options: unknown) => options,
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: Object.assign((select: (state: unknown) => unknown) => select(harness.state), {
    getState: () => harness.state,
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: unknown) => unknown) =>
    select({ projects: [{ id: 'p1', path: '/tmp/changes-view-test' }] }),
}));
vi.mock('@/stores/sessions/timeline', () => ({
  buildTimeline: () => harness.toolItems,
  completedEditWriteFingerprint: () => '',
}));
// 右键菜单的弹出交互由 changeFileMenu.interaction.test 覆盖；这里把条目直接摊成按钮，只验 ChangesView 怎么处理动作
vi.mock('./changeFileMenu', () => ({
  ChangeFileMenu: ({
    entries,
    onAction,
    children,
  }: {
    entries: ({ id: string; label: string } | 'separator')[];
    onAction: (id: string) => void;
    children: ReactElement;
  }) => (
    <>
      {children}
      {entries.map((entry) =>
        entry === 'separator' ? null : (
          <button
            key={entry.id}
            type="button"
            data-change-file-action={entry.id}
            onClick={() => onAction(entry.id)}
          >
            {entry.label}
          </button>
        )
      )}
    </>
  ),
}));
// CodeView 是 shadow DOM 里的第三方组件，这里只暴露它收到的 item 折叠态和自绘 header
vi.mock('@pierre/diffs/react', () => ({
  CodeView: ({
    items,
    renderCustomHeader,
  }: {
    items: { id: string; collapsed: boolean }[];
    renderCustomHeader?: (item: unknown) => ReactElement;
  }) => (
    <div>
      {items.map((item) => (
        <div key={item.id} data-change-item={item.id} data-collapsed={String(item.collapsed)}>
          {renderCustomHeader?.(item)}
        </div>
      ))}
    </div>
  ),
}));

let root: Root;
let container: HTMLElement;
let dom: ReturnType<typeof parseHTML>;

async function render() {
  await act(async () => root.render(<ChangesView conversationId="c1" projectId="p1" />));
}
/** 模拟 Code → Bot → Code：整棵 Code 子树（含 Changes 面板）卸载后重新挂载 */
async function remount() {
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
}
function itemState(id: string) {
  return container.querySelector(`[data-change-item="${id}"]`)?.getAttribute('data-collapsed');
}
async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

beforeEach(() => {
  useSidePanelStore.setState({
    changesModeByConversation: {},
    snapshotsByConversation: {},
    collapsedChangesByConversation: {},
  });
  dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: {
      files: { read: async () => 'changed line\n' },
      changes: {
        readSnapshots: async () => ({}),
        writeSnapshots: async () => {},
      },
    },
  });
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent: vi.fn(), detachEvent: vi.fn() });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('Changes 折叠态跨视图切换保持', () => {
  it('全部折叠后切走再切回，仍然全部折叠', async () => {
    await render();
    expect(itemState('diff:src/a.ts')).toBe('false');
    expect(itemState('diff:src/b.ts')).toBe('false');

    await click(container.querySelector('button[title="Collapse all"]'));
    expect(itemState('diff:src/a.ts')).toBe('true');
    expect(itemState('diff:src/b.ts')).toBe('true');

    await remount();
    expect(itemState('diff:src/a.ts')).toBe('true');
    expect(itemState('diff:src/b.ts')).toBe('true');
    // 用户能看到的信号：整表折叠后按钮翻成「展开全部」，切回来还是它
    expect(container.querySelector('button[title="Expand all"]')).not.toBeNull();
    // 折叠态进了持久化 payload，重启后也在
    const persisted = JSON.parse(harness.storage.getItem('enso-side-panel') ?? '{}');
    expect(persisted.state.collapsedChangesByConversation.c1).toEqual([
      'diff:src/a.ts',
      'diff:src/b.ts',
    ]);
  });

  it('单个文件折叠后切走再切回，只有它仍折叠', async () => {
    await render();
    await click(container.querySelector('[data-change-item="diff:src/a.ts"] button'));
    expect(itemState('diff:src/a.ts')).toBe('true');
    expect(itemState('diff:src/b.ts')).toBe('false');

    await remount();
    expect(itemState('diff:src/a.ts')).toBe('true');
    expect(itemState('diff:src/b.ts')).toBe('false');
  });

  it('右键菜单「折叠」后切走再切回，仍然折叠', async () => {
    await render();
    await click(
      container.querySelector(
        '[data-change-item="diff:src/a.ts"] [data-change-file-action="toggle"]'
      )
    );
    expect(itemState('diff:src/a.ts')).toBe('true');

    await remount();
    expect(itemState('diff:src/a.ts')).toBe('true');
    expect(itemState('diff:src/b.ts')).toBe('false');
  });

  it('没有折叠记录的会话默认全部展开', async () => {
    await render();
    expect(itemState('diff:src/a.ts')).toBe('false');
    expect(itemState('diff:src/b.ts')).toBe('false');
    expect(container.querySelector('button[title="Collapse all"]')).not.toBeNull();
  });

  it('别的会话的折叠记录不影响本会话', async () => {
    useSidePanelStore.setState({
      collapsedChangesByConversation: { c2: ['diff:src/a.ts', 'diff:src/b.ts'] },
    });
    await render();
    expect(itemState('diff:src/a.ts')).toBe('false');
    expect(itemState('diff:src/b.ts')).toBe('false');
  });
});

describe('会话新建的空文件', () => {
  // write('') 写出来的文件 old/new 都是空串：旧逻辑按「内容相等 = 没变化」把它整条丢掉，
  // 用户在列表里完全看不到这个文件
  it('写空内容的文件仍占一行，不会从列表里消失', async () => {
    const originalItems = harness.toolItems;
    harness.toolItems = [harness.tool('src/empty.ts')];
    const windowWithApi = dom.window as unknown as {
      electronAPI: { files: { read: () => Promise<string> } };
    };
    windowWithApi.electronAPI.files.read = async () => '';
    try {
      await render();
      expect(itemState('diff:src/empty.ts')).toBe('false');
    } finally {
      harness.toolItems = originalItems;
    }
  });
});
