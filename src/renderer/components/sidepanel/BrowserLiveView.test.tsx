// @vitest-environment jsdom
import type {
  BrowserLiveFrame,
  BrowserLiveStatusEvent,
  BrowserLiveTabSummary,
} from '@shared/browser/liveStream';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      key.replace(/\{\{(\w+)\}\}/g, (token, name: string) => String(params?.[name] ?? token)),
  }),
}));

vi.mock('@/stores/appView', () => ({
  useWorkbenchCovered: () => false,
}));

vi.mock('@/stores/sidePanel', () => ({
  useSidePanelShown: () => true,
  useSidePanelStore: { getState: () => ({ setBrowserHole: vi.fn() }) },
}));

vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (
    selector: (s: { conversations: Record<string, never>; activeId: string }) => unknown
  ) => selector({ conversations: {}, activeId: 'conv-1' }),
}));

import { BrowserLiveView, type DecodedFrameImage, LatestFrameDecoder } from './BrowserLiveView';
import { type BrowserSurface, BrowserView } from './BrowserView';
import { type PanelActivitySource, PanelVisibilityProvider } from './panelVisibility';

function makeFrame(seq: number, overrides: Partial<BrowserLiveFrame> = {}): BrowserLiveFrame {
  return {
    tabId: 'tab-1',
    seq,
    sessionId: seq * 10,
    width: 1600,
    height: 900,
    mime: 'image/jpeg',
    dataBase64: 'AAAA',
    url: 'https://example.com',
    title: 'Example Page',
    loading: false,
    canGoBack: true,
    canGoForward: false,
    locked: false,
    claimedBy: null,
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeSummary(overrides: Partial<BrowserLiveTabSummary> = {}): BrowserLiveTabSummary {
  return {
    tabId: 'tab-1',
    conversationId: 'conv-1',
    url: 'https://example.com',
    title: 'Example Page',
    loading: false,
    canGoBack: true,
    canGoForward: false,
    locked: false,
    devtoolsOpen: false,
    claimedBy: null,
    active: true,
    ...overrides,
  };
}

describe('LatestFrameDecoder', () => {
  it('drops superseded queued frames while decoding and keeps only the latest', async () => {
    const resolvers: Array<() => void> = [];
    const decodedSeqs: number[] = [];
    const paintedSeqs: number[] = [];
    const ackedSeqs: number[] = [];
    const closedCount = vi.fn();

    const decoder = new LatestFrameDecoder(
      (frame) => {
        decodedSeqs.push(frame.seq);
        return new Promise<DecodedFrameImage>((resolve) => {
          resolvers.push(() =>
            resolve({
              width: frame.width,
              height: frame.height,
              draw: vi.fn(),
              close: closedCount,
            })
          );
        });
      },
      (frame) => paintedSeqs.push(frame.seq),
      (frame) => ackedSeqs.push(frame.seq)
    );

    decoder.push(makeFrame(1));
    decoder.push(makeFrame(2));
    decoder.push(makeFrame(3));

    // Only frame 1 starts decoding immediately
    expect(decodedSeqs).toEqual([1]);

    // Finish frame 1 -> frame 2 was dropped, frame 3 decodes next
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(decodedSeqs).toEqual([1, 3]);

    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(paintedSeqs).toEqual([1, 3]);
    expect(ackedSeqs).toEqual([1, 3]);
    expect(closedCount).toHaveBeenCalledTimes(2);
    decoder.dispose();
  });
});

describe('BrowserLiveView component', () => {
  let container: HTMLDivElement;
  let root: Root;
  let frameListener: ((frame: BrowserLiveFrame) => void) | null = null;
  let statusListener: ((event: BrowserLiveStatusEvent) => void) | null = null;
  let subscribeMock: ReturnType<typeof vi.fn>;
  let unsubscribeMock: ReturnType<typeof vi.fn>;
  let ackMock: ReturnType<typeof vi.fn>;
  let inputMock: ReturnType<typeof vi.fn>;
  let listTabsMock: ReturnType<typeof vi.fn>;
  let panelApi: BrowserSurface;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    frameListener = null;
    statusListener = null;

    subscribeMock = vi.fn(async (req: { tabId: string }) => ({
      ok: true as const,
      tabId: req.tabId,
      state: makeSummary({ tabId: req.tabId }),
    }));
    unsubscribeMock = vi.fn(async () => {});
    ackMock = vi.fn();
    inputMock = vi.fn(async () => ({ ok: true as const, state: makeSummary() }));
    listTabsMock = vi.fn(async () => [
      makeSummary({ tabId: 'tab-1', title: 'Tab One', url: 'https://one.test' }),
      makeSummary({ tabId: 'tab-2', title: 'Tab Two', url: 'https://two.test' }),
    ]);

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        remote: { upload: vi.fn() },
        browser: {
          live: {
            subscribe: subscribeMock,
            unsubscribe: unsubscribeMock,
            ack: ackMock,
            input: inputMock,
            listTabs: listTabsMock,
            onFrame: (cb: (frame: BrowserLiveFrame) => void) => {
              frameListener = cb;
              return () => {
                frameListener = null;
              };
            },
            onStatus: (cb: (event: BrowserLiveStatusEvent) => void) => {
              statusListener = cb;
              return () => {
                statusListener = null;
              };
            },
          },
        },
      },
    });

    panelApi = {
      id: 'tab-1',
      isActive: true,
      isVisible: true,
      setTitle: vi.fn(),
      getParameters: () => undefined,
      updateParameters: vi.fn(),
    };
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('subscribes on mount, navigates via address bar, handles takeover, and unsubscribes on unmount', async () => {
    subscribeMock.mockResolvedValueOnce({
      ok: true,
      tabId: 'tab-1',
      state: makeSummary({
        locked: true,
        claimedBy: { conversationId: 'agent-1', name: 'Enso' },
      }),
    });

    await act(async () => {
      root.render(<BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });

    expect(subscribeMock).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-1', conversationId: 'conv-1' })
    );
    expect(container.querySelector('[data-slot="browser-live-takeover-banner"]')).not.toBeNull();
    expect(panelApi.setTitle).toHaveBeenCalledWith('Example Page');

    // Click Take control in banner
    const takeoverBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="browser-live-takeover-banner"] button'
    );
    expect(takeoverBtn).not.toBeNull();
    await act(async () => {
      takeoverBtn?.click();
    });
    expect(inputMock).toHaveBeenCalledWith({
      tabId: 'tab-1',
      conversationId: 'conv-1',
      action: { kind: 'takeover' },
    });

    // Submit a new URL in address bar
    const input = container.querySelector<HTMLInputElement>('form input');
    expect(input).not.toBeNull();
    await act(async () => {
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'https://enso.dev');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await act(async () => {
      input?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(inputMock).toHaveBeenCalledWith({
      tabId: 'tab-1',
      conversationId: 'conv-1',
      action: { kind: 'navigate', url: 'https://enso.dev' },
    });

    // Unmount cleans up subscription
    await act(async () => {
      root.unmount();
    });
    expect(unsubscribeMock).toHaveBeenCalledWith('tab-1');
  });

  it('maps taps accounting for object-fit contain letterboxing and ignores letterbox area', async () => {
    await act(async () => {
      root.render(<BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });

    const stage = container.querySelector<HTMLDivElement>('[role="application"]');
    const canvas = container.querySelector<HTMLCanvasElement>('canvas');
    expect(stage).not.toBeNull();
    expect(canvas).not.toBeNull();

    // Mock 400x600 portrait canvas displaying default 1280x800 frame:
    // scale = 400/1280 = 0.3125 -> rendered 400x250 centered at offsetY = 175
    if (canvas) {
      canvas.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          width: 400,
          height: 600,
          right: 400,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    // Tap inside top letterbox bar (y = 50) -> ignored
    await act(async () => {
      stage?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, clientY: 50 })
      );
      stage?.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 200, clientY: 50 })
      );
    });
    expect(inputMock).not.toHaveBeenCalled();

    // Tap exact center of rendered content (x = 200, y = 300) -> fx=0.5, fy=0.5
    await act(async () => {
      stage?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, clientY: 300 })
      );
      stage?.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 200, clientY: 300 })
      );
    });
    expect(inputMock).toHaveBeenCalledWith({
      tabId: 'tab-1',
      conversationId: 'conv-1',
      action: { kind: 'tap', fx: 0.5, fy: 0.5 },
    });
  });

  it('switches tabs via the tab switcher and sends quick keyboard input', async () => {
    await act(async () => {
      root.render(<BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });

    // Open tab switcher and select Tab Two
    const tabBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Switch tab"]');
    await act(async () => {
      tabBtn?.click();
    });
    const items = container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(items.length).toBe(2);
    await act(async () => {
      items[1]?.click();
    });
    expect(unsubscribeMock).toHaveBeenCalledWith('tab-1');
    expect(subscribeMock).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'tab-2' }));

    // Open keyboard input drawer and press Enter quick key
    const kbBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard input"]');
    await act(async () => {
      kbBtn?.click();
    });
    const enterBtn = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-slot="browser-live-keyboard"] button'
      ),
    ].find((btn) => btn.textContent === 'Enter');
    expect(enterBtn).not.toBeNull();
    await act(async () => {
      enterBtn?.click();
    });
    expect(inputMock).toHaveBeenCalledWith({
      tabId: 'tab-2',
      conversationId: 'conv-1',
      action: { kind: 'key', key: 'Enter' },
    });
  });

  it('shows DevTools conflict message when stream stops with devtools-open', async () => {
    await act(async () => {
      root.render(<BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });

    await act(async () => {
      statusListener?.({ tabId: 'tab-1', kind: 'stopped', reason: 'devtools-open' });
    });

    expect(container.textContent).toContain(
      'DevTools is open on host. Close DevTools to resume live view.'
    );
    expect(frameListener).not.toBeNull();
  });

  it('renders BrowserLiveView seamlessly via BrowserView when running on a remote client', async () => {
    await act(async () => {
      root.render(<BrowserView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });

    expect(container.querySelector('[data-component="browser-live-view"]')).not.toBeNull();
    expect(subscribeMock).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'tab-1' }));
  });

  it('does not stream a dock panel that is mounted but not visible', async () => {
    const api: PanelActivitySource = {
      isActive: false,
      isVisible: false,
      onDidActiveChange: () => ({ dispose() {} }),
      onDidVisibilityChange: () => ({ dispose() {} }),
    };
    await act(async () => {
      root.render(
        <PanelVisibilityProvider dockConversationId="conv-1" api={api}>
          <BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />
        </PanelVisibilityProvider>
      );
    });
    expect(subscribeMock).not.toHaveBeenCalled();
  });

  it('keeps a tab streaming when one of two panels showing it closes', async () => {
    const secondPanel: BrowserSurface = { ...panelApi, id: 'tab-2' };
    const firstPanel: BrowserSurface = { ...panelApi, id: 'tab-2' };
    await act(async () => {
      root.render(
        <div>
          <BrowserLiveView key="a" conversationId="conv-1" panelApi={firstPanel} active={true} />
          <BrowserLiveView key="b" conversationId="conv-1" panelApi={secondPanel} active={true} />
        </div>
      );
    });
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <div>
          <BrowserLiveView key="b" conversationId="conv-1" panelApi={secondPanel} active={true} />
        </div>
      );
    });
    expect(unsubscribeMock).not.toHaveBeenCalled();

    await act(async () => {
      root.render(null);
    });
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    expect(unsubscribeMock).toHaveBeenCalledWith('tab-2');
  });

  it('hides Take control after the user takes over a tab the agent still holds', async () => {
    subscribeMock.mockResolvedValueOnce({
      ok: true,
      tabId: 'tab-1',
      state: makeSummary({
        locked: false,
        claimedBy: { conversationId: 'agent-1', name: 'Enso' },
      }),
    });
    await act(async () => {
      root.render(<BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });
    expect(container.querySelector('[data-slot="browser-live-takeover-banner"]')).not.toBeNull();

    inputMock.mockResolvedValueOnce({
      ok: true,
      state: makeSummary({
        locked: false,
        claimedBy: { conversationId: 'agent-1', name: 'Enso' },
        tookOver: true,
      }),
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-slot="browser-live-takeover-banner"] button'
    );
    await act(async () => {
      button?.click();
    });
    expect(container.querySelector('[data-slot="browser-live-takeover-banner"]')).toBeNull();
  });

  it('shows the friendly browser notice when the host has no live-subscribe handler', async () => {
    subscribeMock.mockRejectedValueOnce(
      new Error("No handler registered for 'browser:live-subscribe'")
    );
    await act(async () => {
      root.render(<BrowserView conversationId="conv-1" panelApi={panelApi} active={true} />);
    });
    expect(container.textContent).toContain(
      'The built-in browser is not available in full view. Check it on the computer.'
    );
    expect(container.textContent).not.toContain('No handler registered');
  });

  it('does not surface a raw remote-offline rejection when a tap happens during a link drop', async () => {
    const reasons: unknown[] = [];
    const onRejection = (event: PromiseRejectionEvent) => {
      event.preventDefault();
      reasons.push(event.reason);
    };
    window.addEventListener('unhandledrejection', onRejection);
    inputMock.mockRejectedValue(new Error('remote-offline'));
    try {
      await act(async () => {
        root.render(<BrowserLiveView conversationId="conv-1" panelApi={panelApi} active={true} />);
      });
      const back = container.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
      await act(async () => {
        back?.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(container.textContent ?? '').not.toContain('remote-offline');
      expect(reasons).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onRejection);
    }
  });
});
