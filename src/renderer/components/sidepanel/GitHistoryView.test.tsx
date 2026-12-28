import type {
  GitFile,
  GitGraphHistoryEntry,
  GitGraphRefs,
  GitHistoryEntry,
  GitHistoryRef,
} from '@shared/types/git';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactElement, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHistoryTooltipContent, GitHistoryView } from './GitHistoryView';

const harness = vi.hoisted(() => ({
  git: { history: vi.fn(), graphHistory: vi.fn(), commitFiles: vi.fn(), commitDiff: vi.fn() },
}));
const i18nMock = vi.hoisted(() => ({ locale: 'en' as 'en' | 'zh' }));
vi.mock('@/i18n', async () => {
  const { translate } = await import('@shared/i18n');
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) =>
        translate(i18nMock.locale, key, params),
      locale: i18nMock.locale,
    }),
  };
});
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children?: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ render }: { render?: ReactElement }) => render ?? null,
  ContextMenuPopup: () => null,
  ContextMenuItem: () => null,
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
const commit = (
  hash: string,
  parents: string[] = [],
  refs: GitHistoryRef[] = []
): GitHistoryEntry => ({
  hash,
  parents,
  subject: `subject ${hash}`,
  fullMessage: `subject ${hash}`,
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

/** 按 skip 交出分页结果，模拟 Main 的固定 head 分页 */
function servePages(pages: GitHistoryEntry[][]) {
  const pageFor = (called: { skip: number }) => {
    const offsets: number[] = [];
    let offset = 0;
    for (const page of pages) {
      offsets.push(offset);
      offset += page.length;
    }
    const index = offsets.indexOf(called.skip);
    return {
      ok: true,
      commits: index === -1 ? [] : pages[index],
      hasMore: index !== -1 && index < pages.length - 1,
    };
  };
  harness.git.history.mockImplementation((called: { skip: number }) =>
    Promise.resolve(pageFor(called))
  );
  harness.git.graphHistory.mockImplementation((called: { skip: number }) => {
    const page = pageFor(called);
    return Promise.resolve({
      ok: true,
      entries: page.commits,
      refs: { current: null, remote: null, base: null },
      mergeBase: null,
      hasMore: page.hasMore,
    });
  });
}

function serveGraph(
  entries: GitGraphHistoryEntry[],
  refs: GitGraphRefs,
  mergeBase: string | null,
  hasMore = false
) {
  harness.git.history.mockResolvedValue({
    ok: true,
    commits: entries,
    hasMore: false,
  });
  harness.git.graphHistory.mockResolvedValue({
    ok: true,
    entries,
    refs,
    mergeBase,
    hasMore,
  });
}

let root: Root;
let container: HTMLElement;
/** linkedom 的 Event：Node 自带的 Event 只读 eventPhase，派发不了 */
let scrollEvent: () => Event = () => new Event('scroll');
let openCommitDiff: ReturnType<typeof vi.fn<(commit: GitHistoryEntry) => void>>;
let initialSelection: GitHistoryEntry | null;
let initialPath: string | null;

function ControlledHistory({
  selected,
  path,
  onOpenCommitDiff,
}: {
  selected: GitHistoryEntry | null;
  path: string | null;
  onOpenCommitDiff: (commit: GitHistoryEntry) => void;
}) {
  const [selectedCommit, setSelectedCommit] = useState<GitHistoryEntry | null>(selected);
  const [commitPath, setCommitPath] = useState<string | null>(path);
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
      onOpenCommitDiff={onOpenCommitDiff}
      view={view}
      onViewChange={setView}
    />
  );
}

async function render() {
  await act(async () =>
    root.render(
      <ControlledHistory
        selected={initialSelection}
        path={initialPath}
        onOpenCommitDiff={openCommitDiff}
      />
    )
  );
  // history 的 resolve 在 effect 里，等一拍再断言
  await act(async () => {});
}

const qa = (selector: string) => [...container.querySelectorAll(selector)];
const tab = (label: string) =>
  qa('[role="tab"]').find((element) => element.textContent === label) as HTMLElement | undefined;
/** 图表行的泳道线 svg：行里除了圆点小 svg（带 circle）之外的那个 svg */
const graphRows = () =>
  qa('svg:not(.lucide)').filter((svg) => svg.querySelector('circle') === null);
const pathsOf = (row: number) =>
  [...(graphRows()[row]?.querySelectorAll('path') ?? [])].map((path) => path.getAttribute('d'));
const styleLeft = (element: Element | null | undefined) => {
  const style = element?.getAttribute('style') ?? '';
  return /left:\s*([^;]+)/.exec(style)?.[1]?.trim();
};
const dotCircle = (row: number) =>
  graphRows()[row]?.parentElement?.querySelector('circle') as SVGElement | null;
/** 提交圆点：泳道列里那个 8px 圆，位置用 left 标出第几列（列宽 11，第一列中心 6px） */
const dotX = (row: number) => styleLeft(dotCircle(row)?.parentElement);
/** 展开出来的改动文件那一层里的连线：从行首下边缘接下去，穿过改动文件 */
const expandedLines = (button: HTMLElement) => {
  const id = button.getAttribute('aria-controls') ?? '';
  const files = container.querySelector(`[id="${id}"]`);
  return [...(files?.parentElement?.querySelectorAll('span[aria-hidden="true"]') ?? [])]
    .filter((element) => (element.getAttribute('class') ?? '').includes('top-0'))
    .map((element) => styleLeft(element));
};

async function click(element: HTMLElement | undefined) {
  expect(element).not.toBeUndefined();
  await act(async () => element?.click());
  await act(async () => {});
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('SVGElement', dom.window.SVGElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, { electronAPI: { git: harness.git } });
  scrollEvent = () => new dom.window.Event('scroll') as unknown as Event;
  harness.git.history.mockReset();
  harness.git.graphHistory.mockReset();
  harness.git.commitFiles.mockReset().mockResolvedValue({ ok: true, files: [] });
  harness.git.commitDiff
    .mockReset()
    .mockResolvedValue({ ok: true, path: 'src/x.ts', oldText: 'a', newText: 'b' });
  openCommitDiff = vi.fn<(commit: GitHistoryEntry) => void>();
  initialSelection = null;
  initialPath = null;
  i18nMock.locale = 'en';
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const linear = () => [commit('c3', ['c2']), commit('c2', ['c1'])];

describe('GitHistoryView 列表 / 图表标签', () => {
  it('默认是列表：每个提交一行，没有任何泳道图', async () => {
    servePages([linear()]);
    await render();

    expect(tab('History list')?.getAttribute('aria-selected')).toBe('true');
    expect(tab('History graph')?.getAttribute('aria-selected')).toBe('false');
    expect(qa('button[aria-expanded]')).toHaveLength(2);
    expect(graphRows()).toHaveLength(0);
  });

  it('切到图表画泳道，切回列表恢复原样', async () => {
    servePages([linear()]);
    await render();

    await click(tab('History graph'));
    expect(tab('History graph')?.getAttribute('aria-selected')).toBe('true');
    expect(graphRows()).toHaveLength(2);
    // 线性历史只有一列：圆点都落在第一列的中心（列宽 11，中心 6）
    expect(dotX(0)).toBe('6px');
    expect(dotX(1)).toBe('6px');
    // 第一行把圆点连到下一行，第二行把上一行连进来再连出去（2px 线的 d 路径）
    expect(pathsOf(0)).toEqual(['M 6 50 L 6 100']);
    expect(pathsOf(1)).toEqual(['M 6 0 L 6 50', 'M 6 50 L 6 100']);

    await click(tab('History list'));
    expect(graphRows()).toHaveLength(0);
    expect(qa('button[aria-expanded]')).toHaveLength(2);
  });

  it('merge 提交在图表里分出第二条泳道', async () => {
    servePages([[commit('m', ['a', 'b']), commit('a', ['c']), commit('b', ['c']), commit('c')]]);
    await render();
    await click(tab('History graph'));

    // merge 行：一条通向第一列（直线），一条通向第二列（6 + 11 = 17，三次贝塞尔）
    expect(pathsOf(0)).toEqual(['M 6 50 L 6 100', 'M 6 50 C 6 75, 17 75, 17 100']);
    // 第二条分支的圆点落在第二列
    expect(dotX(2)).toBe('17px');
    // 两条分支在最后一个提交处合流：圆点回到第一列，第二列的线弯着并进来
    expect(dotX(3)).toBe('6px');
    expect(pathsOf(3)).toEqual(['M 6 0 L 6 50', 'M 17 0 C 17 25, 6 25, 6 50']);
    // 全局最大列数是 2：每一行的泳道列都用 6 + (2 - 1) * 11 + 6 = 23px
    for (const svg of graphRows())
      expect(svg.parentElement?.getAttribute('style')).toMatch(/width:\s*23px/);
  });

  it('图表使用独立分页数据，跨页时泳道不跳变', async () => {
    servePages([[commit('m', ['a', 'b'])], [commit('a', ['c']), commit('b', ['c']), commit('c')]]);
    await render();
    await click(tab('History graph'));
    expect(graphRows()).toHaveLength(1);
    expect(dotX(0)).toBe('6px');

    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );

    // 第二页接上后，第一页那一行画的还是原来的泳道
    expect(dotX(0)).toBe('6px');
    expect(graphRows()).toHaveLength(4);
    // 第二页里的第二条分支仍在自己的第二列，没有挤回第一列
    expect(dotX(1)).toBe('6px');
    expect(dotX(2)).toBe('17px');
    expect(harness.git.graphHistory).toHaveBeenLastCalledWith({
      ...request,
      skip: 1,
      limit: 20,
    });
    expect(harness.git.graphHistory.mock.calls.map(([called]) => called.skip)).toEqual([0, 1]);

    // 切回列表再切回图表不会重复请求已加载的分页，也不会重复追加行
    await click(tab('History list'));
    await click(tab('History graph'));
    expect(harness.git.graphHistory.mock.calls.map(([called]) => called.skip)).toEqual([0, 1]);
    expect(graphRows()).toHaveLength(4);
  });

  it('在图表里选中远端独有提交后切回列表，不会为找不到的提交继续翻页', async () => {
    harness.git.history.mockImplementation((called: { skip: number }) =>
      Promise.resolve(
        called.skip === 0
          ? { ok: true, commits: [commit('h', ['m']), commit('m', ['o'])], hasMore: true }
          : { ok: true, commits: [commit('o')], hasMore: false }
      )
    );
    harness.git.graphHistory.mockResolvedValue({
      ok: true,
      entries: [
        graphEntry(
          'h',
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
      ],
      refs: {
        current: { id: 'refs/heads/feature', name: 'feature', revision: 'h' },
        remote: { id: 'refs/remotes/origin/main', name: 'origin/main', revision: 'r' },
        base: null,
      },
      mergeBase: 'm',
      hasMore: false,
    });
    await render();
    await click(tab('History graph'));

    const remoteRow = container.querySelector(
      '[data-commit-hash="r"] button[aria-expanded]'
    ) as HTMLElement;
    await click(remoteRow);
    await click(tab('History list'));

    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0]);
    expect(rowsOf()).toHaveLength(2);
  });

  it('图表里点一行同样展开改动文件，圆点往下的线跨过改动文件不断开', async () => {
    servePages([linear()]);
    harness.git.commitFiles.mockResolvedValue({
      ok: true,
      files: [{ path: 'src/x.ts', status: 'modified' }],
    });
    await render();
    await click(tab('History graph'));

    await click(qa('button[aria-expanded]')[0] as HTMLElement);
    const row = qa('button[aria-expanded]')[0] as HTMLElement;
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-git-file="src/x.ts"]')).not.toBeNull();
    expect(harness.git.commitFiles).toHaveBeenCalledWith({ ...request, hash: 'c3' });
    // 这一行有一条往下走的线：行首里那段画到圆点下方，改动文件那一层再从行首下边缘接上，
    // 并且和行首 trigger 内（px-2）的泳道列对齐
    expect(expandedLines(row)).toEqual(['calc(0.5rem + 6px)']);
  });

  it('图表穿行线和展开区的线跟行首泳道对齐（加行首按钮的 px-2 缩进）', async () => {
    servePages([
      [commit('m', ['a', 'b']), commit('b', ['base']), commit('a', ['base']), commit('base')],
    ]);
    harness.git.commitFiles.mockResolvedValue({
      ok: true,
      files: [{ path: 'src/x.ts', status: 'modified' }],
    });
    await render();
    await click(tab('History graph'));

    const through = (hash: string) => {
      const row = container.querySelector(`[data-commit-hash="${hash}"]`);
      return [...(row?.children ?? [])]
        .filter(
          (child) =>
            child.tagName === 'SPAN' &&
            child.getAttribute('aria-hidden') === 'true' &&
            (child.getAttribute('class') ?? '').includes('top-0')
        )
        .map((element) => styleLeft(element));
    };
    // b 行里还有另一条主干泳道穿行，它的绝对定位跟行首泳道列（按钮 px-2 + 首列中心 6）对齐
    expect(through('m')).toEqual([]);
    expect(through('b')).toEqual(['calc(0.5rem + 6px)']);

    const branchRow = container.querySelector('[data-commit-hash="b"]') as HTMLElement;
    const branchButton = branchRow.querySelector('button[aria-expanded]') as HTMLElement;
    await click(branchButton);
    // 展开后从圆点往下接的第二列泳道同样加了 trigger 的 px-2 缩进
    expect(expandedLines(branchButton)).toEqual(['calc(0.5rem + 17px)']);
  });

  it('空历史两个标签都只说没有提交', async () => {
    servePages([[]]);
    await render();
    expect(container.textContent).toContain('No commits yet.');
    await click(tab('History graph'));
    expect(container.textContent).toContain('No commits yet.');
    expect(graphRows()).toHaveLength(0);
  });

  it('图表展开的改动文件用 EnsoAI 的圆角底色块，外层留出内边距并继续画延长线', async () => {
    // 几何本身在真实 Chromium 里核对
    servePages([linear()]);
    harness.git.commitFiles.mockResolvedValue({
      ok: true,
      files: [{ path: 'src/x.ts', status: 'modified' }],
    });
    await render();
    await click(tab('History graph'));

    await click(qa('button[aria-expanded]')[0] as HTMLElement);
    const row = qa('button[aria-expanded]')[0] as HTMLElement;
    const files = container.querySelector(`[id="${row.getAttribute('aria-controls') ?? ''}"]`);
    const fileClass = files?.getAttribute('class') ?? '';
    const laneClass = files?.parentElement?.getAttribute('class') ?? '';
    expect(fileClass).toContain('mt-1');
    expect(fileClass).toContain('space-y-0.5');
    expect(fileClass).toContain('rounded-sm');
    expect(fileClass).toContain('bg-muted/30');
    expect(fileClass).toContain('p-1');
    expect(laneClass).toContain('px-3');
    expect(laneClass).toContain('pb-2');
  });

  it('图表里每一行按钮的行内样式和列表相同，文字不再被泳道宽度多推一次', async () => {
    // 几何本身（行首文字有没有被泳道再缩进一次）在真实 Chromium 里核对
    servePages([linear()]);
    await render();
    const listStyles = qa('button[aria-expanded]').map((button) => button.getAttribute('style'));
    await click(tab('History graph'));
    const graphStyles = qa('button[aria-expanded]').map((button) => button.getAttribute('style'));
    expect(listStyles).toHaveLength(2);
    expect(graphStyles).toEqual(listStyles);
  });

  it('提交行在消息文字前显示 ref 徽标，图表标签下泳道列不额外偏移', async () => {
    servePages([
      [
        commit(
          'c2',
          ['c1'],
          [
            { kind: 'head', name: 'HEAD' },
            { kind: 'local', name: 'main' },
            { kind: 'tag', name: 'v1.2.3' },
            { kind: 'remote', name: 'origin/main' },
          ]
        ),
        commit('c1'),
      ],
    ]);
    await render();
    const badgeNames = (button: Element) =>
      [...button.querySelectorAll('[data-git-ref]')].map((element) => element.textContent);
    const listButton = qa('button[aria-expanded]')[0] as HTMLElement;
    // 按角色顺序排列，最多显示 3 个，第 4 个折叠成 +1
    expect(
      [...listButton.querySelectorAll('[data-git-ref]')].map((element) =>
        element.getAttribute('data-git-ref')
      )
    ).toEqual(['head', 'remote', 'local']);
    expect(badgeNames(listButton)).toEqual(['HEAD', '', '']);
    expect(listButton.querySelector('[data-git-refs-more]')?.textContent).toBe('+1');
    // 徽标在 subject 文字之前、按钮内部
    const text = listButton.textContent ?? '';
    expect(text.indexOf('subject c2')).toBeGreaterThan(text.indexOf('v1.2.3'));
    expect(listButton.getAttribute('style')).toBeNull();
    // 没有 ref 的行不渲染徽标组
    expect(qa('button[aria-expanded]')[1]?.querySelector('[data-git-refs]')).toBeNull();

    const listStyles = qa('button[aria-expanded]').map((button) => button.getAttribute('style'));
    await click(tab('History graph'));
    const graphButton = qa('button[aria-expanded]')[0] as HTMLElement;
    expect(badgeNames(graphButton)).toEqual(['HEAD', '', '']);
    expect(graphButton.querySelector('[data-git-refs]')).not.toBeNull();
    // 按钮自身没有 padding-left / inline 样式，泳道列在按钮内部、徽标和标题之前
    expect(qa('button[aria-expanded]').map((button) => button.getAttribute('style'))).toEqual(
      listStyles
    );
    const strip = graphButton.firstElementChild as HTMLElement | null;
    expect(strip?.querySelector('svg')).not.toBeNull();
    expect(strip?.nextElementSibling?.textContent).toContain('subject c2');
  });

  it('窄列表里多个 ref 只留一个徽标，tag 名字仍显示，其余收进 +N', async () => {
    servePages([
      [
        commit(
          'c2',
          ['c1'],
          [
            { kind: 'head', name: 'HEAD' },
            { kind: 'local', name: 'main' },
            { kind: 'tag', name: 'v1.2.3' },
            { kind: 'remote', name: 'origin/main' },
          ]
        ),
      ],
    ]);
    await render();
    const button = qa('button[aria-expanded]')[0] as HTMLElement;
    const scroller = button.parentElement?.parentElement?.parentElement as HTMLElement;
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 280 });
    await act(async () => {
      scroller.dispatchEvent(scrollEvent());
    });

    const badges = [...button.querySelectorAll('[data-git-ref]')].map(
      (element) => element.textContent
    );
    expect(badges).toEqual(['v1.2.3']);
    expect(button.querySelector('[data-git-refs-more]')?.textContent).toBe('+3');
    expect(button.querySelector('[data-git-refs-more]')?.getAttribute('aria-label')).toContain(
      'origin/main'
    );
    expect(button.textContent).toContain('subject c2');
  });
});

