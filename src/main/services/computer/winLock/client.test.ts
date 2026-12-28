import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LockServiceClient } from './client';

const secureDesktopProbe = vi.hoisted(() => ({ active: false }));
vi.mock('../winSecureDesktop', () => ({
  isWinSecureDesktopActive: () => secureDesktopProbe.active,
}));

/** 假服务：真的套接字、真的字节。收到的每条消息记成十六进制 */
class FakeService {
  readonly got: string[] = [];
  hello = '0400000081040000';
  /** 收到按键后怎么答；null 表示不答 */
  answer: ((id: string) => string | null) | null = null;
  desktopAnswer: ((id: string) => string | null) | null = null;
  socket: Socket | null = null;
  private server: Server;

  constructor(readonly file: string) {
    this.server = createServer((socket) => {
      this.socket = socket;
      let pending = '';
      socket.on('error', () => undefined);
      socket.on('data', (chunk) => {
        pending += chunk.toString('hex');
        while (pending.length >= 8) {
          const end = 8 + Buffer.from(pending.slice(0, 8), 'hex').readUInt32LE(0) * 2;
          if (pending.length < end) return;
          const message = pending.slice(8, end);
          pending = pending.slice(end);
          this.got.push(message);
          if (message.startsWith('01')) this.send(this.hello);
          if (message.startsWith('04')) {
            const reply = this.answer?.(message.slice(2, 10));
            if (reply) this.send(reply);
          }
          if (message.startsWith('05') || message.startsWith('06')) {
            const reply = this.desktopAnswer?.(message.slice(2, 10));
            if (reply) this.send(reply);
          }
        }
      });
    });
  }
  listen = () => new Promise<void>((resolve) => this.server.listen(this.file, resolve));
  send(hex: string) {
    this.socket?.write(Buffer.from(hex, 'hex'));
  }
  close() {
    this.socket?.destroy();
    this.server.close();
  }
}

const FRAME = '070000008202000100ffd8';
const START = { sessionId: 's', maxWidth: 1920, maxHeight: 1200, quality: 82 };
const A = { kind: 'text', text: 'a' } as const;

let dir: string;
let service: FakeService;
let client: LockServiceClient;
const startService = vi.fn(async (): Promise<'started' | 'missing' | 'refused'> => 'missing');

