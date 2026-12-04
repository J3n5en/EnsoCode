import type { SecretaryRecentTriageItem } from '@shared/types/secretary';
import { parseHTML } from 'linkedom';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  recent: [] as SecretaryRecentTriageItem[],
  otherRecent: [] as SecretaryRecentTriageItem[],
  toasts: [] as unknown[],
  mutate: [] as unknown[][],
  result: { ok: true } as
    | { ok: true; todoId: string }
    | { ok: false; error: string }
    | { ok: true },
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? '')) : key,
  }),
}));
vi.mock('@/stores/sessionPeek', () => ({ openSessionPeek: () => {} }));
vi.mock('@/components/ui/toast', () => ({ addToast: (o: unknown) => h.toasts.push(o) }));
vi.mock('@/stores/secretary', () => ({
  useSecretaryStore: (selector: (state: unknown) => unknown) =>
    selector({
      secretary: { board: { recentTriage: h.recent } },
      states: { 's-b': { board: { recentTriage: h.otherRecent } } },
    }),
}));

const { SecretaryTodoTriageSummary } = await import('./SecretaryTodoTriageSummary');

const HOUR = 3_600_000;
const NOW = new Date(2024, 4, 15, 9, 0).getTime();

const item = (todoId: string, at: number, sweepBatchId?: string): SecretaryRecentTriageItem => ({
  todoId,
  title: `todo ${todoId}`,
  entry: {
    at,
    by: 'secretary',
    outcome: 'obsolete',
    note: `note ${todoId}`,
    ...(sweepBatchId ? { sweepBatchId } : {}),
  },
  currentPhase: 'done',
});

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.toasts = [];
  h.mutate = [];
  h.result = { ok: true, todoId: 't' };
  h.otherRecent = [];
  (dom.window as unknown as Record<string, unknown>).electronAPI = {
    secretary: {
      mutateTodo: async (...args: unknown[]) => {
        h.mutate.push(args);
        return h.result;
      },
    },
  };
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function render(node: ReactElement) {
  await act(async () => {
    root.render(node);
  });
}

const rowIds = () =>
  [...container.querySelectorAll('[data-enso="secretary-triage-row"]')].map(
    (row) => row.textContent?.match(/todo ([a-z0-9]+?)note/u)?.[1]
  );

describe('SecretaryTodoTriageSummary 批次与时间窗', () => {
  beforeEach(() => {
    const yesterday = NOW - 24 * HOUR;
    h.recent = [
      item('today1', NOW + 5 * 60_000, 'sweep:2024-05-15:0900'),
      item('today2', NOW + 6 * 60_000, 'sweep:2024-05-15:0900'),
      item('old1', yesterday + 10 * 60_000),
      item('old2', yesterday - HOUR, 'sweep:2024-05-14:0800'),
      item('older', yesterday - 3 * HOUR),
    ];
  });

  it('有 batchId：只显示这一批', async () => {
    await render(<SecretaryTodoTriageSummary batchId="sweep:2024-05-15:0900" at={NOW} />);
    expect(rowIds()).toEqual(['today1', 'today2']);
  });

  it('昨天的日报没有 batchId：按卡片自己的时间 ±2 小时取，不串成今天的批次', async () => {
    await render(<SecretaryTodoTriageSummary at={NOW - 24 * HOUR} />);
    expect(rowIds()).toEqual(['old1', 'old2']);
  });

  it('没有 batchId 也没有卡片时间：什么都不显示', async () => {
    await render(<SecretaryTodoTriageSummary />);
    expect(container.querySelector('[data-enso="secretary-triage-summary"]')).toBeNull();
  });

  it('窗口里没有处置项：什么都不显示', async () => {
    await render(<SecretaryTodoTriageSummary at={NOW - 40 * HOUR} />);
    expect(container.querySelector('[data-enso="secretary-triage-summary"]')).toBeNull();
  });
});

describe('SecretaryTodoTriageSummary 撤销', () => {
  beforeEach(() => {
    h.recent = [item('t1', NOW, 'b1')];
    h.otherRecent = [item('t9', NOW, 'b1')];
  });

  it('撤销失败弹错误提示', async () => {
    h.result = { ok: false, error: 'todo-not-found' };
    await render(<SecretaryTodoTriageSummary batchId="b1" at={NOW} />);
    await act(async () => {
      (container.querySelector('[data-enso="secretary-triage-undo"]') as HTMLElement).click();
    });
    expect(h.toasts).toEqual([
      expect.objectContaining({ type: 'error', description: 'todo-not-found' }),
    ]);
  });

  it('撤销成功不弹提示；按传入秘书读取并撤销', async () => {
    await render(<SecretaryTodoTriageSummary batchId="b1" at={NOW} secretaryId="s-b" />);
    expect(rowIds()).toEqual(['t9']);
    await act(async () => {
      (container.querySelector('[data-enso="secretary-triage-undo"]') as HTMLElement).click();
    });
    expect(h.mutate).toEqual([[{ action: 'undoTriage', todoId: 't9' }, 's-b']]);
    expect(h.toasts).toEqual([]);
  });
});
