// @vitest-environment jsdom

import type { IntentPredictRequest, IntentPredictResult } from '@shared/intentPrediction';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composerDrafts } from '@/lib/composerDrafts';
import { Composer } from './Composer';
import { extractRecentIntentTurns } from './intentPredictionState';
import { LOADING_GRACE_MS } from './useIntentPrediction';

const mobileState = vi.hoisted(() => ({ isMobile: false }));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => mobileState.isMobile }));
vi.mock('@/stores/settings', () => {
  const state = {
    keybindings: {},
    privacyMasking: { enabled: false },
    intentPredictionEnabled: true,
    language: 'en',
  };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

let container: HTMLDivElement;
let root: Root;
let predictMock: ReturnType<
  typeof vi.fn<(req: IntentPredictRequest) => Promise<IntentPredictResult>>
>;
let abortMock: ReturnType<typeof vi.fn<(req: { requestId: string }) => Promise<{ ok: boolean }>>>;

const sampleConversation = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Update the parser' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done. Want me to run the test suite?' }],
    },
  ],
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  mobileState.isMobile = false;
  predictMock = vi.fn(async () => ({
    ok: true,
    suggestion: 'Run the test suite',
    cached: false,
  }));
  abortMock = vi.fn(async () => ({ ok: true }));
  Object.assign(window, {
    electronAPI: {
      intentPrediction: {
        predict: predictMock,
        abort: abortMock,
      },
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const local = new Map<string, string>();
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
  composerDrafts.delete('c1');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderComposer(extra: Partial<Parameters<typeof Composer>[0]> = {}) {
  const props: Parameters<typeof Composer>[0] = {
    focusKey: 'c1',
    intentConversationId: 'c1',
    commands: [{ name: '/help', description: 'Show help' }],
    running: false,
    busy: false,
    autoFocus: false,
    onSend: vi.fn(() => true),
    onAbort: () => {},
    getRecentTurns: () => extractRecentIntentTurns(sampleConversation),
    hasConversationTurns: true,
    ...extra,
  };
  await act(async () => root.render(<Composer {...props} />));
  return props;
}

const editor = () => container.querySelector('[role="combobox"]') as HTMLElement;

async function press(key: string, init: KeyboardEventInit = {}) {
  let prevented = false;
  await act(async () => {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    editor().dispatchEvent(event);
    prevented = event.defaultPrevented;
  });
  return prevented;
}

describe('Composer intent prediction integration', () => {
  it('suppresses native placeholder while ghost is active, accepts on Tab, and leaves Tab untouched when idle', async () => {
    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });

    const ghost = container.querySelector('[data-slot="composer-ghost-ready"]');
    expect(ghost?.textContent).toContain('Run the test suite');
    expect(ghost?.querySelector('kbd')?.textContent).toBe('Tab');
    expect(editor().dataset.placeholder).toBe('');

    expect(await press('Tab')).toBe(true);
    expect(editor().textContent?.trim()).toBe('Run the test suite');
    expect(container.querySelector('[data-slot="composer-ghost-ready"]')).toBeNull();

    expect(await press('Tab')).toBe(false);
  });

  it('dismisses loading or ready ghost with Escape and aborts in-flight request', async () => {
    let resolvePredict!: (value: IntentPredictResult) => void;
    predictMock.mockImplementation(
      () =>
        new Promise<IntentPredictResult>((resolve) => {
          resolvePredict = resolve;
        })
    );

    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      vi.advanceTimersByTime(LOADING_GRACE_MS);
    });

    expect(container.querySelector('[data-slot="composer-ghost-loading"]')).not.toBeNull();
    expect(editor().dataset.placeholder).toBe('');

    expect(await press('Escape')).toBe(true);
    expect(abortMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="composer-ghost-loading"]')).toBeNull();
    expect(container.querySelector('[data-slot="composer-ghost-idle-refresh"]')).not.toBeNull();

    await act(async () => {
      resolvePredict({ ok: true, suggestion: 'Late reply', cached: false });
    });
    expect(container.querySelector('[data-slot="composer-ghost-ready"]')).toBeNull();
  });

  it('triggers manual refresh from idle corner button and inline ready refresh button', async () => {
    await renderComposer();
    const idleRefresh = container.querySelector(
      '[data-slot="composer-ghost-idle-refresh"]'
    ) as HTMLButtonElement | null;
    expect(idleRefresh).not.toBeNull();

    await act(async () => {
      idleRefresh?.click();
      await Promise.resolve();
    });
    expect(predictMock).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    expect(container.querySelector('[data-slot="composer-ghost-ready"]')?.textContent).toContain(
      'Run the test suite'
    );

    predictMock.mockResolvedValueOnce({
      ok: true,
      suggestion: 'Commit the changes',
      cached: false,
    });
    const inlineRefresh = container.querySelector(
      '[data-slot="composer-ghost-refresh"]'
    ) as HTMLButtonElement | null;
    expect(inlineRefresh).not.toBeNull();
    await act(async () => {
      inlineRefresh?.click();
      await Promise.resolve();
    });
    expect(predictMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        forceRefresh: true,
        previousSuggestion: 'Run the test suite',
      })
    );
    expect(container.querySelector('[data-slot="composer-ghost-ready"]')?.textContent).toContain(
      'Commit the changes'
    );
  });

  it('still predicts when the desktop editor receives focus', async () => {
    await renderComposer();
    await act(async () => {
      vi.advanceTimersByTime(500);
      editor().dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await Promise.resolve();
    });

    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="composer-ghost-ready"]')?.textContent).toContain(
      'Run the test suite'
    );
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();
  });

  it('keeps the desktop ghost in the flow so a wrapped suggestion grows the composer instead of covering the toolbar', async () => {
    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });

    const ghost = container.querySelector('[data-slot="composer-ghost-ready"]') as HTMLElement;
    expect(ghost).not.toBeNull();
    const editorEl = editor();
    const stack = ghost.parentElement as HTMLElement;
    // 预测条与输入框叠在同一个 grid 单元格里：两者都参与布局，换行后的预测文字把输入框撑高、
    // 工具条被推到下面，而不是被绝对定位的预测文字盖住。
    expect(stack).toBe(editorEl.parentElement);
    expect(stack.className).toContain('grid');
    for (const el of [ghost, editorEl]) {
      expect(el.className).not.toMatch(/(^|\s)absolute(\s|$)/);
      expect(el.className).toContain('col-start-1');
      expect(el.className).toContain('row-start-1');
    }
    // 高度上限与输入框一致，超长建议不会无限撑高输入框
    expect(ghost.className).toContain('max-h-40');

    predictMock.mockImplementationOnce(() => new Promise<IntentPredictResult>(() => {}));
    await act(async () => {
      (
        container.querySelector('[data-slot="composer-ghost-refresh"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      vi.advanceTimersByTime(LOADING_GRACE_MS);
    });
    const loading = container.querySelector('[data-slot="composer-ghost-loading"]') as HTMLElement;
    expect(loading).not.toBeNull();
    expect(loading.className).not.toMatch(/(^|\s)absolute(\s|$)/);
    expect(loading.className).toContain('col-start-1');
  });

  it('does not trigger on mobile focus or pointerdown and mounts no overlay inside the composer card', async () => {
    mobileState.isMobile = true;
    await renderComposer();

    const composerCard = container.querySelector('[data-slot="composer"]') as HTMLElement;
    expect(composerCard.querySelector('[data-slot="composer-ghost-idle-refresh"]')).toBeNull();
    expect(composerCard.querySelector('[data-slot="composer-ghost-ready"]')).toBeNull();
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(500);
      editor().dispatchEvent(new Event('pointerdown', { bubbles: true }));
      editor().dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await Promise.resolve();
    });

    expect(predictMock).not.toHaveBeenCalled();
    expect(composerCard.querySelector('[data-slot="composer-ghost-ready"]')).toBeNull();
  });

  it('renders mobile suggestions in a separate bar above the composer with accept, refresh, and dismiss while keeping native placeholder', async () => {
    mobileState.isMobile = true;
    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });

    const composerCard = container.querySelector('[data-slot="composer"]') as HTMLElement;
    const bar = container.querySelector('[data-slot="composer-intent-bar"]') as HTMLElement | null;
    expect(bar).not.toBeNull();
    expect(composerCard.contains(bar)).toBe(false);
    expect(
      Boolean(bar && bar.compareDocumentPosition(composerCard) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(composerCard.querySelector('[data-slot="composer-ghost-ready"]')).toBeNull();
    expect(composerCard.querySelector('[data-slot="composer-ghost-idle-refresh"]')).toBeNull();
    expect(editor().dataset.placeholder).toBe('Type @ to choose a file or Agent');
    expect(bar?.querySelector('kbd')).toBeNull();

    predictMock.mockResolvedValueOnce({
      ok: true,
      suggestion: 'Commit the changes',
      cached: false,
    });
    const refreshBtn = bar?.querySelector(
      '[data-slot="composer-ghost-refresh"]'
    ) as HTMLButtonElement | null;
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn?.click();
      await Promise.resolve();
    });
    expect(predictMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        forceRefresh: true,
        previousSuggestion: 'Run the test suite',
      })
    );
    const refreshedBar = container.querySelector(
      '[data-slot="composer-intent-bar"]'
    ) as HTMLElement | null;
    expect(refreshedBar?.querySelector('[data-slot="composer-ghost-accept"]')?.textContent).toBe(
      'Commit the changes'
    );

    const dismissBtn = refreshedBar?.querySelector(
      '[data-slot="composer-ghost-dismiss"]'
    ) as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn?.click();
    });
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();
    expect(composerCard.querySelector('[data-slot="composer-ghost-idle-refresh"]')).toBeNull();

    predictMock.mockResolvedValueOnce({
      ok: true,
      suggestion: 'Ship the fix',
      cached: false,
    });
    const nextTurn = () => ({
      turns: [{ user: 'Commit the changes', assistant: 'Committed. Ready to ship?' }],
      turnId: 't2-ship',
    });
    await renderComposer({ running: true, busy: true, getRecentTurns: nextTurn });
    await renderComposer({ running: false, busy: false, getRecentTurns: nextTurn });
    await act(async () => {
      await Promise.resolve();
    });
    const tapAccept = container.querySelector(
      '[data-slot="composer-ghost-accept"]'
    ) as HTMLButtonElement | null;
    expect(tapAccept?.textContent).toBe('Ship the fix');
    await act(async () => {
      tapAccept?.click();
    });
    expect(editor().textContent?.trim()).toBe('Ship the fix');
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();
  });

  it('shows mobile loading bar outside composer and aborts when dismissed', async () => {
    mobileState.isMobile = true;
    let resolvePredict!: (value: IntentPredictResult) => void;
    predictMock.mockImplementation(
      () =>
        new Promise<IntentPredictResult>((resolve) => {
          resolvePredict = resolve;
        })
    );

    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      vi.advanceTimersByTime(LOADING_GRACE_MS);
    });

    const composerCard = container.querySelector('[data-slot="composer"]') as HTMLElement;
    const bar = container.querySelector('[data-slot="composer-intent-bar"]') as HTMLElement | null;
    expect(bar).not.toBeNull();
    expect(composerCard.contains(bar)).toBe(false);
    expect(bar?.querySelector('[data-slot="composer-ghost-loading"]')).not.toBeNull();
    expect(editor().dataset.placeholder).toBe('Type @ to choose a file or Agent');

    const dismissBtn = bar?.querySelector(
      '[data-slot="composer-ghost-dismiss"]'
    ) as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn?.click();
    });
    expect(abortMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();

    await act(async () => {
      resolvePredict({ ok: true, suggestion: 'Late mobile reply', cached: false });
    });
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();
  });

  it('keeps the mobile bar in place and dismissible as soon as refresh is tapped', async () => {
    mobileState.isMobile = true;
    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });
    const slot = (name: string) =>
      container.querySelector(`[data-slot="${name}"]`) as HTMLButtonElement | null;

    predictMock.mockImplementationOnce(() => new Promise<IntentPredictResult>(() => {}));
    await act(async () => slot('composer-ghost-refresh')?.click());

    expect(slot('composer-intent-bar')).not.toBeNull();
    expect(slot('composer-ghost-loading')?.textContent).toBe('Predicting next prompt…');
    expect(slot('composer-ghost-accept')).toBeNull();

    await act(async () => slot('composer-ghost-dismiss')?.click());
    expect(abortMock).toHaveBeenCalledTimes(1);
    expect(slot('composer-intent-bar')).toBeNull();
  });

  it('hides the mobile bar during the turn-end grace period', async () => {
    mobileState.isMobile = true;
    predictMock.mockImplementation(() => new Promise<IntentPredictResult>(() => {}));
    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });

    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="composer-intent-bar"]')).toBeNull();
  });

  it('names the mobile accept button with the suggestion it will insert', async () => {
    mobileState.isMobile = true;
    await renderComposer({ running: true, busy: true });
    await renderComposer({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });

    const accept = container.querySelector('[data-slot="composer-ghost-accept"]');
    expect(accept?.getAttribute('aria-label')).toBe('Accept suggested prompt: Run the test suite');
  });
});
