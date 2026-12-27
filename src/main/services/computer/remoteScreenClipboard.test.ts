import { REMOTE_SCREEN_LIMITS } from '@shared/computer/remoteScreen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostClipboardSyncWatcher, type HostClipboardBridge } from './remoteScreenClipboard';

describe('remoteScreenClipboard watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pushes host text and image changes while suppressing echoed remote writes', async () => {
    let text = 'initial';
    let image: string | null = null;
    const bridge: HostClipboardBridge = {
      readText: async () => text,
      writeText: async (v) => {
        text = v;
      },
      readImagePngBase64: async () => image,
      writeImagePngBase64: async (b64) => {
        image = b64;
        text = '';
      },
    };

    const changes: Array<{ seq: number; text?: string; imagePngBase64?: string }> = [];
    const watcher = createHostClipboardSyncWatcher(bridge, 500);
    watcher.start((c) => changes.push(c));
    await vi.advanceTimersByTimeAsync(10);
    // 初始快照只建基线，不主动推送旧内容
    expect(changes).toHaveLength(0);

    // 宿主复制新文本 -> 推送
    text = 'copied on host';
    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toEqual([{ seq: 1, text: 'copied on host' }]);

    // 观看端写入宿主 -> noteRemoteWrite 抑制回声
    text = 'from phone';
    watcher.noteRemoteWrite('from phone');
    await vi.advanceTimersByTimeAsync(1000);
    expect(changes).toHaveLength(1);

    // 宿主截屏进剪贴板（纯图片无文本） -> 推送图片
    text = '';
    image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toHaveLength(2);
    expect(changes[1]?.imagePngBase64).toBe(image);

    watcher.stop();
  });

  it('drops a clipboard read that was already in flight when the viewer wrote back', async () => {
    let text = 'A';
    const reads: Array<() => void> = [];
    const bridge: HostClipboardBridge = {
      readText: () =>
        new Promise<string>((resolve) => {
          const sampled = text;
          reads.push(() => resolve(sampled));
        }),
      writeText: async (v) => {
        text = v;
      },
      readImagePngBase64: async () => null,
    };
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    const changes: Array<{ seq: number; text?: string }> = [];
    const watcher = createHostClipboardSyncWatcher(bridge, 500);
    watcher.start((c) => changes.push(c));
    // 第一拍只建基线
    expect(reads).toHaveLength(1);
    reads.shift()?.();
    await flush();
    expect(changes).toHaveLength(0);

    // 第二拍读旧内容 A 还没回来，观看端这时把 B 写进宿主剪贴板
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toHaveLength(1);
    text = 'B';
    watcher.noteRemoteWrite('B');
    reads.shift()?.();
    await flush();
    // 这次读到的 A 是写之前的内容，不能当成宿主新复制的推回去
    expect(changes).toEqual([]);

    // 写入落地后读到 B，也只是认下基线
    await vi.advanceTimersByTimeAsync(500);
    reads.shift()?.();
    await flush();
    expect(changes).toEqual([]);

    // 用户在宿主上真的复制了 C，照旧推送
    text = 'C';
    await vi.advanceTimersByTimeAsync(500);
    reads.shift()?.();
    await flush();
    expect(changes).toEqual([{ seq: 1, text: 'C' }]);
    watcher.stop();
  });

  it('absorbs the re-encoded readback of an image the viewer just wrote', async () => {
    const png = (marker: string) => `iVBORw0KGgoAAAANSUhEUg${marker}`;
    let image: string | null = null;
    const bridge: HostClipboardBridge = {
      readText: async () => '',
      writeText: async () => undefined,
      readImagePngBase64: async () => image,
      // 系统剪贴板常把写进去的 PNG 重新编码，读回来字节已经不同
      writeImagePngBase64: async (b64) => {
        image = `${b64}REENC`;
      },
    };
    const changes: Array<{ seq: number; imagePngBase64?: string }> = [];
    const watcher = createHostClipboardSyncWatcher(bridge, 500);
    watcher.start((c) => changes.push(c));
    await vi.advanceTimersByTimeAsync(10);
    expect(changes).toHaveLength(0);

    const incoming = png('AAAA');
    watcher.noteRemoteWrite(undefined, incoming);
    await bridge.writeImagePngBase64?.(incoming);
    // 和 controller 一样：写入落地就按真实内容重记基线
    await watcher.rebaseline();
    await vi.advanceTimersByTimeAsync(500);
    // 读回来的字节和写进去的不同，但它是这次写入的回声，不该推回观看端
    expect(changes).toEqual([]);

    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toEqual([]);

    // 窗口过去后，宿主真的复制了新图片照样推送
    const copied = png('BBBB');
    image = copied;
    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toEqual([{ seq: 1, imagePngBase64: copied }]);
    watcher.stop();
  });

  it('skips images over the size cap and truncated text beyond the text cap', async () => {
    const tooBig = 'iVBORw0KGgo'.padEnd(REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars + 4, 'A');
    let text = '';
    let image: string | null = tooBig;
    const bridge: HostClipboardBridge = {
      readText: async () => text,
      writeText: async () => undefined,
      readImagePngBase64: async () => image,
    };
    const changes: Array<{ seq: number; text?: string; imagePngBase64?: string }> = [];
    const watcher = createHostClipboardSyncWatcher(bridge, 500);
    watcher.start((c) => changes.push(c));
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toEqual([]);

    text = 'x'.repeat(REMOTE_SCREEN_LIMITS.maxClipboardChars + 10);
    image = null;
    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.text).toHaveLength(REMOTE_SCREEN_LIMITS.maxClipboardChars);
    watcher.stop();
  });
});
