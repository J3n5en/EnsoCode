// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from './Composer';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

const APPROVAL_COPY = 'Message will queue until the approval is resolved…';

let container: HTMLDivElement;
let root: Root;
const local = new Map<string, string>();

beforeEach(() => {
  Object.assign(window, {
    electronAPI: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  local.clear();
  vi.stubGlobal('localStorage', {
    get length() {
      return local.size;
    },
    key: (index: number) => [...local.keys()][index] ?? null,
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
    removeItem: (key: string) => void local.delete(key),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(extra: Partial<Parameters<typeof Composer>[0]>) {
  const props = {
    focusKey: 'c1',
    commands: [],
    running: true,
    busy: false,
    autoFocus: false,
    onSend: vi.fn(() => true),
    onAbort: () => {},
    ...extra,
  };
  await act(async () => root.render(<Composer {...props} />));
  return props;
}

const editor = () => container.querySelector('[data-placeholder]') as HTMLElement;

async function type(text: string) {
  await act(async () => {
    editor().textContent = text;
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const pressEnter = () =>
  act(async () => {
    editor().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    );
  });

describe('Composer while an approval is pending', () => {
  it('stays editable, shows the queue copy, and Enter sends the typed text', async () => {
    const { onSend } = await render({ awaitingApproval: true, locked: false });

    expect(editor().getAttribute('contenteditable')).toBe('true');
    expect(editor().getAttribute('data-placeholder')).toBe(APPROVAL_COPY);
    expect(editor().getAttribute('data-placeholder')).not.toBe(
      'Resolve the pending approval to continue'
    );

    await type('ship it after review');
    expect(editor().textContent).toBe('ship it after review');
    await pressEnter();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: 'ship it after review' }));
  });

  it('Enter on an empty input does not steer a queued message into the turn awaiting approval', async () => {
    const { onSteerQueued, onSend } = await render({
      awaitingApproval: true,
      queuedCount: 2,
      onSteerQueued: vi.fn(),
    });
    await pressEnter();
    expect(onSteerQueued).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('Enter on an empty input still steers once no approval is pending', async () => {
    const { onSteerQueued } = await render({
      awaitingApproval: false,
      queuedCount: 2,
      onSteerQueued: vi.fn(),
    });
    await pressEnter();
    expect(onSteerQueued).toHaveBeenCalledTimes(1);
  });

  it('rewind / file-restore lock keeps the editor read-only', async () => {
    await render({ locked: true });
    expect(editor().getAttribute('contenteditable')).toBe('false');
  });
});