beforeEach(async () => {
  secureDesktopProbe.active = false;
  dir = mkdtempSync(path.join(tmpdir(), 'wl-'));
  // Windows 上的本地套接字只能是命名管道
  const name =
    process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 's');
  service = new FakeService(name);
  await service.listen();
  startService.mockReset().mockResolvedValue('missing');
  client = new LockServiceClient(() => connect(service.file), startService);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  client.keepConnected(false);
  service.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function showing() {
  const handlers = { onFrame: vi.fn(), onUnavailable: vi.fn() };
  const source = client.createPreview();
  source.start(START, handlers);
  await vi.waitFor(() => expect(service.got).toContain('028007b00452'));
  service.send(FRAME);
  await vi.waitFor(() => expect(handlers.onFrame).toHaveBeenCalled());
  return { handlers, source };
}

describe('锁屏服务客户端', () => {
  it('shows pictures from the service and stops asking when the preview stops', async () => {
    const { handlers, source } = await showing();
    expect(handlers.onFrame.mock.calls[0][0]).toMatchObject({
      seq: 1,
      width: 2,
      height: 1,
      data: Buffer.from([0xff, 0xd8]).toString('base64'),
    });
    source.stop();
    await vi.waitFor(() => expect(service.got.at(-1)).toBe('03'));
    service.send(FRAME);
    await client.state();
    expect(handlers.onFrame).toHaveBeenCalledTimes(1);
    expect(handlers.onUnavailable).not.toHaveBeenCalled();
  });

  it.each([
    ['not installed', 'missing', () => service.close()],
    [
      'speaking another protocol version',
      'outdated',
      () => {
        service.hello = '0400000081010000';
      },
    ],
    [
      'registered for another program',
      'refused',
      () => {
        service.hello = '0400000081040001';
      },
    ],
  ])('falls back to the plain lock notice when the service is %s', async (_n, state, arrange) => {
    arrange();
    expect(await client.state()).toBe(state);
    const onUnavailable = vi.fn();
    client.createPreview().start(START, { onFrame: vi.fn(), onUnavailable });
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
    expect(onUnavailable).toHaveBeenCalledWith(true);
    expect(service.got.some((m) => m.startsWith('02'))).toBe(false);
    expect(await client.press(A, () => true)).toEqual({ sent: false });
    expect(service.got.some((m) => m.startsWith('04'))).toBe(false);
  });

  it('does not blame the component while someone else is in front of the computer', async () => {
    service.hello = '0400000081040002';
    expect(await client.state()).toBe('away');
    const onUnavailable = vi.fn();
    client.createPreview().start(START, { onFrame: vi.fn(), onUnavailable });
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith(false));
  });

  it('returns what the service says about a key', async () => {
    await showing();
    service.answer = (id) => `0b00000083${id}000200000000`;
    expect(await client.press(A, () => true)).toEqual({
      sent: true,
      allowance: { attemptsRemaining: 2 },
    });
    service.answer = (id) => `0b00000083${id}0200e0930400`;
    expect(await client.press(A, () => true)).toEqual({
      sent: false,
      allowance: { attemptsRemaining: 0, retryAfterMs: 300_000 },
    });
  });

  it('forwards elevated desktop mouse and key commands and returns completion', async () => {
    expect(await client.state()).toBe('ready');
    expect(client.ready).toBe(true);
    service.desktopAnswer = (id) => `0600000086${id}01`;
    expect(await client.sendDesktopMouse(640, 360, 0x0002, 0)).toBe(true);
    expect(await client.sendDesktopKey(0x41, 0x1e, 0)).toBe(true);
    service.desktopAnswer = (id) => `0600000086${id}00`;
    expect(await client.sendDesktopMouse(10, 20, 0x0004, 0)).toBe(false);
  });

  it('streams secure desktop frames and signals when UAC exits', async () => {
    expect(await client.state()).toBe('ready');
    const onFrame = vi.fn();
    const onInactive = vi.fn();
    const source = client.createSecureDesktopPreview();
    source.start({ maxWidth: 1920, maxHeight: 1080, quality: 80 }, { onFrame, onInactive });
    await vi.waitFor(() => expect(service.got.some((m) => m.startsWith('07'))).toBe(true));

    service.send('070000008202000100ffd8');
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(1));
    expect(onFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 2,
        height: 1,
        data: Buffer.from([0xff, 0xd8]).toString('base64'),
      })
    );

    service.send('0100000087');
    await vi.waitFor(() => expect(onInactive).toHaveBeenCalledTimes(1));
  });

  it('keeps the secure desktop session alive for computer-use input after capturing a frame', async () => {
    secureDesktopProbe.active = true;
    expect(await client.state()).toBe('ready');
    const frame = client.captureSecureDesktopFrame({
      maxWidth: 1280,
      maxHeight: 896,
      quality: 85,
    });
    await vi.waitFor(() => expect(service.got.some((m) => m.startsWith('07'))).toBe(true));
    service.send('070000008202000100ffd8');
    await expect(frame).resolves.toEqual(Buffer.from([0xff, 0xd8]));
    expect(service.got.filter((m) => m.startsWith('08'))).toEqual([]);

    service.desktopAnswer = (id) => `0600000086${id}01`;
    expect(await client.sendDesktopMouse(100, 200, 0x0002, 0)).toBe(true);
    expect(service.got.some((m) => m.startsWith('05'))).toBe(true);
    expect(service.got.filter((m) => m.startsWith('08'))).toEqual([]);

    // UAC 退出后会话清空，下一次输入要先重新拉起安全桌面会话
    service.send('0100000087');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await client.sendDesktopMouse(300, 400, 0x0002, 0)).toBe(true);
    const lastStart = service.got.findLastIndex((m) => m.startsWith('07'));
    const lastMouse = service.got.findLastIndex((m) => m.startsWith('05'));
    expect(lastStart).toBeGreaterThanOrEqual(0);
    expect(lastStart).toBeLessThan(lastMouse);
  });

  it('starts a secure desktop session before elevated input while UAC is active', async () => {
    secureDesktopProbe.active = true;
    expect(await client.state()).toBe('ready');
    service.desktopAnswer = (id) => `0600000086${id}01`;
    expect(await client.sendDesktopMouse(10, 20, 0x0002, 0)).toBe(true);
    const start = service.got.findIndex((m) => m.startsWith('07'));
    const mouse = service.got.findIndex((m) => m.startsWith('05'));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(mouse);
  });

  it('sends no key once unlocked, without a picture, or for keys the lock screen must not get', async () => {
    await client.state();
    expect(await client.press(A, () => true)).toEqual({ sent: false });
    const { source } = await showing();
    expect(await client.press(A, () => false)).toEqual({ sent: false });
    expect(await client.press({ kind: 'key', key: 'u', modifiers: ['win'] }, () => true)).toEqual({
      sent: false,
    });
    source.stop();
    expect(await client.press(A, () => true)).toEqual({ sent: false });
    await vi.waitFor(() => expect(service.got.at(-1)).toBe('03'));
    expect(service.got.some((m) => m.startsWith('04'))).toBe(false);
  });

  it('a service that goes away drops the key and the picture', async () => {
    const { handlers } = await showing();
    const pressed = client.press(A, () => true);
    await vi.waitFor(() => expect(service.got.some((m) => m.startsWith('04'))).toBe(true));
    service.close();
    expect(await pressed).toEqual({ sent: false });
    expect(handlers.onUnavailable).toHaveBeenCalledTimes(1);
  });

  it('the service saying "unavailable" ends the preview but keeps the connection', async () => {
    const { handlers } = await showing();
    service.send('020000008400');
    await vi.waitFor(() => expect(handlers.onUnavailable).toHaveBeenCalledTimes(1));
    expect(handlers.onUnavailable).toHaveBeenCalledWith(false);
    expect(await client.state()).toBe('ready');
    await showing();
  });

  it('stopping an old preview does not stop the one that replaced it', async () => {
    const first = await showing();
    const second = client.createPreview();
    const onFrame = vi.fn();
    second.start(START, { onFrame, onUnavailable: vi.fn() });
    first.source.stop();
    await client.state();
    service.send(FRAME);
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalled());
    expect(service.got).not.toContain('03');
  });

  it('gives up on a service that answers with garbage', async () => {
    service.hello = 'ffffffff00';
    expect(await client.state()).toBe('outdated');
  });

  it('gives up when the connection is accepted but nobody answers', async () => {
    service.hello = '';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const state = client.state();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await state).toBe('missing');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('服务跟着 EnsoCode 起停', () => {
    /** 服务没在运行；启动后过一会儿才听管道 */
    const installedButStopped = async (startupMs = 0) => {
      service.close();
      startService.mockImplementation(async () => {
        const next = new FakeService(service.file);
        setTimeout(() => {
          service = next;
          void next.listen();
        }, startupMs);
        return 'started';
      });
    };

    it('starts the installed service when it is not running, then connects', async () => {
      await installedButStopped(300);
      expect(await client.state()).toBe('ready');
      expect(startService).toHaveBeenCalledTimes(1);
    });

    it('does not start a service that is already there', async () => {
      expect(await client.state()).toBe('ready');
      expect(startService).not.toHaveBeenCalled();
    });

    it('reports a service this user may not start', async () => {
      service.close();
      startService.mockResolvedValue('refused');
      expect(await client.state()).toBe('refused');
    });

    it('gets through when the old service is still on its way out', async () => {
      // 第一次启动撞上正在退出的旧进程，等于没启动
      service.close();
      startService.mockResolvedValueOnce('started').mockImplementation(async () => {
        service = new FakeService(service.file);
        await service.listen();
        return 'started';
      });
      expect(await client.state()).toBe('ready');
      expect(startService).toHaveBeenCalledTimes(2);
    });

    it('comes back by itself after the connection drops, and only while wanted', async () => {
      client.keepConnected(true);
      expect(await client.state()).toBe('ready');
      const first = service.socket;
      first?.destroy();
      await vi.waitFor(() => expect(service.socket).not.toBe(first), { timeout: 5_000 });
      client.keepConnected(false);
      const last = service.socket;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(service.socket).toBe(last);
      expect(last?.destroyed).toBe(true);
    });

    it('a short drop during the lock screen picture is picked up again, without a wrong notice', async () => {
      client.keepConnected(true);
      const { handlers } = await showing();
      const pressed = client.press(A, () => true);
      service.socket?.destroy();
      expect(await pressed).toEqual({ sent: false });
      await vi.waitFor(
        () => expect(service.got.filter((m) => m === '028007b00452')).toHaveLength(2),
        { timeout: 5_000 }
      );
      service.send(FRAME);
      await vi.waitFor(() => expect(handlers.onFrame).toHaveBeenCalledTimes(2));
      expect(handlers.onFrame.mock.calls.map(([frame]) => frame.seq)).toEqual([1, 2]);
      expect(handlers.onUnavailable).not.toHaveBeenCalled();
      // 断线时的那个键没有补发
      expect(service.got.filter((m) => m.startsWith('04')).length).toBeLessThanOrEqual(1);
    });

    it('stops trying when the service dies before showing anything', async () => {
      client.keepConnected(true);
      const onUnavailable = vi.fn();
      client.createPreview().start(START, { onFrame: vi.fn(), onUnavailable });
      await vi.waitFor(() => expect(service.got).toContain('028007b00452'));
      service.socket?.destroy();
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith(false));
    });

    it('turning the switch off while the service is starting leaves nothing connected', async () => {
      await installedButStopped(300);
      client.keepConnected(true);
      await vi.waitFor(() => expect(startService).toHaveBeenCalled());
      client.keepConnected(false);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(service.socket).toBeNull();
    });
  });
});
