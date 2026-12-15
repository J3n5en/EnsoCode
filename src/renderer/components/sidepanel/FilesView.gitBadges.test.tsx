import type { FilesDirEntry } from '@shared/types';
import type { GitFile } from '@shared/types/git';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilesView } from './FilesView';
import { type PanelActivitySource, PanelVisibilityProvider } from './panelVisibility';

const harness = vi.hoisted(() => ({
  status: vi.fn(),
  listDir: vi.fn(),
  project: { id: 'project', path: '/workspace' } as { id: string; path: string; kind?: string },
  sessions: {
    activeId: 'a' as string | null,
    workspaceRevisionByConversation: {},
    conversations: {
      a: { messages: [], status: 'idle' },
      b: { messages: [], status: 'idle' },
    },
  },
  sidePanel: { uiByConversation: {} as Record<string, { open: boolean; width: number }> },
}));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: Object.assign(
    (select: (state: unknown) => unknown) => select(harness.sessions),
    { getState: () => harness.sessions }
  ),
}));
vi.mock('@/stores/sidePanel', async (importActual) => ({
  ...(await importActual<typeof import('@/stores/sidePanel')>()),
  useSidePanelShown: (id: string) => Boolean(harness.sidePanel.uiByConversation[id]?.open),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: unknown) => unknown) =>
    select({ projects: [harness.project] }),
}));
vi.mock('@/stores/sessions/timeline', () => ({
  buildTimeline: () => [],
  completedEditWriteFingerprint: () => '',
}));
vi.mock('@/stores/sessions/messageCache', () => ({ hasAuthoritativeMessages: () => false }));
vi.mock('@/lib/sidePanelDock', () => ({
  addSidePanelBrowser: vi.fn(),
  registerFilesTabCloser: () => vi.fn(),
  registerFilesDirty: () => vi.fn(),
  registerFilesOpener: () => vi.fn(),
}));
vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, isDragging: false }),
}));
vi.mock('@pierre/diffs/edit', () => ({ Editor: class {} }));
vi.mock('./filesHighlightPool', () => ({ filesHighlightPool: () => undefined }));
vi.mock('@pierre/diffs/react', async () => {
  const { createContext } = await import('react');
  const Wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    WorkerPoolContext: createContext(undefined),
    EditProvider: Wrap,
    Virtualizer: Wrap,
    File: () => null,
  };
});
vi.mock('@/components/chat/ConfirmDialog', () => ({ ConfirmDialog: () => null }));
vi.mock('@/components/chat/codeHighlighter', () => ({
  CODE_THEME: '',
  ensureHighlighter: () => Promise.resolve(),
}));
vi.mock('@/components/chat/composerMentionBridge', () => ({
  insertComposerMention: vi.fn(),
  requestFocusComposer: vi.fn(),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/hooks/useColorScheme', () => ({
  useCodeHighlightOptions: (options: unknown) => options,
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => <button {...props} />,
}));
vi.mock('@/components/ui/context-menu', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ContextMenu: Wrap,
    ContextMenuPopup: () => null,
    ContextMenuSeparator: () => null,
    ContextMenuTrigger: Wrap,
    ContextMenuItem: Wrap,
  };
});
vi.mock('./FilesSearchPane', () => ({ FilesSearchPane: () => null }));
vi.mock('./fileTreeMenu', () => ({
  isMarkdownRel: () => false,
  revealLabel: () => 'Reveal in Finder',
  FileTreeMenu: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('./filePreviewMarkdown', () => ({ FileMarkdownPreview: () => null }));

const panel: PanelActivitySource = {
  isActive: true,
  isVisible: true,
  onDidActiveChange: () => ({ dispose() {} }),
  onDidVisibilityChange: () => ({ dispose() {} }),
};

const dirs: Record<string, FilesDirEntry[]> = {
  '': [
    { name: 'clean', kind: 'dir' },
    { name: 'docs', kind: 'dir' },
    { name: 'src', kind: 'dir' },
    { name: 'vendor', kind: 'dir' },
    { name: 'README.md', kind: 'file' },
    { name: 'notes.txt', kind: 'file' },
    { name: 'package.json', kind: 'file' },
  ],
  clean: [{ name: 'ok.ts', kind: 'file' }],
  docs: [{ name: 'my file 中文.md', kind: 'file' }],
  src: [
    { name: 'a', kind: 'dir' },
    { name: 'index.ts', kind: 'file' },
  ],
  vendor: [{ name: 'lib', kind: 'dir' }],
};

const statusWith = (unstaged: GitFile[] = [], staged: GitFile[] = []) => ({
  ok: true,
  prefix: '',
  branch: 'main',
  head: 'abc',
  upstream: null,
  ahead: 0,
  behind: 0,
  staged,
  unstaged,
});

let root: Root;
let container: HTMLElement;

async function mount() {
  await act(async () =>
    root.render(
      <PanelVisibilityProvider dockConversationId="a" api={panel}>
        <FilesView conversationId="a" projectId="project" />
      </PanelVisibilityProvider>
    )
  );
}
/** 树里名字恰好为 name 的那一行 */
function row(name: string): HTMLElement | null {
  for (const button of container.querySelectorAll('button')) {
    if (button.querySelector('span')?.textContent === name) return button as HTMLElement;
  }
  return null;
}
const badge = (name: string) => row(name)?.querySelector('[data-git-badge]') ?? null;
const dot = (name: string) => row(name)?.querySelector('[data-git-dir-dot]') ?? null;
async function toggle(name: string) {
  const target = row(name);
  expect(target).not.toBeNull();
  await act(async () => target?.click());
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(dom.document, 'visibilityState', { configurable: true, value: 'visible' });
  Object.assign(dom.document, { hasFocus: () => true });
  dom.window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent: vi.fn(), detachEvent: vi.fn() });
  Object.assign(dom.window, {
    electronAPI: {
      git: { status: harness.status },
      workspaceFiles: {
        listDir: harness.listDir,
        read: vi.fn(async () => ({ ok: true, content: '' })),
        watchStart: vi.fn(async () => ({ ok: true })),
        watchStop: vi.fn(async () => ({ ok: true })),
        onChange: () => vi.fn(),
      },
    },
  });
  harness.listDir.mockReset().mockImplementation(async ({ rel }: { rel?: string }) => ({
    ok: true,
    entries: dirs[rel ?? ''] ?? [],
  }));
  harness.status.mockReset().mockResolvedValue(
    statusWith(
      [
        { path: 'README.md', status: 'modified' },
        { path: 'notes.txt', status: 'untracked' },
        { path: 'docs/my file 中文.md', status: 'untracked' },
        { path: 'src/a/b/c/d/e.ts', status: 'deleted' },
      ],
      [{ path: 'README.md', status: 'modified' }]
    )
  );
  harness.project = { id: 'project', path: '/workspace' };
  harness.sessions.activeId = 'a';
  harness.sidePanel.uiByConversation = { a: { open: true, width: 400 } };
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('FilesView 文件树 Git 标记', () => {
  it('改过的文件标 M，未跟踪文件标 ?，干净文件不标；读屏读到状态名', async () => {
    await mount();
    expect(harness.status).toHaveBeenCalledTimes(1);
    expect(harness.status).toHaveBeenCalledWith({ conversationId: 'a', projectId: 'project' });
    expect(badge('README.md')?.querySelector('[aria-hidden="true"]')?.textContent).toBe('M');
    expect(badge('README.md')?.textContent).toContain('modified');
    expect(badge('README.md')?.getAttribute('class')).toContain('text-info');
    expect(badge('notes.txt')?.querySelector('[aria-hidden="true"]')?.textContent).toBe('?');
    expect(badge('notes.txt')?.getAttribute('class')).toContain('text-success');
    expect(badge('package.json')).toBeNull();
    // 同一文件既暂存又有未暂存修改，只出一个标记
    expect(row('README.md')?.querySelectorAll('[data-git-badge]')).toHaveLength(1);
  });

  it('未展开的目录里有改动时目录行带圆点，干净目录不带，展开后子文件带字母', async () => {
    await mount();
    expect(dot('src')).not.toBeNull();
    expect(dot('src')?.getAttribute('aria-label')).toBe('Has changes');
    expect(dot('docs')).not.toBeNull();
    expect(dot('clean')).toBeNull();
    // 目录不打字母
    expect(row('src')?.querySelector('[data-git-badge]')).toBeNull();
    // 圆点来自 status 本身，未展开的目录不额外 listDir
    expect(harness.listDir).toHaveBeenCalledTimes(1);

    await toggle('docs');
    expect(badge('my file 中文.md')?.textContent).toContain('?');
    await toggle('src');
    expect(badge('index.ts')).toBeNull();
    expect(dot('a')).not.toBeNull();
  });

  it('干净仓库不显示任何标记', async () => {
    harness.status.mockResolvedValue(statusWith());
    await mount();
    expect(row('README.md')).not.toBeNull();
    expect(container.querySelector('[data-git-badge]')).toBeNull();
    expect(container.querySelector('[data-git-dir-dot]')).toBeNull();
  });

  it('读 Git 失败（如不是仓库）时文件树照常显示，只是没有标记', async () => {
    harness.status.mockResolvedValue({ ok: false, code: 'not-repo', error: 'fatal' });
    await mount();
    expect(row('README.md')).not.toBeNull();
    expect(container.querySelector('[data-git-badge]')).toBeNull();
  });

  it('标记随轮询更新：文件被提交后标记消失', async () => {
    await mount();
    expect(badge('README.md')).not.toBeNull();
    harness.status.mockResolvedValue(statusWith([{ path: 'notes.txt', status: 'untracked' }]));
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(harness.status).toHaveBeenCalledTimes(2);
    expect(badge('README.md')).toBeNull();
    expect(dot('src')).toBeNull();
    expect(badge('notes.txt')).not.toBeNull();
  });

  it('面板不可见（隐藏会话的 dock）时不跑 git status，也不轮询', async () => {
    harness.sessions.activeId = 'b';
    await mount();
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      window.dispatchEvent(new window.Event('focus'));
    });
    expect(row('README.md')).not.toBeNull();
    expect(harness.status).not.toHaveBeenCalled();
    expect(container.querySelector('[data-git-badge]')).toBeNull();
  });

  it('SSH 项目不读 Git 状态', async () => {
    harness.project = { id: 'project', path: '/workspace', kind: 'ssh' };
    await mount();
    expect(harness.status).not.toHaveBeenCalled();
  });

  it.each(['scratch', 'secretary'])(
    '%s 项目没有本地仓库（主进程一律拒读），文件树不读 Git 状态也不轮询',
    async (kind) => {
      harness.project = { id: 'project', path: '/workspace', kind };
      await mount();
      await act(async () => {
        vi.advanceTimersByTime(10_000);
        window.dispatchEvent(new window.Event('focus'));
      });
      expect(harness.status).not.toHaveBeenCalled();
    }
  );

  it('搜索替换了文件树时停读，回到文件树立即补读一次', async () => {
    await mount();
    expect(harness.status).toHaveBeenCalledTimes(1);
    const search = container.querySelector('button[aria-label="Search"]') as HTMLElement | null;
    expect(search).not.toBeNull();

    await act(async () => search?.click());
    expect(row('README.md')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(harness.status).toHaveBeenCalledTimes(1);

    await act(async () => search?.click());
    expect(row('README.md')).not.toBeNull();
    expect(harness.status).toHaveBeenCalledTimes(2);
  });

  it('Git 直接报出的目录（子模块）自己也带圆点', async () => {
    harness.status.mockResolvedValue(statusWith([{ path: 'vendor/lib', status: 'modified' }]));
    await mount();
    expect(dot('vendor')).not.toBeNull();

    await toggle('vendor');
    expect(row('lib')).not.toBeNull();
    expect(dot('lib')).not.toBeNull();
    expect(row('lib')?.querySelector('[data-git-badge]')).toBeNull();
  });
});