describe('GitHistoryView 图表行样式与提示', () => {
  it('图表行是单行 h-7、无 chevron、无原生 title；列表行同样使用富 Tooltip', async () => {
    servePages([[commit('c2', ['c1'], [{ kind: 'head', name: 'HEAD' }]), commit('c1')]]);
    await render();
    const listButton = qa('button[aria-expanded]')[0] as HTMLElement;
    const listClass = listButton.getAttribute('class') ?? '';
    expect(listClass).toContain('items-start');
    expect(listClass).toContain('py-1.5');
    expect(listClass).toContain('hover:bg-muted/50');
    expect(listClass).not.toContain('h-7');
    expect(listButton.getAttribute('title')).toBeNull();
    expect(listButton.getAttribute('data-slot')).toBe('tooltip-trigger');
    expect(listButton.querySelector('svg.lucide')).not.toBeNull();
    // 列表行仍是两行：摘要 + hash / author / date
    expect(listButton.querySelector('time')).not.toBeNull();

    await click(tab('History graph'));
    const graphButton = qa('button[aria-expanded]')[0] as HTMLElement;
    const graphClass = graphButton.getAttribute('class') ?? '';
    expect(graphClass).toContain('h-7');
    expect(graphClass).toContain('items-center');
    expect(graphClass).toContain('px-2');
    expect(graphClass).toContain('transition-colors');
    expect(graphClass).toContain('hover:bg-accent/50');
    expect(graphClass).toContain('group');
    // 行容器带 2px 行距（pb-0.5），group 挪到按钮上，悬停 diff 入口/展开区不会点亮 HEAD 圆环
    const graphRow = container.querySelector('[data-commit-hash="c2"]') as HTMLElement;
    const graphRowClass = graphRow.getAttribute('class') ?? '';
    expect(graphRowClass).toContain('pb-0.5');
    expect(graphRowClass).not.toContain('group');
    expect(graphButton.getAttribute('title')).toBeNull();
    expect(graphButton.getAttribute('data-slot')).toBe('tooltip-trigger');
    // 图表行没有展开 chevron，也没有第二行 time（徽标里的角色图标不算）
    expect(graphButton.querySelector('svg.lucide-chevron-down')).toBeNull();
    expect(graphButton.querySelector('time')).toBeNull();
    // 仍保留 aria-expanded 和点击展开
    expect(graphButton.getAttribute('aria-expanded')).toBe('false');
    await click(graphButton);
    const selected = qa('button[aria-expanded]')[0] as HTMLElement;
    expect(selected.getAttribute('aria-expanded')).toBe('true');
    expect(selected.getAttribute('class') ?? '').toContain('bg-accent');
    expect(selected.getAttribute('class') ?? '').toContain('text-accent-foreground');
    expect(
      (container.querySelector('[data-commit-hash="c2"]') as HTMLElement).dataset.heightKey
    ).toBe('c2:graph:open');

    // 列表行选中后仍用原来的 bg-brand/10
    await click(tab('History list'));
    const selectedList = qa('button[aria-expanded]')[0] as HTMLElement;
    expect(selectedList.getAttribute('aria-expanded')).toBe('true');
    expect(selectedList.getAttribute('class') ?? '').toContain('bg-brand/10');
  });

  it('图表行的收起高度键带视图，徽标和标题写在同一行', async () => {
    servePages([[commit('c2', ['c1'], [{ kind: 'local', name: 'main' }]), commit('c1')]]);
    await render();
    await click(tab('History graph'));
    const row = container.querySelector('[data-commit-hash="c2"]') as HTMLElement;
    expect(row.dataset.heightKey).toBe('c2:graph:closed');
    const button = row.querySelector('button[aria-expanded]') as HTMLElement;
    expect(button.textContent).toContain('main');
    expect(button.textContent).toContain('subject c2');
  });

  it('HEAD 提交在图表里画成空心圆环，选中后填充 accent', async () => {
    servePages([[commit('c2', ['c1'], [{ kind: 'head', name: 'HEAD' }]), commit('c1')]]);
    await render();
    await click(tab('History graph'));
    const headCircle = dotCircle(0);
    const normalCircle = dotCircle(1);
    expect(headCircle?.getAttribute('r')).toBe('4');
    expect(headCircle?.getAttribute('fill')).toBeNull();
    expect(headCircle?.getAttribute('stroke-width')).toBe('2');
    expect(headCircle?.getAttribute('class') ?? '').toContain('fill-background');
    // 普通提交是实心圆，无描边；没有角色引用时用额外配色 3
    expect(normalCircle?.getAttribute('fill')).toBe('#FFB000');
    expect(normalCircle?.getAttribute('stroke-width')).toBe('0');

    await click(qa('button[aria-expanded]')[0] as HTMLElement);
    expect(dotCircle(0)?.getAttribute('class') ?? '').toContain('fill-accent');
  });

  it('悬停 tooltip 内容包含 hash 前 8 位、作者、按 locale 的日期、完整正文和带图标的 ref', async () => {
    const entry = commit(
      '0123456789abcdef',
      ['c1'],
      [
        { kind: 'head', name: 'main' },
        { kind: 'tag', name: 'v1.0.0' },
      ]
    );
    entry.author = 'alice';
    entry.subject = 'feat: graph';
    entry.fullMessage = 'feat: graph\n\nbody line';
    entry.date = '2024-03-01T00:00:00.000Z';
    const host = document.createElement('div');
    container.appendChild(host);
    const tooltipRoot = createRoot(host as unknown as HTMLElement);
    await act(async () =>
      tooltipRoot.render(
        <GitHistoryTooltipContent
          commit={entry}
          graphRefs={{
            current: { id: 'refs/heads/main', name: 'main', revision: entry.hash },
            remote: null,
            base: null,
          }}
        />
      )
    );
    const text = host.textContent ?? '';
    expect(text).toContain('Hash:');
    expect(text).toContain('01234567');
    expect(text).not.toContain('0123456789abcdef');
    expect(text).toContain('Author:');
    expect(text).toContain('alice');
    expect(text).toContain('Date:');
    expect(text).toContain(new Date(entry.date).toLocaleString('en-US'));
    expect(text).toContain('Message:');
    expect(text).toContain('feat: graph');
    expect(text).toContain('body line');
    expect(text).toContain('References:');
    expect(text).toContain('main');
    expect(text).toContain('v1.0.0');
    expect(host.querySelector('.lucide-target')).not.toBeNull();
    expect(host.querySelector('.lucide-tag')).not.toBeNull();
    await act(async () => tooltipRoot.unmount());
  });

  it('超长多行完整正文限高滚动，保留完整内容和换行', async () => {
    const entry = commit('0123456789abcdef', ['c1'], []);
    const longBody = Array.from(
      { length: 80 },
      (_, index) => `line ${index} ${'x'.repeat(120)}`
    ).join('\n');
    entry.fullMessage = longBody;
    const host = document.createElement('div');
    container.appendChild(host);
    const tooltipRoot = createRoot(host as unknown as HTMLElement);
    await act(async () => tooltipRoot.render(<GitHistoryTooltipContent commit={entry} />));
    const message = host.querySelector('[data-git-commit-message]') as HTMLElement | null;
    expect(message?.textContent).toBe(longBody);
    expect(message?.className).toContain('max-h-');
    expect(message?.className).toContain('overflow-y-auto');
    expect(message?.className).toContain('break-words');
    expect(message?.className).toContain('whitespace-pre-wrap');
    await act(async () => tooltipRoot.unmount());
  });

  it('tooltip 按中文 locale 显示日期与中文字段名，并按角色色排序 ref', async () => {
    i18nMock.locale = 'zh';
    const entry = commit(
      '0123456789abcdef',
      [],
      [
        { kind: 'tag', name: 'v1.0.0' },
        { kind: 'local', name: 'base' },
      ]
    );
    entry.author = 'alice';
    entry.subject = 'short';
    entry.fullMessage = 'short\n\n完整正文';
    entry.date = '2024-03-01T00:00:00.000Z';
    const host = document.createElement('div');
    container.appendChild(host);
    const tooltipRoot = createRoot(host as unknown as HTMLElement);
    await act(async () =>
      tooltipRoot.render(
        <GitHistoryTooltipContent
          commit={entry}
          references={[
            { id: 'refs/tags/v1.0.0', name: 'v1.0.0', revision: entry.hash, kind: 'tag' },
            { id: 'refs/heads/base', name: 'base', revision: entry.hash, kind: 'local' },
            {
              id: 'refs/remotes/origin/main',
              name: 'origin/main',
              revision: entry.hash,
              kind: 'remote',
            },
            { id: 'refs/heads/main', name: 'main', revision: entry.hash, kind: 'head' },
          ]}
          graphRefs={{
            current: { id: 'refs/heads/main', name: 'main', revision: entry.hash },
            remote: { id: 'refs/remotes/origin/main', name: 'origin/main', revision: entry.hash },
            base: { id: 'refs/heads/base', name: 'base', revision: entry.hash },
          }}
        />
      )
    );
    const text = host.textContent ?? '';
    expect(text).toContain('哈希：');
    expect(text).toContain('作者：');
    expect(text).toContain('日期：');
    expect(text).toContain(new Date(entry.date).toLocaleString('zh-CN'));
    expect(text).toContain('消息：');
    expect(text).toContain('完整正文');
    expect(text).toContain('引用：');
    const refs = [...host.querySelectorAll('.bg-muted\\/60')] as HTMLElement[];
    expect(refs.map((element) => element.textContent)).toEqual([
      'main',
      'origin/main',
      'base',
      'v1.0.0',
    ]);
    expect(refs.map((element) => element.className)).toEqual([
      expect.stringContaining('text-blue-500'),
      expect.stringContaining('text-violet-700'),
      expect.stringContaining('text-orange-600'),
      expect.stringContaining('text-muted-foreground'),
    ]);
    expect(host.querySelector('.lucide-target')).not.toBeNull();
    expect(host.querySelector('.lucide-cloud')).not.toBeNull();
    expect(host.querySelector('.lucide-git-branch')).not.toBeNull();
    expect(host.querySelector('.lucide-tag')).not.toBeNull();
    await act(async () => tooltipRoot.unmount());
  });

  it('泳道列宽取全局最大列数，只占一列的行也不会缩回', async () => {
    servePages([[commit('o', ['a', 'b']), commit('b'), commit('a')]]);
    await render();
    await click(tab('History graph'));
    expect(graphRows()).toHaveLength(3);
    for (const svg of graphRows())
      expect(svg.parentElement?.getAttribute('style')).toMatch(/width:\s*23px/);
  });
});

