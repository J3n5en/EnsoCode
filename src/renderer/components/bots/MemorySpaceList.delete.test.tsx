import type { MemoryDeletionImpact, MemoryListItem } from '@shared/memory/dto';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

// base-ui 弹层依赖真实布局与 portal；这里换成打开即渲染的薄壳，取消按钮照样回调 onOpenChange
vi.mock('@/components/ui/dialog', async () => {
  const React = await import('react');
  const CloseContext = React.createContext<((open: boolean) => void) | null>(null);
  const pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children?: ReactNode;
    }) =>
      open ? (
        <CloseContext.Provider value={onOpenChange}>
          <div data-testid="dialog">{children}</div>
        </CloseContext.Provider>
      ) : null,
    DialogClose: ({ children }: { children?: ReactNode }) => {
      const close = React.useContext(CloseContext);
      return (
        <button type="button" data-testid="dialog-cancel" onClick={() => close?.(false)}>
          {children}
        </button>
      );
    },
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

const { MemorySpaceList } = await import('./MemorySpaceList');

const noImpact: MemoryDeletionImpact = {
  deleted: [],
  bridges: [],
  relations: [],
  crystalsUpdated: [],
  crystalsDemoted: [],
  releasedSources: 0,
};

function makeItem(id: string, title: string): MemoryListItem {
  return {
    id,
    title,
    contentSummary: `${title} summary`,
    unitType: 'fact',
    spaceId: 'bot:b1',
    spaceLabel: 'Bot',
    importance: 0.5,
    isCrystal: false,
    isLatest: true,
    lifecycleState: 'active',
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    appearances: 0,
    lastHitAt: null,
    hitCount: 0,
    archiveCandidateAt: null,
  };
}

let root: Root;
let container: HTMLElement;
let memory: Record<string, ReturnType<typeof vi.fn>>;

const rows = () => [...container.querySelectorAll('[data-slot="bot-card"]')];
const trashButtons = () => [
  ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Delete"]'),
];
const dialog = () => container.querySelector('[data-testid="dialog"]');
const confirmButton = () =>
  container.querySelector<HTMLButtonElement>('[data-memory-action="confirm-delete"]');

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  memory = {
    list: vi.fn(async () => ({ items: [makeItem('m1', 'Alpha'), makeItem('m2', 'Beta')] })),
    detail: vi.fn(async () => null),
    update: vi.fn(async () => ({ ok: true })),
    deletePreview: vi.fn(async () => noImpact),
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

async function mount() {
  await act(async () => {
    root.render(<MemorySpaceList spaceId="bot:b1" emptyText="empty" />);
  });
}

describe('记忆条目删除的二次确认', () => {
  it('点垃圾桶只弹确认框，不删除', async () => {
    await mount();
    expect(rows()).toHaveLength(2);

    await act(async () => trashButtons()[1].click());

    expect(memory.delete).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain('Delete this memory permanently?');
  });

  it('取消后不删除，条目仍在列表里', async () => {
    await mount();
    await act(async () => trashButtons()[1].click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="dialog-cancel"]')!.click()
    );

    expect(memory.delete).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('确认后只删被点中的那条，删完从列表里消失', async () => {
    await mount();
    await act(async () => trashButtons()[1].click());
    expect(memory.deletePreview).toHaveBeenCalledWith(['m2']);

    await act(async () => confirmButton()!.click());

    expect(memory.delete.mock.calls).toEqual([['m2']]);
    expect(dialog()).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('Alpha');
  });

  it('deletePreview 只返回缺字段的旧占位对象时不崩溃，仍可确认删除', async () => {
    memory.deletePreview.mockResolvedValueOnce({
      memories: 1,
      entitiesRemoved: 0,
      crystalsAffected: 0,
      evolvesRemoved: 0,
    } as unknown as MemoryDeletionImpact);
    await mount();
    await act(async () => trashButtons()[1].click());

    expect(dialog()?.textContent).toContain('No other memories are affected.');
    expect(confirmButton()?.disabled).toBe(false);

    await act(async () => confirmButton()!.click());
    expect(memory.delete.mock.calls).toEqual([['m2']]);
    expect(dialog()).toBeNull();
  });
});
