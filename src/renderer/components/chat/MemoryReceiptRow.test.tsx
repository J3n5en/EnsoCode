import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addToast } from '@/components/ui/toast';
import { extractMemoryWriteDiffIdsFromMessages, SessionMemoryReceiptRow } from './MemoryReceiptRow';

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

describe('Memory A3 — SessionMemoryReceiptRow (display-only in-conversation receipt)', () => {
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
            op: 'add',
            spaceId: 'proj:demo',
            relPath: 'decisions/other.md',
            title: 'Other Session Note',
            beforeMarkdown: null,
            afterMarkdown: 'other',
            sourceSessionIds: ['sess-other'],
          },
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

  it('shows only this session items ("Remembered 2 items from this conversation · View · Undo") and wires safe per-op undo + conflict force undo', async () => {
    await act(async () => {
      root!.render(<SessionMemoryReceiptRow sessionId="sess-current" />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(diffsMock).toHaveBeenCalledWith({ limit: 20, sessionId: 'sess-current' });

    const receipt = container.querySelector('[data-enso="memory-session-receipt"]');
    expect(receipt).toBeTruthy();
    expect(receipt?.textContent).toContain('Remembered 2 items from this conversation');

    // 点 View 展开明细，确认仅列出 sess-current 的 2 条而不包含 sess-other
    const viewBtn = container.querySelector<HTMLButtonElement>('[data-enso="memory-receipt-view"]');
    expect(viewBtn).toBeTruthy();
    await act(async () => {
      viewBtn!.click();
    });
    const details = container.querySelector('[data-enso="memory-receipt-details"]');
    expect(details?.textContent).toContain('Use pnpm');
    expect(details?.textContent).toContain('Port 43123');
    expect(details?.textContent).not.toContain('Other Session Note');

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
          opIndex: 1,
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
    expect(undoDiffMock).toHaveBeenCalledWith('diff-dream', { opIndex: 1 });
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
    expect(undoDiffMock).toHaveBeenLastCalledWith('diff-dream', { opIndex: 1, force: true });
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
      root!.render(<SessionMemoryReceiptRow sessionId="sess-current" />);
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

  it('点条目展开摘要与正文预览（不含 frontmatter），再点收起，互不影响', async () => {
    await renderDetails([
      { afterMarkdown: note('摘要甲', '# 正文甲\n- 第二行') },
      { op: 'delete', beforeMarkdown: note('摘要乙', '被删的正文') },
    ]);
    expect(all('memory-receipt-item-preview').length).toBe(0);

    await click('memory-receipt-item-toggle');
    expect(all('memory-receipt-item-toggle')[0].getAttribute('aria-expanded')).toBe('true');
    expect(all('memory-receipt-item-toggle')[1].getAttribute('aria-expanded')).toBe('false');
    expect(all('memory-receipt-item-abstract')[0].textContent).toBe('摘要甲');
    expect(all('memory-receipt-item-body')[0].textContent).toBe('# 正文甲\n- 第二行');

    await click('memory-receipt-item-toggle', 1);
    expect(all('memory-receipt-item-body')[1].textContent).toBe('被删的正文');

    await click('memory-receipt-item-toggle');
    expect(all('memory-receipt-item-preview').length).toBe(1);

    await click('memory-receipt-view');
    expect(container.querySelector('[data-enso="memory-receipt-details"]')).toBeNull();
    await click('memory-receipt-view');
    expect(all('memory-receipt-item-preview').length).toBe(0);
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
    expect(all('memory-receipt-item-body').length).toBe(0);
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
      root!.render(<SessionMemoryReceiptRow sessionId="sess-current" />);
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
      root!.render(<SessionMemoryReceiptRow sessionId="sess-current" />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-enso="memory-receipt-undo-all"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', description: 'disk full' })
    );
  });

  it('extractMemoryWriteDiffIdsFromMessages parses diffId from successful memory_write toolResult parts', () => {
    const ids = extractMemoryWriteDiffIdsFromMessages([
      { role: 'user', content: [{ type: 'text', text: 'remember pnpm' }] },
      {
        role: 'toolResult',
        toolName: 'memory_write',
        content: [
          {
            type: 'text',
            text: '{"status":"created","id":"global/preferences/pnpm.md","diffId":"diff-abc-123"}',
          },
        ],
      },
      {
        role: 'toolResult',
        toolName: 'memory_write',
        isError: true,
        content: [{ type: 'text', text: '{"diffId":"ignored-error"}' }],
      },
    ]);
    expect(ids).toEqual(['diff-abc-123']);
  });
});