describe('GitHistoryView 图表的虚拟行', () => {
  const graphRefs: GitGraphRefs = {
    current: { id: 'refs/heads/feature', name: 'feature', revision: 'h' },
    remote: { id: 'refs/remotes/origin/main', name: 'origin/main', revision: 'r' },
    base: null,
  };
  const entries = [
    graphEntry(
      'h',
      ['m'],
      ['refs/heads/feature'],
      [
        { kind: 'head', name: 'HEAD' },
        { kind: 'local', name: 'feature' },
      ]
    ),
    graphEntry('r', ['m'], ['refs/remotes/origin/main'], [{ kind: 'remote', name: 'origin/main' }]),
    graphEntry('m', ['o'], []),
    graphEntry('o', [], []),
  ];

  it('分歧历史渲染只读的 incoming/outgoing 虚拟行与虚线圆环，不挂点击/右键/展开', async () => {
    serveGraph(entries, graphRefs, 'm');
    await render();
    await click(tab('History graph'));

    const virtualRows = qa('[data-git-graph-virtual]');
    expect(virtualRows.map((row) => row.getAttribute('data-git-graph-virtual'))).toEqual([
      'outgoing',
      'incoming',
    ]);
    const outgoing = virtualRows[0];
    const incoming = virtualRows[1];
    expect(outgoing.textContent).toContain('Outgoing Changes');
    expect(outgoing.textContent).toContain('feature');
    expect(incoming.textContent).toContain('Incoming Changes');
    expect(incoming.textContent).toContain('origin/main');
    // 虚拟行是只读说明行：没有按钮、没有展开/差异入口，也没有 data-commit-hash
    for (const row of virtualRows) {
      expect(row.querySelector('button')).toBeNull();
      expect(row.querySelector('[data-git-open-diff]')).toBeNull();
      expect(row.hasAttribute('data-commit-hash')).toBe(false);
      expect(row.getAttribute('aria-expanded')).toBeNull();
    }
    const outgoingCircle = outgoing.querySelector('circle') as SVGElement | null;
    expect(outgoingCircle?.getAttribute('r')).toBe('5');
    expect(outgoingCircle?.getAttribute('stroke-dasharray')).toBe('3 2');
    expect(outgoingCircle?.getAttribute('stroke-width')).toBe('1.5');
    expect(outgoingCircle?.getAttribute('fill')).toBeNull();
    expect(outgoingCircle?.getAttribute('stroke')).toBe('var(--color-blue-500)');
    const incomingCircle = incoming.querySelector('circle') as SVGElement | null;
    expect(incomingCircle?.getAttribute('stroke')).toBe('var(--color-violet-700)');

    // 真实提交行仍是 4 行，列表视图不混入虚拟行
    expect(rowsOf()).toHaveLength(4);
    await click(tab('History list'));
    expect(qa('[data-git-graph-virtual]')).toHaveLength(0);
    expect(rowsOf()).toHaveLength(4);
  });
});

