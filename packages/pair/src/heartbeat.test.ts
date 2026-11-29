import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adaptiveProbeTimeoutMs, attachHeartbeat, VISIBILITY_PROBE_MS } from './heartbeat';

class FakeWs extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
}

describe('attachHeartbeat RTT', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => vi.useRealTimers());

  it('pong 回报从 ping 发出起的往返时延', () => {
    const ws = new FakeWs();
    const rtts: number[] = [];
    attachHeartbeat(
      ws as unknown as WebSocket,
      () => {},
      (ms) => rtts.push(ms)
    );
    expect(ws.sent).toEqual(['ping']);

    vi.setSystemTime(1_048);
    ws.dispatchEvent(Object.assign(new Event('message'), { data: 'pong' }));
    expect(rtts).toEqual([48]);
  });

  it('业务帧不算 RTT', () => {
    const ws = new FakeWs();
    const rtts: number[] = [];
    attachHeartbeat(
      ws as unknown as WebSocket,
      () => {},
      (ms) => rtts.push(ms)
    );
    vi.setSystemTime(1_020);
    ws.dispatchEvent(Object.assign(new Event('message'), { data: new ArrayBuffer(4) }));
    expect(rtts).toEqual([]);
  });
});

describe('attachHeartbeat 周期探测容错', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('单次超时不 onDead，立刻再探一次', () => {
    const ws = new FakeWs();
    const onDead = vi.fn();
    attachHeartbeat(ws as unknown as WebSocket, onDead);
    expect(ws.sent).toEqual(['ping']);

    vi.advanceTimersByTime(8_000);
    expect(onDead).not.toHaveBeenCalled();
    expect(ws.sent).toEqual(['ping', 'ping']);
  });

  it('连续两次超时才 onDead', () => {
    const ws = new FakeWs();
    const onDead = vi.fn();
    attachHeartbeat(ws as unknown as WebSocket, onDead);

    vi.advanceTimersByTime(8_000);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(8_000);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('中途来一条业务帧清零超时计数并顺延下次空闲心跳', () => {
    const ws = new FakeWs();
    const onDead = vi.fn();
    attachHeartbeat(ws as unknown as WebSocket, onDead);

    vi.advanceTimersByTime(8_000);
    expect(onDead).not.toHaveBeenCalled();
    expect(ws.sent).toEqual(['ping', 'ping']);
    ws.dispatchEvent(Object.assign(new Event('message'), { data: new ArrayBuffer(4) }));
    // 收到业务帧后顺延 15s 空闲期：14.9s 内不再发冗余 ping
    vi.advanceTimersByTime(14_999);
    expect(ws.sent).toEqual(['ping', 'ping']);
    // 满 15s 空闲后才发下一次 ping，且连续两次超时才判死（计数已清零）
    vi.advanceTimersByTime(1);
    expect(ws.sent).toEqual(['ping', 'ping', 'ping']);
    vi.advanceTimersByTime(8_000);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(8_000);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('setIntervalMs 可在直连活跃时拉长中继空闲心跳周期', () => {
    const ws = new FakeWs();
    const onDead = vi.fn();
    const hb = attachHeartbeat(ws as unknown as WebSocket, onDead);
    ws.dispatchEvent(Object.assign(new Event('message'), { data: 'pong' }));
    hb.setIntervalMs(35_000);
    vi.advanceTimersByTime(34_999);
    expect(ws.sent).toEqual(['ping']);
    vi.advanceTimersByTime(1);
    expect(ws.sent).toEqual(['ping', 'ping']);
    hb.stop();
  });

  it('手动 probe 仍单次超时就判死，且 adaptiveProbeTimeoutMs 随 RTT 合理放宽', () => {
    const ws = new FakeWs();
    const onDead = vi.fn();
    const hb = attachHeartbeat(ws as unknown as WebSocket, onDead);
    expect(VISIBILITY_PROBE_MS).toBe(1_000);
    expect(adaptiveProbeTimeoutMs(null)).toBe(1_000);
    expect(adaptiveProbeTimeoutMs(40)).toBe(1_000);
    expect(adaptiveProbeTimeoutMs(400)).toBe(1_450);
    expect(adaptiveProbeTimeoutMs(2_000)).toBe(2_500);
    hb.probe(VISIBILITY_PROBE_MS);

    vi.advanceTimersByTime(999);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('stop() 之后不再触发 onDead', () => {
    const ws = new FakeWs();
    const onDead = vi.fn();
    const hb = attachHeartbeat(ws as unknown as WebSocket, onDead);
    hb.stop();

    vi.advanceTimersByTime(30_000);
    expect(onDead).not.toHaveBeenCalled();
    expect(ws.sent).toEqual(['ping']);
  });
});
