// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_REDIRECT_GUARD_MS, Composer } from './Composer';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

const REDIRECT_COPY = 'Type to redirect this approval (denies pending action)…';

let container: HTMLDivElement;
let root: Root;
const local = new Map<string, string>();

beforeEach(() => {
  vi.useFakeTimers();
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
  vi.useRealTimers();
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
const redirectButton = () =>
  container.querySelector('button[data-approval-action="redirect"]') as HTMLButtonElement | null;
const queueButton = () =>
  container.querySelector('button[data-approval-action="queue"]') as HTMLButtonElement | null;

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
  it('defaults to redirect mode with a 1.5s accidental-submit guard right after approval appears', async () => {
    const onRedirectApproval = vi.fn(() => true);
    const onSend = vi.fn(() => true);
    await render({ awaitingApproval: true, locked: false, onSend, onRedirectApproval });

    expect(editor().getAttribute('contenteditable')).toBe('true');
    expect(editor().getAttribute('data-placeholder')).toBe(REDIRECT_COPY);

    await type('use git diff instead');
    expect(redirectButton()?.disabled).toBe(true);
    expect(redirectButton()?.getAttribute('data-approval-guard')).toBe('active');

    // 1.5s 保护窗口内按 Enter 不应误拒刚弹出的审批，也不清空草稿
    await pressEnter();
    expect(onRedirectApproval).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(editor().textContent).toBe('use git diff instead');

    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_REDIRECT_GUARD_MS - 100);
    });
    await pressEnter();
    expect(onRedirectApproval).not.toHaveBeenCalled();

    // 超过 1.5s 后按 Enter 触发重定向
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(redirectButton()?.disabled).toBe(false);
    expect(redirectButton()?.getAttribute('data-approval-guard')).toBe('ready');

    await pressEnter();
    expect(onRedirectApproval).toHaveBeenCalledTimes(1);
    expect(onRedirectApproval).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'use git diff instead' })
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it('falls back to onSend when onRedirectApproval is omitted', async () => {
    const { onSend } = await render({ awaitingApproval: true, locked: false });
    await type('do something safer');
    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_REDIRECT_GUARD_MS);
    });
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: 'do something safer' }));
  });

  it('offers an explicit "Queue after approval" secondary action that works immediately without rejecting', async () => {
    const onRedirectApproval = vi.fn(() => true);
    const onQueueAfterApproval = vi.fn(() => true);
    await render({
      awaitingApproval: true,
      locked: false,
      onRedirectApproval,
      onQueueAfterApproval,
    });

    await type('follow up after approval');
    expect(queueButton()).not.toBeNull();
    expect(queueButton()?.disabled).toBe(false);

    // 即使在 1.5s 防误拒窗口内，排队次操作依然立即可用
    await act(async () => {
      queueButton()?.click();
    });
    expect(onQueueAfterApproval).toHaveBeenCalledTimes(1);
    expect(onQueueAfterApproval).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'follow up after approval' })
    );
    expect(onRedirectApproval).not.toHaveBeenCalled();
  });

  it('re-arms the 1.5s guard when a new approval prompt replaces the previous one', async () => {
    const onRedirectApproval = vi.fn(() => true);
    const base = {
      focusKey: 'c1',
      commands: [],
      running: true,
      busy: false,
      autoFocus: false,
      awaitingApproval: true,
      onSend: vi.fn(() => true),
      onRedirectApproval,
      onAbort: () => {},
    };
    await act(async () => root.render(<Composer {...base} approvalPromptKey="apr-1" />));
    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_REDIRECT_GUARD_MS);
    });
    expect(redirectButton()?.getAttribute('data-approval-guard')).toBe('ready');

    // 新审批卡弹出后立即重新进入 1.5s 保护
    await act(async () => root.render(<Composer {...base} approvalPromptKey="apr-2" />));
    await type('still typing');
    expect(redirectButton()?.getAttribute('data-approval-guard')).toBe('active');
    await pressEnter();
    expect(onRedirectApproval).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_REDIRECT_GUARD_MS);
    });
    await pressEnter();
    expect(onRedirectApproval).toHaveBeenCalledTimes(1);
  });

  it('Enter on an empty input does not steer a queued message into the turn awaiting approval', async () => {
    const { onSteerQueued, onSend } = await render({
      awaitingApproval: true,
      queuedCount: 2,
      onSteerQueued: vi.fn(),
    });
    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_REDIRECT_GUARD_MS);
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