describe('GitHistoryView 看提交 diff 的入口', () => {
  it('行尾图标按钮是原生 button，有 aria-label，点击通知 Changes 且不展开整行', async () => {
    servePages([linear()]);
    await render();
    const entry = container.querySelector('[data-git-open-diff="c3"]') as HTMLElement | null;
    expect(entry).not.toBeNull();
    expect(entry?.tagName).toBe('BUTTON');
    expect(entry?.getAttribute('type')).toBe('button');
    expect(entry?.getAttribute('aria-label')).toBe('View diff in Changes');
    expect(entry?.getAttribute('title')).toBe('View diff in Changes');
    expect(entry?.hasAttribute('aria-expanded')).toBe(false);
    // 入口在行尾，紧跟在展开按钮后面；没有把它缩出 Tab 序的负 tabindex
    const expand = entry?.previousElementSibling as HTMLElement;
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(entry?.getAttribute('tabindex')).toBeNull();
    expect(entry?.hasAttribute('disabled')).toBe(false);

    await click(entry ?? undefined);
    expect(openCommitDiff).toHaveBeenCalledTimes(1);
    expect(openCommitDiff.mock.calls[0]?.[0]).toMatchObject({ hash: 'c3' });
    // 点入口不抢整行点击：行没有因此展开
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-git-file]')).toBeNull();
  });

  it('图表标签下入口也在行尾，徽标和泳道列不被挤位', async () => {
    servePages([
      [
        commit(
          'c2',
          ['c1'],
          [
            { kind: 'head', name: 'HEAD' },
            { kind: 'local', name: 'main' },
          ]
        ),
        commit('c1'),
      ],
    ]);
    await render();
    const listEntry = container.querySelector('[data-git-open-diff="c2"]') as HTMLElement;
    const listButton = listEntry.previousElementSibling as HTMLElement;
    expect(listButton.getAttribute('aria-expanded')).toBe('false');
    expect(listButton.querySelector('[data-git-ref]')?.textContent).toBe('HEAD');
    expect(listButton.contains(listEntry)).toBe(false);

    await click(tab('History graph'));
    const graphEntry = container.querySelector('[data-git-open-diff="c2"]') as HTMLElement;
    const graphButton = graphEntry.previousElementSibling as HTMLElement;
    const strip = graphButton.firstElementChild as HTMLElement;
    // 泳道列在按钮内部、宽 22（一列的最小宽度），主按钮没有行内偏移，徽标仍在标题前
    expect(strip.getAttribute('class') ?? '').toContain('self-stretch');
    expect(strip.getAttribute('style')).toMatch(/width:\s*22px/);
    expect(graphButton.getAttribute('style')).toBeNull();
    expect(graphButton.querySelector('[data-git-ref]')?.textContent).toBe('HEAD');
    expect(graphEntry.getAttribute('aria-label')).toBe('View diff in Changes');
  });
});

