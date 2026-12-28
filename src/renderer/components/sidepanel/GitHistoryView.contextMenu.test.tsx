// @vitest-environment jsdom
import type {
  GitFile,
  GitGraphHistoryEntry,
  GitGraphRefs,
  GitHistoryEntry,
  GitHistoryRef,
} from '@shared/types/git';
import { act, type ComponentProps, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHistoryView } from './GitHistoryView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const harness = vi.hoisted(() => ({
  git: { history: vi.fn(), graphHistory: vi.fn(), commitFiles: vi.fn(), commitDiff: vi.fn() },
  addToast: vi.fn(),
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.addToast }));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('./GitDiffPreview', () => ({ GitDiffPreview: () => null }));
vi.mock('./GitPanelLayout', () => ({
  GitPanelLayout: ({ navigation, children }: { navigation: ReactNode; children?: ReactNode }) => (
    <div>
      {navigation}
      {children}
    </div>
  ),
}));
vi.mock('./GitFileList', () => ({
  GitFileList: ({
    files,
    children,
  }: {
    files: GitFile[];
    children: (file: GitFile) => ReactNode;
  }) => (
    <>
      {files.map((file) => (
        <div key={file.path}>{children(file)}</div>
      ))}
    </>
  ),
  GitFileViewToggle: () => null,
}));
vi.mock('./GitFileRow', () => ({
  GitFileRow: ({ file }: { file: GitFile }) => <div data-git-file={file.path} />,
}));

const request = { conversationId: 'a', projectId: 'project' };
const SHA = '0123456789abcdef0123456789abcdef01234567';

const commit = (
  hash: string,
  parents: string[] = [],
  refs: GitHistoryRef[] = []
): GitHistoryEntry => ({
  hash,
  parents,
  subject: `subject ${hash.slice(0, 7)}`,
  fullMessage: `subject ${hash.slice(0, 7)}`,
  author: 'someone',
  author_email: 'someone@example.com',
  date: '2024-03-01T00:00:00.000Z',
  refs,
});

const graphEntry = (
  hash: string,
  parents: string[],
  referenceIds: string[],
  refs: GitHistoryRef[] = []
): GitGraphHistoryEntry => ({
  ...commit(hash, parents, refs),
  references: referenceIds.map((id) => ({
    id,
    name: id.replace(/^refs\/(?:heads|remotes|tags)\//, ''),
    revision: hash,
    kind: id.startsWith('refs/heads/') ? 'local' : 'remote',
  })),
});

function serveList(commits: GitHistoryEntry[]) {
  harness.git.history.mockResolvedValue({ ok: true, commits, hasMore: false });
}

function serveGraph(entries: GitGraphHistoryEntry[], refs: GitGraphRefs, mergeBase: string | null) {
  harness.git.history.mockResolvedValue({ ok: true, commits: entries, hasMore: false });
  harness.git.graphHistory.mockResolvedValue({
    ok: true,
    entries,
    refs,
    mergeBase,
    hasMore: false,
  });
}

let root: Root;
let container: HTMLElement;
let writeText: ReturnType<typeof vi.fn>;

function ControlledHistory() {
  const [selectedCommit, setSelectedCommit] = useState<GitHistoryEntry | null>(null);
  const [commitPath, setCommitPath] = useState<string | null>(null);
  const [view, setView] = useState<'list' | 'graph'>('list');
  return (
    <GitHistoryView
      request={request}
      head={null}
      tree={false}
      onToggleTree={() => {}}
      selectedCommit={selectedCommit}
      onSelectCommit={(next) => {
        setSelectedCommit(next);
        setCommitPath(null);
      }}
      commitPath={commitPath}
      onSelectCommitPath={setCommitPath}
      onOpenCommitDiff={() => {}}
      view={view}
      onViewChange={setView}
    />
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render() {
  await act(async () => root.render(<ControlledHistory />));
  await flush();
  await flush();
}

function rightClick(target: Element) {
  return act(async () => {
    target.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 40,
        clientY: 40,
      })
    );
  });
}

const qa = (selector: string) => [...container.querySelectorAll(selector)] as HTMLElement[];
const popup = () => document.querySelector('[data-slot="context-menu-popup"]');
const tab = (label: string) =>
  qa('[role="tab"]').find((element) => element.textContent === label) as HTMLElement | undefined;
const rowButton = (hash: string) =>
  container.querySelector(`[data-commit-hash="${hash}"] button[aria-expanded]`) as HTMLElement;

async function click(element: HTMLElement | undefined) {
  expect(element).not.toBeUndefined();
  await act(async () => element?.click());
  await flush();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  harness.git.history.mockReset();
  harness.git.graphHistory.mockReset();
  harness.git.commitFiles.mockReset().mockResolvedValue({ ok: true, files: [] });
  harness.git.commitDiff.mockReset().mockResolvedValue({
    ok: true,
    path: 'src/x.ts',
    oldText: 'a',
    newText: 'b',
  });
  harness.addToast.mockReset();
  Object.assign(window, { electronAPI: { git: harness.git } });
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (navigator as { clipboard?: unknown }).clipboard;
  delete (window as { electronAPI?: unknown }).electronAPI;
});

