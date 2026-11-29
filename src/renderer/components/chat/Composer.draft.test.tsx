import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

const local = new Map<string, string>();
const storage = {
  get length() {
    return local.size;
  },
  key: (index: number) => [...local.keys()][index] ?? null,
  getItem: (key: string) => local.get(key) ?? null,
  setItem: (key: string, value: string) => void local.set(key, value),
  removeItem: (key: string) => void local.delete(key),
};

let root: Root;
let Composer: typeof import('./Composer').Composer;
let handleDraftRequest: typeof import('../../plugins/draftBridge').handleDraftRequest;
let prefillDraft: typeof import('../../plugins/draftBridge').prefillDraft;

const stored = (key: string) => JSON.parse(local.get(`enso-composer-draft:${key}`) ?? 'null');
const editorText = () => document.querySelector('[role="combobox"]')?.textContent ?? '';

async function render(
  focusKey: string,
  onSend = vi.fn(() => true),
  extra: Partial<Parameters<typeof Composer>[0]> = {}
) {
  await act(async () =>
    root.render(
      <Composer
        focusKey={focusKey}
        commands={[]}
        running={false}
        busy={false}
        autoFocus={false}
        onSend={onSend}
        onAbort={() => {}}
        {...extra}
      />
    )
  );
  return onSend;
}

const type = (sessionId: string, text: string) =>
  act(() => {
    const result = handleDraftRequest({ sessionId, op: 'replaceDraft', payload: { text } });
    expect(result.ok).toBe(true);
  });

beforeEach(async () => {
  local.clear();
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(dom.window, {
    electronAPI: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getSelection: () => null,
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetModules();
  ({ Composer } = await import('./Composer'));
  ({ handleDraftRequest, prefillDraft } = await import('../../plugins/draftBridge'));
  root = createRoot(document.getElementById('root') as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('Composer 草稿持久化', () => {
  it('输入即落盘，重载后挂载同一会话恢复，其它会话不串', async () => {
    await render('a');
    await type('a', '还没写完的话');
    expect(stored('a').segments).toEqual([{ type: 'text', text: '还没写完的话' }]);

    // 重载：丢掉内存，只剩 localStorage
    act(() => root.unmount());
    vi.resetModules();
    ({ Composer } = await import('./Composer'));
    root = createRoot(document.getElementById('root') as unknown as HTMLElement);
    await render('a');
    expect(editorText()).toBe('还没写完的话');

    await render('b');
    expect(editorText()).toBe('');
    await render('a');
    expect(editorText()).toBe('还没写完的话');
  });

  it('发送成功后清掉草稿；被拒绝时保留', async () => {
    const rejected = vi.fn(() => false);
    await render('a', rejected);
    await type('a', '第一条');
    await act(async () => {
      (document.querySelector('button[aria-label="Send"]') as unknown as HTMLElement).click();
    });
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(stored('a')).not.toBeNull();

    const accepted = await render('a');
    await act(async () => {
      (document.querySelector('button[aria-label="Send"]') as unknown as HTMLElement).click();
    });
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(stored('a')).toBeNull();
    expect(editorText()).toBe('');
  });

  it('另一个窗口发出同一会话的草稿后，本窗口切走不会把它写回磁盘', async () => {
    await render('a');
    await type('a', '两个窗口都看着的话');

    // 第二个 renderer：独立的模块实例，共享同一份 localStorage
    const other = document.createElement('div');
    document.body.appendChild(other);
    vi.resetModules();
    const { Composer: OtherComposer } = await import('./Composer');
    const otherRoot = createRoot(other as unknown as HTMLElement);
    const renderOther = (focusKey: string) =>
      act(async () =>
        otherRoot.render(
          <OtherComposer
            focusKey={focusKey}
            commands={[]}
            running={false}
            busy={false}
            autoFocus={false}
            onSend={() => true}
            onAbort={() => {}}
          />
        )
      );
    await renderOther('a');
    expect(other.textContent).toContain('两个窗口都看着的话');

    await act(async () => {
      (document.querySelector('button[aria-label="Send"]') as unknown as HTMLElement).click();
    });
    expect(stored('a')).toBeNull();

    await renderOther('b');
    await renderOther('a');
    expect(stored('a')).toBeNull();
    act(() => otherRoot.unmount());
  });

  it('切到带预填的新会话时，上一个会话的斜杠命令不会写进新会话', async () => {
    await render('a', undefined, { injectedDraft: '/plan 先想一想' });
    expect(stored('a').slashes).toEqual(['/plan']);

    const writes: string[] = [];
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === 'enso-composer-draft:b') writes.push(value);
      setItem(key, value);
    };
    try {
      prefillDraft('b', '秘书派来的任务');
      await render('b');
    } finally {
      storage.setItem = setItem;
    }
    expect(editorText()).toBe('秘书派来的任务');
    expect(writes.length).toBeGreaterThan(0);
    for (const value of writes) expect(JSON.parse(value).slashes).toEqual([]);
    expect(stored('a').slashes).toEqual(['/plan']);
  });
});