/** 假 ResizeObserver：行高由测试喂进来，模拟真实测量 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
}

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
}

const activeIntersectionObserver = () => {
  const observer = [...FakeIntersectionObserver.instances]
    .reverse()
    .find((candidate) => candidate.targets.size > 0);
  expect(observer).toBeDefined();
  return observer as FakeIntersectionObserver;
};

async function intersectSentinel(isIntersecting = true) {
  const observer = activeIntersectionObserver();
  const entries = [...observer.targets].map(
    (target) => ({ target, isIntersecting }) as IntersectionObserverEntry
  );
  await act(async () => {
    observer.callback(entries, observer as unknown as IntersectionObserver);
  });
  await act(async () => {});
}

const rowsOf = () => [...container.querySelectorAll('[data-commit-hash]')] as HTMLElement[];
const renderedHashes = () => rowsOf().map((row) => row.dataset.commitHash ?? '');
const scrollerOf = () => rowsOf()[0]?.parentElement as HTMLElement | undefined;
/** 渲染区上下两块占位的高度：没有占位时为 0 */
const spacers = () => {
  const children = [...(scrollerOf()?.children ?? [])] as HTMLElement[];
  const rowIndexes = children.flatMap((child, index) => (child.dataset.commitHash ? [index] : []));
  const first = rowIndexes[0];
  const last = rowIndexes[rowIndexes.length - 1];
  const heightOf = (child: HTMLElement | undefined) => child?.style.height || '0px';
  return {
    top: first > 0 ? heightOf(children[first - 1]) : '0px',
    bottom:
      last !== undefined && last + 1 < children.length && !children[last + 1].dataset?.commitHash
        ? heightOf(children[last + 1])
        : '0px',
  };
};

