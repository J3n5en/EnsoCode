import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SendOutbox, type StorageLike } from '../sendOutbox';
import { createOutboxBridge } from './outboxBridge';

function memoryStorage(): StorageLike {
  const raw = new Map<string, string>();
  return {
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => void raw.set(key, value),
    removeItem: (key) => void raw.delete(key),
  };
}

const prompt = (id: string, text: string, session = 's1', images: unknown = { $enso: 'undef' }) =>
  JSON.stringify([session, text, images, id]);

/** 假宿主：记录真正到达桌面的调用，按 reply 决定回包 */
function setup(reply: (payload: string) => Promise<string> = async () => '{"ok":true}') {
  const state = { online: true, reply };
  const arrived: { channel: string; payload: string; clientMsgId?: string }[] = [];
  const outbox = new SendOutbox('pair-a', {
    storage: memoryStorage(),
    retryDelayMs: () => 1_000,
  });
  const bridge = createOutboxBridge({
    outbox,
    isOnline: () => state.online,
    invoker: () => (channel, payload, opts) => {
      arrived.push({ channel, payload, ...opts });
      return state.reply(payload);
    },
  });
  return { state, arrived, outbox, bridge };
}

describe('createOutboxBridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('带大图片的消息原样送到桌面', async () => {
    const { arrived, bridge, outbox } = setup();
    const payload = prompt('m1', '看图', 's1', [{ data: 'A'.repeat(300_000), mimeType: 'x' }]);
    await expect(bridge.invoke('agent:prompt', payload)).resolves.toBe('{"ok":true}');
    expect(arrived).toEqual([{ channel: 'agent:prompt', payload, clientMsgId: 'm1' }]);
    expect(outbox.list()).toEqual([]);
  });

  it('桌面拒收时：页面还在就交还给页面，页面已重载就留在发件箱标为失败', async () => {
    const refused = '{"ok":false,"error":"session released"}';
    const live = setup(async () => refused);
    await expect(live.bridge.invoke('agent:prompt', prompt('m1', 'hi'))).resolves.toBe(refused);
    expect(live.outbox.list()).toEqual([]);

    const reloaded = setup(async () => refused);
    reloaded.state.online = false;
    void reloaded.bridge.invoke('agent:prompt', prompt('m2', 'keep me'));
    reloaded.bridge.resetWaiters();
    reloaded.state.online = true;
    reloaded.bridge.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reloaded.outbox.list()).toMatchObject([
      { clientMsgId: 'm2', text: 'keep me', status: 'failed', lastError: 'session released' },
    ]);

    // 会话恢复后按重试能发出
    reloaded.state.reply = async () => '{"ok":true}';
    reloaded.bridge.retry('m2');
    await vi.advanceTimersByTimeAsync(0);
    expect(reloaded.outbox.list()).toEqual([]);
  });

  it('发送彻底失败时通知页面并清掉条目，后面的消息照常发出', async () => {
    const { arrived, bridge, outbox } = setup(async (payload) => {
      if (payload.includes('bad')) throw new Error('channel refused');
      return '{"ok":true}';
    });
    const bad = bridge.invoke('agent:prompt', prompt('m1', 'bad'));
    const good = bridge.invoke('agent:prompt', prompt('m2', 'good'));
    await expect(bad).rejects.toThrow('channel refused');
    await expect(good).resolves.toBe('{"ok":true}');
    expect(arrived.map((item) => item.clientMsgId)).toEqual(['m1', 'm2']);
    expect(outbox.list()).toEqual([]);
  });

  it('离线时按停止：该会话还没发出的消息不再发出，别的会话不受影响', async () => {
    const { state, arrived, bridge } = setup();
    state.online = false;
    const steer = bridge.invoke('agent:steer', prompt('m1', 'steer'));
    const other = bridge.invoke('agent:prompt', prompt('m2', 'other', 's2'));
    // 插话前的内部中断不带 cancelReminders，不动排队消息
    expect(bridge.invoke('agent:abort', JSON.stringify(['s1']))).toBeNull();
    // 停止本身仍要发给桌面，所以返回 null 交给隧道
    expect(
      bridge.invoke('agent:abort', JSON.stringify(['s1', { cancelReminders: true }]))
    ).toBeNull();
    await expect(steer).rejects.toThrow();
    state.online = true;
    bridge.flush();
    await expect(other).resolves.toBe('{"ok":true}');
    expect(arrived.map((item) => item.clientMsgId)).toEqual(['m2']);
  });

  it('离线时撤回还没发出的插话：直接撤下；已经发出的交给桌面处理', async () => {
    const { state, arrived, bridge } = setup();
    state.online = false;
    const steer = bridge.invoke('agent:steer', prompt('m1', 'steer'));
    await expect(bridge.invoke('agent:withdraw-steer', JSON.stringify(['s1', 'm1']))).resolves.toBe(
      '{"ok":true}'
    );
    await expect(steer).rejects.toThrow();
    state.online = true;
    bridge.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(arrived).toEqual([]);
    expect(bridge.invoke('agent:withdraw-steer', JSON.stringify(['s1', 'm1']))).toBeNull();
  });
});