describe('GitHistoryView 提交行右键菜单', () => {
  it('列表行右键只弹出 Copy full SHA，复制完整 hash 并给成功反馈，不展开行', async () => {
    serveList([commit(SHA, ['c2']), commit('c2')]);
    await render();
    const button = rowButton(SHA);
    expect(popup()).toBeNull();

    await rightClick(button);
    await flush();
    expect(popup()).not.toBeNull();
    const items = [...(popup()?.querySelectorAll('[data-git-copy-sha]') ?? [])];
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain('Copy full SHA');
    expect(popup()?.textContent).not.toMatch(/Revert|Reset/);
    // 右键不触发行点击展开
    expect(button.getAttribute('aria-expanded')).toBe('false');

    await click(items[0] as HTMLElement);
    expect(writeText).toHaveBeenCalledWith(SHA);
    expect(harness.addToast).toHaveBeenCalledWith({ type: 'success', title: 'SHA copied' });
    expect(popup()).toBeNull();
    expect(rowButton(SHA).getAttribute('aria-expanded')).toBe('false');
  });

  it('Escape 关闭菜单', async () => {
    serveList([commit(SHA, ['c2'])]);
    await render();
    await rightClick(rowButton(SHA));
    await flush();
    expect(popup()).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(popup()).toBeNull();
  });

  it('点击外部关闭菜单', async () => {
    serveList([commit(SHA, ['c2'])]);
    await render();
    await rightClick(rowButton(SHA));
    await flush();
    expect(popup()).not.toBeNull();

    const backdrop = document.querySelector('[data-enso-float]') as HTMLElement | null;
    expect(backdrop).not.toBeNull();
    await act(async () => {
      backdrop?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
      );
      backdrop?.click();
    });
    await flush();
    expect(popup()).toBeNull();
  });

  it('滚动和切换视角都关闭菜单', async () => {
    serveList([commit(SHA, ['c2']), commit('c2')]);
    harness.git.graphHistory.mockResolvedValue({
      ok: true,
      entries: [],
      refs: { current: null, remote: null, base: null },
      mergeBase: null,
      hasMore: false,
    });
    await render();
    const scroller = container.querySelector('[data-commit-hash]')?.parentElement as HTMLElement;

    await rightClick(rowButton(SHA));
    await flush();
    expect(popup()).not.toBeNull();
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    await flush();
    expect(popup()).toBeNull();

    await rightClick(rowButton(SHA));
    await flush();
    expect(popup()).not.toBeNull();
    await click(tab('History graph'));
    expect(popup()).toBeNull();
  });

  it('图表行支持右键 Copy full SHA，只读虚拟行不响应右键', async () => {
    const graphRefs: GitGraphRefs = {
      current: { id: 'refs/heads/feature', name: 'feature', revision: 'h' },
      remote: { id: 'refs/remotes/origin/main', name: 'origin/main', revision: 'r' },
      base: null,
    };
    const entries = [
      graphEntry(
        SHA,
        ['m'],
        ['refs/heads/feature'],
        [
          { kind: 'head', name: 'HEAD' },
          { kind: 'local', name: 'feature' },
        ]
      ),
      graphEntry(
        'r',
        ['m'],
        ['refs/remotes/origin/main'],
        [{ kind: 'remote', name: 'origin/main' }]
      ),
      graphEntry('m', ['o'], []),
      graphEntry('o', [], []),
    ];
    serveGraph(entries, graphRefs, 'm');
    await render();
    await click(tab('History graph'));
    await flush();

    const virtualRow = container.querySelector('[data-git-graph-virtual]') as HTMLElement;
    expect(virtualRow).not.toBeNull();
    await rightClick(virtualRow);
    await flush();
    expect(popup()).toBeNull();

    const graphButton = rowButton(SHA);
    await rightClick(graphButton);
    await flush();
    expect(popup()).not.toBeNull();
    const item = popup()?.querySelector(`[data-git-copy-sha="${SHA}"]`) as HTMLElement | null;
    expect(item?.textContent).toContain('Copy full SHA');
    expect(graphButton.getAttribute('aria-expanded')).toBe('false');

    await click(item ?? undefined);
    expect(writeText).toHaveBeenCalledWith(SHA);
    expect(harness.addToast).toHaveBeenCalledWith({ type: 'success', title: 'SHA copied' });
    expect(popup()).toBeNull();
  });

  it('剪贴板写入失败时提示 Copy failed', async () => {
    serveList([commit(SHA, ['c2'])]);
    writeText.mockRejectedValue(new Error('denied'));
    await render();
    await rightClick(rowButton(SHA));
    await flush();
    const item = popup()?.querySelector(`[data-git-copy-sha="${SHA}"]`) as HTMLElement | null;
    await click(item ?? undefined);
    expect(harness.addToast).toHaveBeenCalledWith({ type: 'error', title: 'Copy failed' });
    expect(popup()).toBeNull();
  });
});