/** 把滚动容器伪装成一个能滚的盒子：视口高度和 scrollTop 都是测试说了算 */
async function layout(height: number, scrollTop = 0) {
  const scroller = scrollerOf();
  expect(scroller).not.toBeUndefined();
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: height });
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    writable: true,
    value: scrollTop,
  });
  await act(async () => {
    scroller?.dispatchEvent(scrollEvent());
  });
}

/** 让假 ResizeObserver 把这些行高报上去 */
async function measureRows(heights: Record<string, number>) {
  const observer = FakeResizeObserver.instances.find((candidate) =>
    [...candidate.targets].some((target) => (target as HTMLElement).dataset?.commitHash)
  );
  const entries = [...(observer?.targets ?? [])].flatMap((target) => {
    const height = heights[(target as HTMLElement).dataset?.commitHash ?? ''];
    if (height === undefined) return [];
    return [
      {
        target,
        contentRect: { height },
        borderBoxSize: [{ blockSize: height }],
      } as unknown as ResizeObserverEntry,
    ];
  });
  expect(entries.length).toBeGreaterThan(0);
  await act(async () => observer?.callback(entries, observer as unknown as ResizeObserver));
}

const paged = (tag: string, count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => commit(`${tag}${from + index}`));

describe('GitHistoryView 虚拟滚动', () => {
  beforeEach(() => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });

  it('视口量出来后只渲染可视窗口加 overscan，其余行换成占位', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    // 还没量到视口时不做裁剪：40 行先全铺出来
    expect(rowsOf()).toHaveLength(40);

    await layout(200);
    // 视口 200 / 估算行高 43 → 5 行可见，上下 overscan 各 6 行
    expect(rowsOf()).toHaveLength(11);
    expect(renderedHashes()[0]).toBe('a0');
    // 下方占位撑住剩下 29 行的高度
    expect(spacers()).toEqual({ top: '0px', bottom: `${29 * 43}px` });
  });

  it('滚到中段时窗口跟着走，上方也留出等高占位', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    await layout(200);
    await layout(200, 500);

    // 500 / 43 = 11.6：第 11 行压在视口上边缘，overscan 往前 6 行
    expect(renderedHashes()[0]).toBe('a5');
    expect(spacers().top).toBe(`${5 * 43}px`);
    // 视口里 5 行，右端再加 overscan 6 行
    expect(renderedHashes()).toHaveLength(18);
  });

  it('同一 scrollTop 下加载更多：已渲染的行不动，只有下方占位变长', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await layout(200, 300);
    const before = renderedHashes();
    const spacerBefore = spacers();

    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    expect(renderedHashes()).toEqual(before);
    // 多出来的 20 行只让下方占位变高
    expect(spacers()).toEqual({
      top: spacerBefore.top,
      bottom: `${Number.parseInt(spacerBefore.bottom, 10) + 20 * 43}px`,
    });
  });

  it('切换图表标签不重置滚动，两个标签按各自的估算行高渲染', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    await layout(200, 500);
    const listHashes = renderedHashes();
    expect(listHashes[0]).toBe('a5');
    expect(listHashes).toHaveLength(18);

    await click(tab('History graph'));
    // 图表单独拉取第一页 20 条；按实际行距 26.25 估算（24.5 行高 + 1.75 行距）：
    // 500 落在第 19 行，往前 overscan 6 行从第 13 行开始，到第 20 行结束
    expect(renderedHashes()[0]).toBe('a13');
    expect(renderedHashes()).toHaveLength(7);
    expect(spacers()).toEqual({ top: `${13 * 26.25}px`, bottom: '0px' });
    // 泳道按行渲染：窗口里每一行都还带着自己的泳道图
    expect(graphRows()).toHaveLength(7);
    expect(harness.git.graphHistory).toHaveBeenLastCalledWith({
      ...request,
      skip: 0,
      limit: 20,
    });

    await click(tab('History list'));
    // 切回列表仍按 43 估算，窗口和切走前一致
    expect(renderedHashes()).toEqual(listHashes);
    expect(Number(scrollerOf()?.scrollTop ?? 0)).toBe(500);
  });

  it('量到真实行高后按测量结果重算，不等高也不再错位', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await layout(200, 500);
    const before = renderedHashes();

    // 窗口里的行都量成 80（比估算的 43 高）：窗口上方那几行按真实高度重算
    await measureRows(Object.fromEntries(before.map((hash) => [hash, 80])));

    // 15 行量成 80：总高 5*43 + 15*80 = 1415，500 落在第 8 行（上方 5*43 + 3*80 = 455），
    // overscan 往前 6 行 → 从第 2 行开始，上方占位 2 * 43
    expect(renderedHashes()[0]).toBe('a2');
    expect(spacers().top).toBe(`${2 * 43}px`);
    // 窗口到第 18 行（上方 5*43 + 13*80 = 1255），下方占位 1415 - 1255
    expect(spacers().bottom).toBe('160px');
  });

  it('展开行变高只影响它后面的行，上面的位置不动', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    harness.git.commitFiles.mockResolvedValue({
      ok: true,
      files: [{ path: 'src/x.ts', status: 'modified' }],
    });
    await render();
    await layout(200, 300);
    const firstBefore = renderedHashes()[0];
    const spacerBefore = spacers();

    // 展开窗口里的第 8 行（提交 a8）：它上方的行不该被顶走
    const target = qa('button[aria-expanded]')[8] as HTMLElement;
    await click(target);
    const expandedHash = (target.closest('[data-commit-hash]') as HTMLElement).dataset.commitHash;
    expect(expandedHash).toBe('a8');
    await measureRows({ [expandedHash ?? '']: 300 });

    expect(renderedHashes()[0]).toBe(firstBefore);
    expect(spacers().top).toBe(spacerBefore.top);
    // 展开的那一行吃掉 257px，后面能进窗口的行少 3 行
    expect(renderedHashes()).toHaveLength(15);
    // 总高 8*43 + 300 + 11*43 = 1117，窗口到第 15 行（8*43 + 300 + 6*43 = 902）
    expect(spacers().bottom).toBe('215px');
  });

  it('空历史不渲染占位，只留下空状态', async () => {
    servePages([[]]);
    await render();
    expect(rowsOf()).toHaveLength(0);
    expect(container.textContent).toContain('No commits yet.');
  });

  it('有焦点的行滚出窗口后仍留在 DOM 里，焦点不会掉到 body', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    await layout(200);
    const focused = rowsOf()
      .find((row) => row.dataset.commitHash === 'a1')
      ?.querySelector('button[aria-expanded]') as HTMLElement;
    expect(focused).not.toBeNull();
    await act(async () => {
      focused.dispatchEvent(new window.Event('focusin', { bubbles: true }) as unknown as Event);
    });

    // 滚到靠近末尾：a1 早就在窗口和 overscan 之外
    await layout(200, 1400);
    expect(renderedHashes()).toContain('b39');
    // 拿着焦点的那个按钮还是同一个节点，没被卸载
    expect(focused.isConnected).toBe(true);
    expect(renderedHashes()[0]).toBe('a1');
    // 它前后的占位加上它自己的估算高度，总高和全量渲染一致：40 行 × 43
    const children = [...(scrollerOf()?.children ?? [])] as HTMLElement[];
    const filler = children
      .filter((child) => !child.dataset.commitHash)
      .reduce((sum, child) => sum + (Number.parseFloat(child.style.height) || 0), 0);
    expect(filler + rowsOf().length * 43).toBe(40 * 43);
  });

  it('窗口外的展开行因为展开了别的行而收起后，不再按展开时量到的高度占位', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    harness.git.commitFiles.mockResolvedValue({
      ok: true,
      files: [{ path: 'src/x.ts', status: 'modified' }],
    });
    await render();
    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    await layout(200);
    await click(qa('button[aria-expanded]')[1] as HTMLElement);
    await measureRows({ a1: 300 });

    // 滚走后展开窗口里的另一行：a1 跟着收起，但它此刻不在 DOM 里，量不到新高度
    await layout(200, 1200);
    expect(renderedHashes()).not.toContain('a1');
    await click(qa('button[aria-expanded]')[0] as HTMLElement);

    // 窗口上方全是收起的行：上方占位就是「行数 × 估算行高」，不再多算 a1 展开时的 257px
    // 第二页的提交号接着第一页编（b20 起），所以去掉前缀就是行号
    const index = Number(renderedHashes()[0].slice(1));
    expect(index).toBeGreaterThan(1);
    expect(spacers().top).toBe(`${index * 43}px`);
  });

  it('虚拟滚动窗口里的 ref 徽标随行出现，滚动后跟着换行，收起行仍按 43 估算', async () => {
    const rows = paged('a', 20);
    rows[0] = commit(
      'a0',
      [],
      [
        { kind: 'head', name: 'HEAD' },
        { kind: 'local', name: 'main' },
      ]
    );
    rows[12] = commit('a12', [], [{ kind: 'tag', name: 'v2.0.0' }]);
    servePages([rows]);
    await render();
    await layout(200);
    const refNames = (hash: string) =>
      [
        ...(container
          .querySelector(`[data-commit-hash="${hash}"]`)
          ?.querySelectorAll('[data-git-ref]') ?? []),
      ].map((element) => element.textContent);
    expect(renderedHashes()).toContain('a0');
    expect(refNames('a0')).toEqual(['HEAD', '']);
    expect(
      container
        .querySelector('[data-commit-hash="a0"] [data-git-ref="local"]')
        ?.getAttribute('aria-label')
    ).toBe('main');
    expect(container.querySelector('[data-commit-hash="a12"]')).toBeNull();
    // 20 行里渲染 11 行，其余占位仍按估算的 43 撑高：徽标没有把收起行撑高
    expect(spacers().bottom).toBe(`${9 * 43}px`);

    await layout(200, 500);
    expect(renderedHashes()).toContain('a12');
    expect(refNames('a12')).toEqual(['v2.0.0']);
    expect(refNames('a0')).toEqual([]);
  });

  it('徽标不改变收起行高度测量，展开行仍记在 hash:open 上', async () => {
    const rows = paged('a', 20);
    rows[8] = commit('a8', [], [{ kind: 'local', name: 'main' }]);
    servePages([rows]);
    await render();
    await layout(200, 300);
    const collapsed = container.querySelector('[data-commit-hash="a8"]') as HTMLElement;
    expect(collapsed.dataset.heightKey).toBe('a8:list:closed');
    expect(collapsed.querySelector('[data-git-ref]')?.textContent).toBe('main');

    await click(collapsed.querySelector('button[aria-expanded]') as HTMLElement);
    const expanded = container.querySelector('[data-commit-hash="a8"]') as HTMLElement;
    expect(expanded.dataset.heightKey).toBe('a8:list:open');
    await measureRows({ a8: 300 });
    // 与没有徽标时相同：展开行占 300，其余收起行仍按 43 估算
    expect(spacers().bottom).toBe('215px');

    // 收起后不再使用展开时量到的 300，回到 43 的估算高度
    await click(expanded.querySelector('button[aria-expanded]') as HTMLElement);
    expect(
      (container.querySelector('[data-commit-hash="a8"]') as HTMLElement).dataset.heightKey
    ).toBe('a8:list:closed');
    expect(spacers().bottom).toBe('86px');
  });

  it('行尾入口不改变收起行高度：量到的 42.75 照旧参与窗口计算', async () => {
    servePages([paged('a', 20)]);
    await render();
    await layout(200);
    expect(container.querySelector('[data-git-open-diff="a0"]')).not.toBeNull();
    const rendered = renderedHashes();
    await measureRows(Object.fromEntries(rendered.map((hash) => [hash, 42.75])));
    // 窗口里 11 行各 42.75，其余 9 行仍按估算的 43：下方占位 = 9 × 43
    expect(spacers().bottom).toBe(`${9 * 43}px`);
    expect(qa('[data-git-open-diff]')).toHaveLength(rendered.length);
  });

  it('入口可获得焦点，焦点所在行滚出窗口后仍留在 DOM 里', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await layout(200);
    const entry = container.querySelector('[data-git-open-diff="a1"]') as HTMLElement;
    expect(entry).not.toBeNull();
    await act(async () => {
      entry.dispatchEvent(new window.Event('focusin', { bubbles: true }) as unknown as Event);
    });
    await layout(200, 1400);
    expect(renderedHashes()[0]).toBe('a1');
    expect(entry.isConnected).toBe(true);
  });

  it('图表收起行按实际行距 26.25 估算，列表量到的高度不会串到图表', async () => {
    servePages([paged('a', 20)]);
    await render();
    await layout(200);
    expect(rowsOf()).toHaveLength(11);
    await measureRows({ a0: 80 });

    await click(tab('History graph'));
    expect(
      container.querySelector('[data-commit-hash="a0"]')?.getAttribute('data-height-key')
    ).toBe('a0:graph:closed');
    // 图表按 26.25 估算：200 / 26.25 = 8 行可见 + 6 行 overscan = 14 行，不复用列表量到的 80
    expect(rowsOf()).toHaveLength(14);
    expect(spacers()).toEqual({ top: '0px', bottom: `${6 * 26.25}px` });
  });

  it('从 Changes 切回 History 时，被虚拟窗口裁掉的选中行会滚回可视区', async () => {
    servePages([paged('a', 20)]);
    initialSelection = commit('a15');
    await render();
    await layout(200);
    expect(renderedHashes()).toContain('a15');
    expect(Number(scrollerOf()?.scrollTop ?? 0)).toBeGreaterThan(0);
    expect(
      container
        .querySelector('[data-commit-hash="a15"] button[aria-expanded]')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
  });

  it('选中提交在后面的分页里：切回 History 会自动翻页直到它出现并定位', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    initialSelection = commit('b25');
    await render();
    await act(async () => {});
    await act(async () => {});
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0, 20]);
    await layout(200);
    expect(renderedHashes()).toContain('b25');
  });
});

