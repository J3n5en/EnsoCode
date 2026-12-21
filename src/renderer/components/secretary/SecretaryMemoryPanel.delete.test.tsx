import type { MemoryDeletionImpact, MemoryListItem } from '@shared/memory/dto';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => params[k] ?? '') : key,
    locale: 'zh',
  }),
}));
vi.mock('@/components/chat/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => <div data-enso="markdown">{text}</div>,
}));
vi.mock('@/stores/secretary', () => ({
  focusedSecretaryId: () => undefined,
  secretaryIdOfProject: () => null,
  useSecretaryStore: (selector: (state: unknown) => unknown) =>
    selector({ secretary: { projectId: 'sec', profile: { name: '小安' } } }),
}));
vi.mock('@/components/ui/dialog', async () => {
  const pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div data-testid="dialog">{children}</div> : null,
    DialogClose: ({ children }: { children?: ReactNode }) => (
      <button type="button">{children}</button>
    ),
    DialogContent: pass,
    DialogDescription: pass,
    DialogFooter: pass,
    DialogHeader: pass,
    DialogPanel: ({ children, ...rest }: { children?: ReactNode }) => (
      <div {...rest}>{children}</div>
    ),
    DialogTitle: pass,
  };
});

const { SecretaryMemoryPanel } = await import('./SecretaryMemoryPanel');

const item = (id: string): MemoryListItem => ({
  id,
  title: `title ${id}`,
  contentSummary: `summary ${id}`,
  unitType: 'fact',
  spaceId: 'proj:sec',
  spaceLabel: '秘书',
  importance: 0.5,
  isCrystal: false,
  isLatest: true,
  lifecycleState: 'active',
  createdAt: '2025-01-01T00:00:00.000Z',
  hitCount: 0,
  lastHitAt: null,
  archiveCandidateAt: null,
  updatedAt: '2025-01-01T00:00:00.000Z',
  appearances: 0,
});

let root: Root;
let container: HTMLElement;
let memory: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  memory = {
    list: vi.fn(async () => ({ items: [item('own1')], total: 1 })),
    detail: vi.fn(async () => null),
    update: vi.fn(async () => ({ ok: true })),
    deletePreview: vi.fn(
      async () =>
        ({
          memories: 1,
          entitiesRemoved: 0,
          crystalsAffected: 0,
          evolvesRemoved: 0,
        }) as unknown as MemoryDeletionImpact
    ),
    delete: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
  };
  (dom.window as unknown as Record<string, unknown>).electronAPI = { memory };
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('SecretaryMemoryPanel 删除确认', () => {
  it('deletePreview 返回缺字段的旧占位对象时不崩溃，确认框照常渲染并可确认删除', async () => {
    await act(async () => {
      root.render(<SecretaryMemoryPanel />);
    });
    const row = container.querySelector('[data-memory-id="own1"]');
    expect(row).not.toBeNull();

    await act(async () => {
      (row?.querySelector('[data-memory-action="row-delete"]') as HTMLElement | null)?.click();
    });

    expect(memory.deletePreview).toHaveBeenCalledWith(['own1']);
    const panel = container.querySelector('[data-memory-delete-impact]');
    expect(panel?.textContent).toContain('No other memories are affected.');
    const confirm = container.querySelector<HTMLButtonElement>(
      '[data-memory-action="confirm-delete"]'
    );
    expect(confirm?.disabled).toBe(false);

    await act(async () => {
      confirm?.click();
    });
    expect(memory.delete.mock.calls).toEqual([['own1']]);
    expect(container.querySelector('[data-testid="dialog"]')).toBeNull();
  });
});
