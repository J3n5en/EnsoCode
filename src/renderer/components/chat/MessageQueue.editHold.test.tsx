// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const conversations: Record<string, { pendingApprovals: unknown[] }> = {};
  const spies = {
    holdQueuedMessage: vi.fn(),
    releaseQueuedMessage: vi.fn(),
    updateQueuedMessage: vi.fn(),
    removeQueuedMessage: vi.fn(),
    sendQueuedNow: vi.fn(),
    interruptAndSendQueued: vi.fn(),
    withdrawMessage: vi.fn(),
  };
  const useSessionsStore = (
    selector: (state: { conversations: typeof conversations }) => unknown
  ) => selector({ conversations });
  useSessionsStore.getState = () => spies;
  return { conversations, spies, useSessionsStore };
});

vi.mock('@/stores/sessions', () => ({ useSessionsStore: h.useSessionsStore }));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { MessageQueue } from './MessageQueue';

let container: HTMLDivElement;
let root: Root;

const editButton = () =>
  container.querySelector('button[title="Edit"]') as HTMLButtonElement | null;
const editingInput = () => container.querySelector('input') as HTMLInputElement | null;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  for (const key of Object.keys(h.conversations)) delete h.conversations[key];
  h.conversations.c1 = { pendingApprovals: [] };
  for (const spy of Object.values(h.spies)) spy.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(message: { held?: boolean } = {}) {
  await act(async () =>
    root.render(
      <MessageQueue conversationId="c1" queued={[{ id: 'q1', text: 'B old', ...message }]} />
    )
  );
}

describe('MessageQueue 编辑态 held', () => {
  it('进入编辑即标记 held；保存用新内容替换并解除 held', async () => {
    await render();
    await act(async () => editButton()?.click());
    expect(h.spies.holdQueuedMessage).toHaveBeenCalledWith('c1', 'q1');

    const input = editingInput();
    expect(input?.value).toBe('B old');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'B new');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(h.spies.updateQueuedMessage).toHaveBeenCalledWith('c1', 'q1', 'B new');
    expect(editingInput()).toBeNull();
  });

  it('Escape 取消编辑：原文不变，解除 held', async () => {
    await render();
    await act(async () => editButton()?.click());
    const input = editingInput();
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(h.spies.releaseQueuedMessage).toHaveBeenCalledWith('c1', 'q1');
    expect(h.spies.updateQueuedMessage).not.toHaveBeenCalled();
    expect(editingInput()).toBeNull();
  });

  it('编辑中卸载组件时解除 held，不丢原文', async () => {
    await render();
    await act(async () => editButton()?.click());
    expect(h.spies.holdQueuedMessage).toHaveBeenCalledWith('c1', 'q1');

    await act(async () => root.render(<div />));
    expect(h.spies.releaseQueuedMessage).toHaveBeenCalledWith('c1', 'q1');
  });

  it('两个界面同时编辑同一条：对方先结束编辑，本界面还在编辑就重新标记 held', async () => {
    await render();
    await act(async () => editButton()?.click());
    await render({ held: true });
    h.spies.holdQueuedMessage.mockClear();

    await render({ held: false });

    expect(h.spies.holdQueuedMessage).toHaveBeenCalledWith('c1', 'q1');
    expect(editingInput()?.value).toBe('B old');
  });

  it('别的界面正在编辑的消息：发送类按钮禁用，不是点了没反应', async () => {
    const button = (title: string) =>
      container.querySelector(`button[title="${title}"]`) as HTMLButtonElement;
    await render();
    expect(button('Send now').disabled).toBe(false);
    expect(button('Interrupt and send now').disabled).toBe(false);

    await render({ held: true });
    expect(button('Send now').disabled).toBe(true);
    expect(button('Interrupt and send now').disabled).toBe(true);
    expect(editButton()?.disabled).toBe(false);
  });
});