describe('GitHistoryView 自动加载与加载 / 空状态视觉', () => {
  beforeEach(() => {
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  });

  it('列表滚到底部 sentinel 进入视口时自动加载下一页', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    const observer = activeIntersectionObserver();
    expect(observer.options?.root).toBe(scrollerOf());
    expect(observer.options?.rootMargin).toBe('80px');
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0]);
    expect(container.querySelector('[data-git-history-sentinel] button')?.textContent).toBe(
      'Load more commits'
    );

    await intersectSentinel();
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0, 20]);
    expect(rowsOf()).toHaveLength(40);
    expect(container.querySelector('[data-git-history-sentinel]')).toBeNull();
  });

  it('图表标签下同样在 sentinel 可见时自动加载下一页', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    await click(tab('History graph'));
    expect(harness.git.graphHistory.mock.calls.map(([called]) => called.skip)).toEqual([0]);

    await intersectSentinel();
    expect(harness.git.graphHistory.mock.calls.map(([called]) => called.skip)).toEqual([0, 20]);
    expect(rowsOf()).toHaveLength(40);
  });

  it('sentinel 连续触发不会重复请求同一页，旧观察器会断开', async () => {
    servePages([paged('a', 20), paged('b', 20, 20), paged('c', 20, 40)]);
    await render();
    const observer = activeIntersectionObserver();
    const entries = [...observer.targets].map(
      (target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry
    );
    await act(async () => {
      observer.callback(entries, observer as unknown as IntersectionObserver);
      observer.callback(entries, observer as unknown as IntersectionObserver);
    });
    await act(async () => {});
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0, 20]);
    expect(observer.targets.size).toBe(0);

    await intersectSentinel();
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0, 20, 40]);
  });

  it('未触底时 Load more commits 按钮仍可显式加载下一页', async () => {
    servePages([paged('a', 20), paged('b', 20, 20)]);
    await render();
    expect(activeIntersectionObserver().targets.size).toBe(1);
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0]);

    await click(
      qa('button').find((element) => element.textContent === 'Load more commits') as
        | HTMLElement
        | undefined
    );
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0, 20]);
    expect(rowsOf()).toHaveLength(40);
  });

  it('初始加载显示全高居中的 spinner，不提前渲染空状态', async () => {
    type HistoryResult = { ok: true; commits: GitHistoryEntry[]; hasMore: boolean };
    let resolveHistory: ((value: HistoryResult) => void) | undefined;
    harness.git.history.mockImplementation(
      () =>
        new Promise<HistoryResult>((resolve) => {
          resolveHistory = resolve;
        })
    );
    await render();
    const loading = container.querySelector(
      '[data-git-history-loading="initial"]'
    ) as HTMLElement | null;
    expect(loading).not.toBeNull();
    expect(loading?.getAttribute('class')).toContain('h-full');
    expect(loading?.querySelector('svg')?.getAttribute('class')).toContain('animate-spin');
    expect(container.querySelector('[data-git-history-empty]')).toBeNull();
    expect(container.querySelector('[data-git-history-sentinel]')).toBeNull();

    await act(async () => {
      resolveHistory?.({ ok: true, commits: linear(), hasMore: false });
    });
    expect(container.querySelector('[data-git-history-loading="initial"]')).toBeNull();
    expect(rowsOf()).toHaveLength(2);
  });

  it('加载下一页时在底部 sentinel 显示 spinner，而不是全高初始加载', async () => {
    type HistoryResult = { ok: true; commits: GitHistoryEntry[]; hasMore: boolean };
    harness.git.history.mockImplementationOnce(() =>
      Promise.resolve({ ok: true, commits: paged('a', 20), hasMore: true })
    );
    let resolveNext: ((value: HistoryResult) => void) | undefined;
    harness.git.history.mockImplementationOnce(
      () =>
        new Promise<HistoryResult>((resolve) => {
          resolveNext = resolve;
        })
    );
    await render();
    const observer = activeIntersectionObserver();
    const entries = [...observer.targets].map(
      (target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry
    );
    await act(async () => {
      observer.callback(entries, observer as unknown as IntersectionObserver);
    });
    await act(async () => {});
    expect(container.querySelector('[data-git-history-loading="initial"]')).toBeNull();
    const sentinel = container.querySelector('[data-git-history-sentinel]') as HTMLElement | null;
    expect(sentinel).not.toBeNull();
    expect(sentinel?.querySelector('svg')?.getAttribute('class')).toContain('animate-spin');
    expect(sentinel?.querySelector('button')).toBeNull();

    await act(async () => {
      resolveNext?.({ ok: true, commits: paged('b', 20, 20), hasMore: false });
    });
    expect(rowsOf()).toHaveLength(40);
    expect(container.querySelector('[data-git-history-sentinel]')).toBeNull();
  });

  it('空历史显示图标与空状态文案，中英文都有', async () => {
    servePages([[]]);
    await render();
    const empty = () => container.querySelector('[data-git-history-empty]') as HTMLElement | null;
    expect(empty()).not.toBeNull();
    expect(empty()?.querySelector('svg')).not.toBeNull();
    expect(empty()?.textContent).toBe('No commits yet.');

    i18nMock.locale = 'zh';
    await click(tab('History graph'));
    expect(empty()).not.toBeNull();
    expect(empty()?.querySelector('svg')).not.toBeNull();
    expect(empty()?.textContent).toBe('暂无提交。');
  });
});
