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
});
