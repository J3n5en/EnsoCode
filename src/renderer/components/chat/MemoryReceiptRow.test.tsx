import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addToast } from '@/components/ui/toast';
import { TurnMemoryReceiptRow } from './MemoryReceiptRow';
import { HoldTimelinePositionContext } from './timelineFollow';

const openSettingsMock = vi.fn();

vi.mock('@/i18n', async () => {
  const { translate } = await import('@shared/i18n');
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) => translate('en', key, params),
    }),
  };
});

vi.mock('@/components/ui/toast', () => ({
  addToast: vi.fn(),
}));

vi.mock('@/stores/appView', () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
}));

vi.mock('./EditDiff', () => ({
  EditDiff: ({
    snapshot,
    diffStyle = 'split',
  }: {
    snapshot: { oldText: string; newText: string };
    diffStyle?: string;
  }) => <pre data-diff={diffStyle}>{`${snapshot.oldText}=>${snapshot.newText}`}</pre>,
}));

describe('Memory A3 — TurnMemoryReceiptRow (display-only in-conversation receipt)', () => {
  let root: Root | null = null;
  let container: HTMLElement;
  const diffsMock = vi.fn();
  const undoDiffMock = vi.fn();

  beforeEach(() => {
    const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: dom.HTMLElement,
      Node: dom.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    diffsMock.mockResolvedValue([
      {
        id: 'diff-dream',
        spaceId: 'proj:demo',
        trigger: 'dream',
        createdAt: '2026-12-25T09:10:00.000Z',
        revertedAt: null,
        revertedOpIndices: [],
        summary: 'Consolidated two sessions',
        operations: [
          {
            op: 'update',
            spaceId: 'proj:demo',
            relPath: 'preferences/pnpm.md',
            title: 'Use pnpm',
            beforeMarkdown: 'old',
            afterMarkdown: 'new',
            sourceSessionIds: ['sess-current'],
          },
        ],
      },
      {
        id: 'diff-write',
        spaceId: 'proj:demo',
        trigger: 'manual',
        createdAt: '2026-12-25T09:12:00.000Z',
        revertedAt: null,
        revertedOpIndices: [],
        summary: 'Remembered: Port 43123',
        operations: [
          {
            op: 'add',
            spaceId: 'proj:demo',
            relPath: 'decisions/port.md',
            title: 'Port 43123',
            beforeMarkdown: null,
            afterMarkdown: 'port 43123',
            sessionId: 'sess-current',
            sourceSessionIds: ['sess-current'],
          },
        ],
      },
    ]);
    undoDiffMock.mockResolvedValue({ ok: true, restored: 1, skipped: 0, conflicts: [] });

    (dom.window as unknown as Record<string, unknown>).electronAPI = {
      memory: {
        onChanged: () => () => {},
        v2: {
          diffs: diffsMock,
          undoDiff: undoDiffMock,
        },
      },
    };
    container = dom.document.getElementById('root') as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.clearAllMocks();
  });

  it('queries by the turn diff ids only ("Updated 2 memory notes in this turn · View · Undo") and wires safe per-op undo + conflict force undo', async () => {
    await act(async () => {
      root!.render(<TurnMemoryReceiptRow diffIds={['diff-dream', 'diff-write']} />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(diffsMock).toHaveBeenCalledWith({ diffIds: ['diff-dream', 'diff-write'] });

    const receipt = container.querySelector('[data-enso="memory-session-receipt"]');
    expect(receipt).toBeTruthy();
    expect(receipt?.textContent).toContain('Updated 2 memory notes in this turn');

    const viewBtn = container.querySelector<HTMLButtonElement>('[data-enso="memory-receipt-view"]');
    expect(viewBtn).toBeTruthy();
    await act(async () => {
      viewBtn!.click();
    });
    const details = container.querySelector('[data-enso="memory-receipt-details"]');
    expect(details?.textContent).toContain('Use pnpm');
    expect(details?.textContent).toContain('Port 43123');

    // 点 Open Memory 打开记忆设置页
    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-enso="memory-receipt-open-memory"]'
    );
    await act(async () => {
      openBtn!.click();
    });
    expect(openSettingsMock).toHaveBeenCalledWith({ category: 'memory', rowId: 'memory.root' });

    // 单条撤回命中冲突 -> 展示冲突提示与 Force undo，不覆盖用户修改
    undoDiffMock.mockResolvedValueOnce({
      ok: false,
      restored: 0,
      skipped: 1,
      error: 'Skipped 1 modified note(s)',
      conflicts: [
        {
          opIndex: 0,
          spaceId: 'proj:demo',
          relPath: 'preferences/pnpm.md',
          reason: 'modified_since_diff',
        },
      ],
    });
    const itemUndoBtns = container.querySelectorAll<HTMLButtonElement>(
      '[data-enso="memory-receipt-item-undo"]'
    );
    expect(itemUndoBtns.length).toBe(2);
    await act(async () => {
      itemUndoBtns[0].click();
      await Promise.resolve();
    });
    expect(undoDiffMock).toHaveBeenCalledWith('diff-dream', { opIndex: 0 });
    expect(container.querySelector('[data-enso="memory-receipt-item-conflict"]')).toBeTruthy();

    // 点击 Force undo -> 带 force: true 调用
    const forceBtn = container.querySelector<HTMLButtonElement>(
      '[data-enso="memory-receipt-item-force-undo"]'
    );
    expect(forceBtn).toBeTruthy();
    await act(async () => {
      forceBtn!.click();
      await Promise.resolve();
    });
    expect(undoDiffMock).toHaveBeenLastCalledWith('diff-dream', { opIndex: 0, force: true });
  });

  const renderDetails = async (operations: object[]) => {
    diffsMock.mockResolvedValue([
      {
        id: 'd1',
        spaceId: 'proj:demo',
        trigger: 'manual',
        createdAt: '2026-12-25T09:12:00.000Z',
        revertedAt: null,
        revertedOpIndices: [],
        summary: '',
        operations: operations.map((op, index) => ({
          op: 'add',
          spaceId: 'proj:demo',
          relPath: `release/note-${index}.md`,
          title: `Note ${index}`,
          beforeMarkdown: null,
          afterMarkdown: null,
          sessionId: 'sess-current',
          ...op,
        })),
      },
    ]);
    await act(async () => {
      root!.render(<TurnMemoryReceiptRow diffIds={['d1']} />);
    });
    await click('memory-receipt-view');
  };
  const all = (name: string) =>
    container.querySelectorAll<HTMLButtonElement>(`[data-enso="${name}"]`);
  const click = (name: string, index = 0) =>
    act(async () => {
      all(name)[index].click();
    });
  const note = (abstract: string, body: string) =>
    `---\ntitle: "T"\nabstract: "${abstract}"\nkeywords: []\nsource: observed\n---\n\n${body}\n`;

  const diffTexts = () =>
    [...container.querySelectorAll('[data-diff]')].map((el) => el.textContent);
  /** linkedom 不做布局，用固定值代替展开区的宽度 */
  const setPreviewWidth = (width: number) =>
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => width,
    });

  it('展开后对比这次变更的前后全文，收起时不渲染 diff，条目互不影响', async () => {
    const before = note('旧摘要', '第一行\n旧的第二行');
    const after = note('新摘要', '第一行\n新的第二行\n第三行');
    const removed = note('摘要乙', '被删的正文');
    await renderDetails([
      { op: 'update', beforeMarkdown: before, afterMarkdown: after },
      { afterMarkdown: after },
      { op: 'delete', beforeMarkdown: removed },
    ]);
    expect(diffTexts()).toEqual([]);

    await click('memory-receipt-item-toggle');
    expect(all('memory-receipt-item-toggle')[0].getAttribute('aria-expanded')).toBe('true');
    expect(all('memory-receipt-item-toggle')[1].getAttribute('aria-expanded')).toBe('false');
    expect(all('memory-receipt-item-abstract')[0].textContent).toBe('新摘要');
    expect(diffTexts()).toEqual([`${before}=>${after}`]);

    await click('memory-receipt-item-toggle', 1);
    await click('memory-receipt-item-toggle', 2);
    expect(diffTexts()).toEqual([`${before}=>${after}`, `=>${after}`, `${removed}=>`]);
    expect(all('memory-receipt-item-abstract')[2].textContent).toBe('摘要乙');

    await click('memory-receipt-item-toggle');
    expect(diffTexts()).toEqual([`=>${after}`, `${removed}=>`]);
  });

  it('收起时标题行就有增删行数，没有内容的条目不显示', async () => {
    await renderDetails([
      { op: 'update', beforeMarkdown: 'a\nb\nc', afterMarkdown: 'a\nx\nc\nd' },
      { afterMarkdown: 'a\nb' },
      { op: 'delete', beforeMarkdown: 'a\nb\nc' },
      { op: 'update', beforeMarkdown: 'a', afterMarkdown: 'a' },
      {},
    ]);
    const stats = [...all('memory-receipt-item-toggle')].map(
      (toggle) => toggle.querySelector('[data-enso="memory-diff-stats"]')?.textContent ?? null
    );
    expect(stats).toEqual(['+2-1', '+2', '-3', 'No line changes', null]);
  });

  it('同一篇笔记改了多次，每条只对比自己那一次；已撤销的仍能看', async () => {
    diffsMock.mockResolvedValue(
      [
        { id: 'newer', before: 'v2', after: 'v3', revertedAt: null },
        { id: 'older', before: 'v1', after: 'v2', revertedAt: '2026-12-25T10:00:00.000Z' },
      ].map(({ id, before, after, revertedAt }) => ({
        id,
        spaceId: 'proj:demo',
        trigger: 'manual',
        createdAt: '2026-12-25T09:12:00.000Z',
        revertedAt,
        summary: '',
        operations: [
          {
            op: 'update',
            spaceId: 'proj:demo',
            relPath: 'same.md',
            title: 'Same',
            beforeMarkdown: before,
            afterMarkdown: after,
            sessionId: 'sess-current',
          },
        ],
      }))
    );
    await act(async () => {
      root!.render(<TurnMemoryReceiptRow diffIds={['newer', 'older']} />);
    });
    await click('memory-receipt-view');
    await click('memory-receipt-item-toggle', 0);
    await click('memory-receipt-item-toggle', 1);
    expect(diffTexts()).toEqual(['v2=>v3', 'v1=>v2']);
    expect(all('memory-receipt-item-undo').length).toBe(1);
  });

  it('放得下时双栏，窄了改单栏', async () => {
    for (const [width, style] of [
      [800, 'split'],
      [330, 'unified'],
    ] as const) {
      setPreviewWidth(width);
      await renderDetails([{ op: 'update', beforeMarkdown: 'a', afterMarkdown: 'b' }]);
      await click('memory-receipt-item-toggle');
      expect(container.querySelector('[data-diff]')?.getAttribute('data-diff')).toBe(style);
      await click('memory-receipt-item-toggle');
      await click('memory-receipt-view');
    }
  });

  it('展开和收起都先让时间线停止贴底', async () => {
    const hold = vi.fn();
    await act(async () => {
      root!.render(
        <HoldTimelinePositionContext.Provider value={hold}>
          <TurnMemoryReceiptRow diffIds={['diff-dream', 'diff-write']} />
        </HoldTimelinePositionContext.Provider>
      );
    });
    await click('memory-receipt-view');
    await click('memory-receipt-item-toggle');
    await click('memory-receipt-item-toggle');
    await click('memory-receipt-view');
    expect(hold).toHaveBeenCalledTimes(4);
  });

  it('点撤销只撤回，不展开条目', async () => {
    await renderDetails([{ afterMarkdown: note('摘要', '正文') }]);
    await click('memory-receipt-item-undo');
    expect(undoDiffMock).toHaveBeenCalledWith('d1', { opIndex: 0 });
    expect(all('memory-receipt-item-preview').length).toBe(0);
  });

  it('展开区的打开记忆本链接打开记忆设置页', async () => {
    await renderDetails([{ afterMarkdown: note('摘要', '正文') }]);
    await click('memory-receipt-item-toggle');
    await click('memory-receipt-item-open-memory');
    expect(openSettingsMock).toHaveBeenCalledWith({ category: 'memory', rowId: 'memory.root' });
  });

  it('拿不到内容时显示提示，仍可打开记忆本', async () => {
    await renderDetails([{}, { afterMarkdown: ' \n' }]);
    await click('memory-receipt-item-toggle', 0);
    await click('memory-receipt-item-toggle', 1);
    for (const preview of all('memory-receipt-item-preview')) {
      expect(preview.textContent).toContain('No content to preview');
    }
    expect(diffTexts()).toEqual([]);
    expect(all('memory-receipt-item-open-memory').length).toBe(2);
  });

  it('整批撤回从最后一次改动往前撤，同一篇笔记被改两次也不会误判成冲突', async () => {
    const op = (title: string) => ({
      op: 'update',
      spaceId: 'proj:demo',
      relPath: 'decisions/port.md',
      title,
      beforeMarkdown: 'b',
      afterMarkdown: 'a',
      sourceSessionIds: ['sess-current'],
    });
    const diff = (id: string, operations: unknown[]) => ({
      id,
      spaceId: 'proj:demo',
      trigger: 'dream',
      createdAt: '2026-12-25T09:10:00.000Z',
      revertedAt: null,
      revertedOpIndices: [],
      summary: id,
      operations,
    });
    diffsMock.mockResolvedValue([
      diff('newer', [op('first'), op('second')]),
      diff('older', [op('origin')]),
    ]);
    await act(async () => {
      root!.render(<TurnMemoryReceiptRow diffIds={['newer', 'older']} />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-enso="memory-receipt-undo-all"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(undoDiffMock.mock.calls).toEqual([
      ['newer', { opIndex: 1 }],
      ['newer', { opIndex: 0 }],
      ['older', { opIndex: 0 }],
    ]);
  });

  it('整批撤回有条目没写回去时弹出失败提示', async () => {
    undoDiffMock.mockResolvedValue({ ok: false, restored: 0, conflicts: [], error: 'disk full' });
    await act(async () => {
      root!.render(<TurnMemoryReceiptRow diffIds={['diff-dream', 'diff-write']} />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-enso="memory-receipt-undo-all"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', description: 'disk full' })
    );
  });

  it('同一篇改多次只算一篇，展开仍逐次列出；撤掉其中一次还算一篇，全撤后换文案', async () => {
    const diff = (id: string, relPath: string, revertedAt: string | null) => ({
      id,
      spaceId: 'proj:demo',
      trigger: 'manual',
      createdAt: '2026-12-25T09:12:00.000Z',
      revertedAt,
      summary: '',
      operations: [
        {
          op: 'update',
          spaceId: 'proj:demo',
          relPath,
          title: relPath,
          beforeMarkdown: 'a',
          afterMarkdown: 'b',
        },
      ],
    });
    const headline = async (key: string, list: object[]) => {
      diffsMock.mockResolvedValue(list);
      await act(async () => {
        root!.render(<TurnMemoryReceiptRow key={key} diffIds={['x', 'y', 'z']} />);
      });
      return container.querySelector('[data-enso="memory-session-receipt"]')?.textContent;
    };
    const day = '2026-12-25T10:00:00.000Z';
    expect(
      await headline('a', [
        diff('x', 'p.md', null),
        diff('y', 'p.md', null),
        diff('z', 'q.md', null),
      ])
    ).toContain('Updated 2 memory notes in this turn');
    await click('memory-receipt-view');
    expect(all('memory-receipt-item-toggle').length).toBe(3);
    expect(await headline('b', [diff('x', 'p.md', day), diff('y', 'p.md', null)])).toContain(
      'Updated 1 memory note in this turn'
    );
    expect(await headline('c', [diff('x', 'p.md', day), diff('y', 'p.md', day)])).toContain(
      'All memory updates from this turn undone (1 note(s))'
    );
    expect(all('memory-receipt-undo-all').length).toBe(0);
  });

  it('查不到变更记录时不显示', async () => {
    diffsMock.mockResolvedValue([]);
    await act(async () => {
      root!.render(<TurnMemoryReceiptRow diffIds={['gone']} />);
    });
    expect(container.innerHTML).toBe('');
  });
});
