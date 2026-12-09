import type { MemoryV2Doc, MemoryV2SpaceSummary, MemoryV2Stats } from '@shared/memory/v2';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ui/toast', () => ({ addToast: () => {} }));
// settings/kit 在模块顶层读设置 store（要 window.electronAPI），这里只验证删除确认
vi.mock('@/components/settings/kit', () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
// 血缘标签要读会话 store（模块顶层绑 IPC），与删除确认无关
vi.mock('./MemoryLineageChips', () => ({ MemoryLineageChips: () => null }));
// base-ui 弹窗在 linkedom 里打不开；换成只保留确认/取消两个出口的薄壳
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          {cancelLabel ?? 'Cancel'}
        </button>
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => params[k] ?? '') : key,
    locale: 'en',
  }),
}));

const { MemoryNotebook } = await import('./MemoryNotebook');

const doc: MemoryV2Doc = {
  id: 'global/profile.md',
  spaceId: 'global',
  relPath: 'profile.md',
  category: 'profile',
  title: 'Profile',
  abstract: 'who the user is',
  keywords: [],
  body: 'Jason',
  source: 'user_stated',
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
  usageCount: 0,
  lastUsedAt: null,
};

function makeSpaces(): MemoryV2SpaceSummary[] {
  return [
    {
      spaceId: 'global',
      label: 'Global',
      kind: 'global',
      docCount: 1,
      docs: [
        {
          id: doc.id,
          relPath: doc.relPath,
          category: doc.category,
          title: doc.title,
          abstract: doc.abstract,
          source: doc.source,
          updatedAt: doc.updatedAt,
          usageCount: 0,
        },
      ],
    },
  ];
}

const stats: MemoryV2Stats = {
  totalDocs: 1,
  totalSpaces: 1,
  diskBytes: 0,
  tombstoneCount: 0,
  diffCount: 0,
  lastDreamAt: null,
  pendingSessions: 0,
  hasV1Db: false,
  v1Migrated: false,
};

let root: Root;
let container: HTMLElement;
let v2: Record<string, ReturnType<typeof vi.fn>>;

const deleteButton = () =>
  container.querySelector<HTMLButtonElement>(
    'button[title="删除并写入 Tombstone（防止自动复活）"]'
  );
const confirmDialog = () => container.querySelector('[data-confirm-dialog]');

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  v2 = {
    spaces: vi.fn(async () => makeSpaces()),
    stats: vi.fn(async () => stats),
    diffs: vi.fn(async () => []),
    read: vi.fn(async () => doc),
    search: vi.fn(async () => []),
    delete: vi.fn(async () => ({ ok: true })),
  };
  (dom.window as unknown as Record<string, unknown>).electronAPI = {
    memory: { v2, onChanged: vi.fn(() => () => {}) },
  };
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => {
    root.render(<MemoryNotebook />);
  });
  expect(deleteButton()).not.toBeNull();
}

describe('单篇记忆删除的二次确认', () => {
  it('点删除按钮只弹确认框，不删文件', async () => {
    await mount();

    await act(async () => deleteButton()?.click());

    expect(v2.delete).not.toHaveBeenCalled();
    expect(confirmDialog()?.querySelector('h2')?.textContent).toBe('Delete this memory?');
  });

  it('取消后不删文件，确认框关闭', async () => {
    await mount();
    await act(async () => deleteButton()?.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.click()
    );

    expect(v2.delete).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
  });

  it('确认后按当前文档的空间与相对路径删一次', async () => {
    await mount();
    await act(async () => deleteButton()?.click());

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-confirm-accept]')?.click()
    );

    expect(v2.delete.mock.calls).toEqual([['global', 'profile.md']]);
    expect(confirmDialog()).toBeNull();
  });
});
