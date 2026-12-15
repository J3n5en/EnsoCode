import type { GitFile, GitHistoryEntry } from '@shared/types/git';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHistoryView } from './GitHistoryView';

const harness = vi.hoisted(() => ({
  git: { history: vi.fn(), commitFiles: vi.fn(), commitDiff: vi.fn() },
}));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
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
const commit = (hash: string, parents: string[] = []): GitHistoryEntry => ({
  hash,
  parents,
  subject: `subject ${hash}`,
  author: 'someone',
  date: '2024-03-01T00:00:00.000Z',
});

/** 按 skip 交出分页结果，模拟 Main 的固定 head 分页 */
function servePages(pages: GitHistoryEntry[][]) {
  harness.git.history.mockImplementation((called: { skip: number }) => {
    const offsets: number[] = [];
    let offset = 0;
    for (const page of pages) {
      offsets.push(offset);
      offset += page.length;
    }
    const index = offsets.indexOf(called.skip);
    return Promise.resolve({
      ok: true,
      commits: index === -1 ? [] : pages[index],
      hasMore: index !== -1 && index < pages.length - 1,
    });
  });
}

let root: Root;
let container: HTMLElement;

async function render() {
  await act(async () =>
    root.render(
      <GitHistoryView request={request} head={null} tree={false} onToggleTree={() => {}} />
    )
  );
  // history 的 resolve 在 effect 里，等一拍再断言
  await act(async () => {});
}

const qa = (selector: string) => [...container.querySelectorAll(selector)];
const tab = (label: string) =>
  qa('[role="tab"]').find((element) => element.textContent === label) as HTMLElement | undefined;
/** 只有泳道图是自绘 svg，行首的 chevron 是 lucide 图标（带 lucide class） */
const graphRows = () => qa('svg:not(.lucide)');
const linesOf = (row: number) => [...(graphRows()[row]?.querySelectorAll('line') ?? [])];
const styleLeft = (element: Element | null | undefined) => {
  const style = element?.getAttribute('style') ?? '';
  return /left:\s*([^;]+)/.exec(style)?.[1]?.trim();
};
/** 提交圆点：泳道列里那个圆，位置用 left 标出第几列（列宽 12，第一列中心 6px） */
const dotX = (row: number) =>
  styleLeft(graphRows()[row]?.parentElement?.querySelector('span[aria-hidden="true"]'));
/** 展开出来的改动文件那一层里的连线：从行首下边缘接下去，穿过改动文件 */
const expandedLines = (button: HTMLElement) => {
  const id = button.getAttribute('aria-controls') ?? '';
  const files = container.querySelector(`[id="${id}"]`);
  return [...(files?.parentElement?.querySelectorAll('span[aria-hidden="true"]') ?? [])].map(
    (element) => styleLeft(element)
  );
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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, { electronAPI: { git: harness.git } });
  harness.git.history.mockReset();
  harness.git.commitFiles.mockReset().mockResolvedValue({ ok: true, files: [] });
  harness.git.commitDiff
    .mockReset()
    .mockResolvedValue({ ok: true, path: 'src/x.ts', oldText: 'a', newText: 'b' });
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
    // 线性历史只有一列：圆点都落在第一列的中心（列宽 12，中心 6）
    expect(dotX(0)).toBe('6px');
    expect(dotX(1)).toBe('6px');
    // 第一行把圆点连到下一行，第二行把上一行连进来再连出去
    expect(linesOf(0)).toHaveLength(1);
    expect(linesOf(1)).toHaveLength(2);

    await click(tab('History list'));
    expect(graphRows()).toHaveLength(0);
    expect(qa('button[aria-expanded]')).toHaveLength(2);
  });

  it('merge 提交在图表里分出第二条泳道', async () => {
    servePages([[commit('m', ['a', 'b']), commit('a', ['c']), commit('b', ['c']), commit('c')]]);
    await render();
    await click(tab('History graph'));

    // merge 行：一条通向第一列，一条通向第二列（12 + 6）
    const fork = linesOf(0).map((line) => [line.getAttribute('x1'), line.getAttribute('x2')]);
    expect(fork).toEqual([
      ['6', '6'],
      ['6', '18'],
    ]);
    // 第二条分支的圆点落在第二列
    expect(dotX(2)).toBe('18px');
    // 两条分支在最后一个提交处合流：圆点回到第一列，第二列的线斜着并进来
    expect(dotX(3)).toBe('6px');
    expect(linesOf(3).map((line) => line.getAttribute('x1'))).toEqual(['6', '18']);
  });

  it('列表和图表共用同一份分页数据，跨页时泳道不跳变', async () => {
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
    expect(dotX(2)).toBe('18px');
    expect(harness.git.history).toHaveBeenLastCalledWith({ ...request, skip: 1, limit: 20 });
    expect(harness.git.history.mock.calls.map(([called]) => called.skip)).toEqual([0, 1]);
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
    // 这一行有一条往下走的线：行首里那段画到圆点下方，改动文件那一层再从行首下边缘接上
    expect(expandedLines(row)).toEqual(['6px']);
  });

  it('空历史两个标签都只说没有提交', async () => {
    servePages([[]]);
    await render();
    expect(container.textContent).toContain('No commits yet.');
    await click(tab('History graph'));
    expect(container.textContent).toContain('No commits yet.');
    expect(graphRows()).toHaveLength(0);
  });

  it('展开后的改动文件没有垂直外边距，画延长线的容器自己留垂直内边距', async () => {
    // 几何本身（泳道线有没有被外边距顶出缝）在真实 Chromium 里核对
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
    expect(fileClass).not.toMatch(/(^|\s)-?(my|mt|mb)-/);
    expect(laneClass).toMatch(/(^|\s)py-/);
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
});
