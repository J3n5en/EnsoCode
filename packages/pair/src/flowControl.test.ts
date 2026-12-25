import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADAPTIVE_CHUNK_BYTES,
  ADAPTIVE_WINDOW_MAX_BYTES,
  ADAPTIVE_WINDOW_MIN_BYTES,
  AdaptiveFlowController,
  chunkBytes,
  chunkText,
} from './flowControl';

describe('AdaptiveFlowController 自适应滑动窗口流控', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('将大快照/图片按 32KB 切块，并保留字节完整性', () => {
    const payload = new Uint8Array(ADAPTIVE_CHUNK_BYTES * 3 + 777);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

    const chunks = chunkBytes(payload);
    expect(chunks).toHaveLength(4);
    expect(chunks[0]!.byteLength).toBe(ADAPTIVE_CHUNK_BYTES);
    expect(chunks[1]!.byteLength).toBe(ADAPTIVE_CHUNK_BYTES);
    expect(chunks[2]!.byteLength).toBe(ADAPTIVE_CHUNK_BYTES);
    expect(chunks[3]!.byteLength).toBe(777);

    const rebuilt = new Uint8Array(payload.length);
    let offset = 0;
    for (const c of chunks) {
      rebuilt.set(c, offset);
      offset += c.byteLength;
    }
    expect(Buffer.from(rebuilt).equals(Buffer.from(payload))).toBe(true);

    expect(chunkBytes(new Uint8Array(0))).toHaveLength(1);
    expect(chunkText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });

  it('在 256KB 窗口满载时对 bulk 分片施加背压，待 ACK 到达后逐步放行', () => {
    const sent: Array<{ kind: 'chunk'; index: number; bytes: number }> = [];
    const flow = new AdaptiveFlowController<(typeof sent)[number]>((item) => sent.push(item), {
      enabled: true,
    });

    // 投递 512KB 数据 -> 切成 16 个 32KB 分片；256KB 初始窗口先放行前 8 片
    const data = new Uint8Array(512 * 1024);
    const totalChunks = flow.pushChunked(data, (chunk, index) => ({
      kind: 'chunk',
      index,
      bytes: chunk.byteLength,
    }));
    expect(totalChunks).toBe(16);
    expect(sent).toHaveLength(8);
    expect(flow.stats().inflightBytes).toBe(ADAPTIVE_WINDOW_MIN_BYTES);
    expect(flow.stats().queuedCount).toBe(8);

    // 对端回报前 128KB 已收：窗口放行后续分片，不再阻塞
    flow.ack(128 * 1024);
    expect(sent.length).toBeGreaterThan(8);
    expect(sent.length).toBeLessThan(16);

    // 对端回报累计 512KB 已收：全部 16 片有序发完
    flow.ack(512 * 1024);
    expect(sent.map((s) => s.index)).toEqual(Array.from({ length: 16 }, (_, i) => i));
    expect(flow.stats().queuedCount).toBe(0);
  });

  it('高优先级控制帧（心跳、审批、交互指令）在 bulk 窗口打满时绝不阻塞，立刻插队发出', () => {
    const sent: Array<{ kind: 'control' | 'bulk'; label: string }> = [];
    const flow = new AdaptiveFlowController<(typeof sent)[number]>((item) => sent.push(item), {
      enabled: true,
    });

    // 先灌入 1MB 图片分片，占满 256KB 滑动窗口并积压 24 个 32KB 分片
    flow.pushChunked(new Uint8Array(1024 * 1024), (_chunk, index) => ({
      kind: 'bulk',
      label: `img-${index}`,
    }));
    expect(sent).toHaveLength(8);
    expect(flow.stats().queuedCount).toBe(24);

    // 窗口仍满载、没有任何 ACK：心跳、审批请求与交互控制帧必须立即送达
    flow.sendControl({ kind: 'control', label: 'heartbeat-ping' });
    flow.push({ kind: 'control', label: 'approval-response' }, 128, { priority: 'control' });
    flow.sendControl({ kind: 'control', label: 'interactive-stop' });

    expect(sent.slice(8)).toEqual([
      { kind: 'control', label: 'heartbeat-ping' },
      { kind: 'control', label: 'approval-response' },
      { kind: 'control', label: 'interactive-stop' },
    ]);
    // 控制帧不占用 bulk 窗口配额，也不打乱队列里尚未发出的分片
    expect(flow.stats().inflightBytes).toBe(ADAPTIVE_WINDOW_MIN_BYTES);
    expect(flow.stats().queuedCount).toBe(24);
    expect(flow.stats().controlDispatched).toBe(3);
  });

  it('根据 RTT 与交付速率自适应扩窗（256KB → 16MB），并在 RTT 膨胀或停滞时缩窗', () => {
    vi.useFakeTimers();
    let now = 1_000;
    const sent: number[] = [];
    const flow = new AdaptiveFlowController<number>((size) => sent.push(size), {
      enabled: true,
      stallMs: 5_000,
      now: () => now,
    });

    // 1. 低 RTT + 持续 ACK：窗口从 256KB 稳步扩容至上限 16MB
    flow.noteRtt(25);
    let acked = 0;
    for (let round = 0; round < 16; round += 1) {
      const currentWin = flow.stats().windowBytes;
      flow.push(currentWin, currentWin);
      now += 20;
      acked += currentWin;
      flow.ack(acked);
      flow.noteRtt(26);
    }
    expect(flow.stats().windowBytes).toBe(ADAPTIVE_WINDOW_MAX_BYTES);

    // 2. RTT 剧烈膨胀（缓冲膨胀/拥塞）：乘性缩窗，避免继续堆满 TCP 队列
    const beforeCongestion = flow.stats().windowBytes;
    flow.noteRtt(420);
    expect(flow.stats().windowBytes).toBeLessThan(beforeCongestion);
    expect(flow.stats().windowBytes).toBeGreaterThanOrEqual(ADAPTIVE_WINDOW_MIN_BYTES);

    // 3. 持续高 RTT 反复缩窗不会跌破 256KB 下限
    for (let i = 0; i < 20; i += 1) flow.noteRtt(500);
    expect(flow.stats().windowBytes).toBe(ADAPTIVE_WINDOW_MIN_BYTES);

    // 4. ACK 停滞超时：减半窗口（不低于 256KB）并恢复发送，不永久死锁
    const winBeforeStall = flow.stats().windowBytes;
    flow.push(winBeforeStall, winBeforeStall);
    flow.push(ADAPTIVE_CHUNK_BYTES, ADAPTIVE_CHUNK_BYTES);
    expect(flow.stats().queuedCount).toBe(1);

    vi.advanceTimersByTime(5_000);
    expect(flow.stats().queuedCount).toBe(0);
    expect(flow.stats().windowBytes).toBe(ADAPTIVE_WINDOW_MIN_BYTES);
  });

  /** 上行瓶颈 bytesPerMs、固定往返 rttMs 的链路：分片排队出网，到达后对端才回 ACK */
  function transfer(bytesPerMs: number, rttMs: number, parts: number) {
    const PART = 700_000;
    let now = 1_000;
    let linkFreeAt = now;
    let received = 0;
    let maxQueueDelay = 0;
    const acks: Array<{ at: number; total: number }> = [];
    const flow = new AdaptiveFlowController<number>(
      (size) => {
        linkFreeAt = Math.max(linkFreeAt, now) + size / bytesPerMs;
        maxQueueDelay = Math.max(maxQueueDelay, linkFreeAt - now);
        received += size;
        acks.push({ at: linkFreeAt + rttMs, total: received });
      },
      { initialWindowBytes: 512 * 1024, enabled: true, now: () => now }
    );
    // 心跳只在空闲时发，传输期间一直有 ACK 进来，不会再有新的 RTT 样本
    flow.noteRtt(rttMs);
    for (let i = 0; i < parts; i += 1) flow.push(PART, PART);
    while (acks.length > 0) {
      const next = acks.shift()!;
      now = Math.max(now, next.at);
      flow.ack(next.total);
    }
    return { maxQueueDelay, elapsed: now - 1_000, windowBytes: flow.stats().windowBytes };
  }

  it('慢上行传大载荷时不随 ACK 无限扩窗：后发的审批与交互帧最多排在两片之后', () => {
    // 300KB/s 上行、60ms 往返，一次 28MB
    const slow = transfer(300, 60, 40);
    const onePartMs = 700_000 / 300;
    expect(slow.maxQueueDelay).toBeLessThanOrEqual(onePartMs * 2);
  });

  it('高延迟大带宽链路仍会扩窗，吞吐明显高于固定 512KB 窗口', () => {
    // 20MB/s、300ms 往返，一次 70MB；固定窗口每个往返只能放一片
    const fast = transfer(20_000, 300, 100);
    expect(fast.windowBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(fast.elapsed).toBeLessThan((100 * 300) / 3);
  });

  it('换链后忘掉旧链路的 RTT 基线，不把正常的中继延迟当成拥塞', () => {
    const flow = new AdaptiveFlowController<number>(() => {}, { initialWindowBytes: 512 * 1024 });
    flow.noteRtt(5);
    flow.forgetRtt();
    for (let i = 0; i < 5; i += 1) flow.noteRtt(300);
    expect(flow.stats().windowBytes).toBe(512 * 1024);
  });

  it('支持按 group/prefix 取消排队分片、unblock 解除陈旧阻塞及 reset 重置', () => {
    let now = 1_000;
    const sent: string[] = [];
    const flow = new AdaptiveFlowController<string>((id) => sent.push(id), {
      enabled: true,
      now: () => now,
    });

    // 先占满 256KB 窗口
    flow.push('head', ADAPTIVE_WINDOW_MIN_BYTES, 'rpc:c1:1');
    flow.push('drop-me', ADAPTIVE_CHUNK_BYTES, 'rpc:c1:2');
    flow.push('drop-prefix', ADAPTIVE_CHUNK_BYTES, 'rpc:c2:1');
    flow.push('keep-me', ADAPTIVE_CHUNK_BYTES, 'asset:9');
    expect(flow.stats().queuedCount).toBe(3);

    flow.dropGroup('rpc:c1:2');
    flow.dropPrefix('rpc:c2:');
    expect(flow.stats().queuedCount).toBe(1);

    // 未满 minStaleMs 时 unblock 不打断正常传输
    now += 500;
    flow.unblock(2_000);
    expect(sent).toEqual(['head']);

    // 超过 minStaleMs 后 unblock 放行剩余分片
    now += 2_500;
    flow.unblock(2_000);
    expect(sent).toEqual(['head', 'keep-me']);

    flow.reset();
    expect(flow.stats()).toMatchObject({
      inflightBytes: 0,
      queuedBytes: 0,
      queuedCount: 0,
      windowBytes: ADAPTIVE_WINDOW_MIN_BYTES,
    });
  });
});
