// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const conversations: Record<string, { pendingApprovals: unknown[] }> = {};
  const sendQueuedNow = vi.fn();
  const useSessionsStore = (
    selector: (state: { conversations: typeof conversations }) => unknown
  ) => selector({ conversations });
  useSessionsStore.getState = () => ({
    sendQueuedNow,
    interruptAndSendQueued: vi.fn(),
    updateQueuedMessage: vi.fn(),
    holdQueuedMessage: vi.fn(),
    releaseQueuedMessage: vi.fn(),
    removeQueuedMessage: vi.fn(),
    withdrawMessage: vi.fn(),
  });
  return { conversations, sendQueuedNow, useSessionsStore };
});

vi.mock('@/stores/sessions', () => ({ useSessionsStore: h.useSessionsStore }));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { MessageQueue } from './MessageQueue';

const approval = { requestId: 'r1', tool: 'bash', kind: 'command', summary: 'rm -rf build' };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.sendQueuedNow.mockClear();
  for (const key of Object.keys(h.conversations)) delete h.conversations[key];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = (title: string) =>
  container.querySelector(`button[title="${title}"]`) as HTMLButtonElement | null;

async function render(pendingApprovals: unknown[]) {
  h.conversations.c1 = { pendingApprovals };
  await act(async () =>
    root.render(<MessageQueue conversationId="c1" queued={[{ id: 'q1', text: 'later' }]} />)
  );
}

describe('MessageQueue while an approval is pending', () => {
  it('does not offer "send now" — it would steer into the turn awaiting approval', async () => {
    await render([approval]);

    expect(button('Send now')).toBeNull();
    const sendNow = button('Queued — sends after the approval is resolved');
    expect(sendNow).not.toBeNull();
    expect(sendNow?.disabled).toBe(true);
    // 留下「打断并立即发送」：它中断那一轮（审批随之取消），不是插话
    expect(button('Interrupt and send now')?.disabled).toBe(false);
  });

  it('offers "send now" again once the approval is resolved', async () => {
    await render([]);

    expect(button('Send now')?.disabled).toBe(false);
    expect(button('Queued — sends after the approval is resolved')).toBeNull();
  });
});
