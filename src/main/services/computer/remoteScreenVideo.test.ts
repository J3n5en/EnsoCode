import os from 'node:os';
import path from 'node:path';
import type { RemoteScreenEvent, RemoteScreenSignalToHost } from '@shared/computer/remoteScreen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBackend } from './backend';
import { createMdnsCandidateResolver } from './mdnsCandidate';
import type { CaptureDriver, CaptureDriverCallbacks } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';

const NAME = '0f8fad5b-d9cb-469f-a165-70867728950e.local';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7.local';
const host = (address: string) =>
  `candidate:1 1 udp 2113937151 ${address} 54321 typ host ufrag Zx9q`;
const SRFLX = 'candidate:2 1 udp 1677729535 203.0.113.7 4242 typ srflx raddr 0.0.0.0 rport 0';

type Signal = RemoteScreenSignalToHost extends infer S
  ? S extends { sessionId: string }
    ? Omit<S, 'sessionId'>
    : never
  : never;

async function setup(lookup?: (name: string) => Promise<string[]>) {
  let callbacks: CaptureDriverCallbacks | undefined;
  const added: string[] = [];
  let attempt = 0;
  const driver: CaptureDriver = {
    start: async () => {},
    switchSource: async () => {},
    updateOptions: async () => {},
    ack: () => {},
    nudge: async () => {},
    requestWebRtcOffer: async (_id, _servers, _low, n) => {
      attempt = n ?? 0;
    },
    setWebRtcAnswer: async () => {},
    addWebRtcIce: async (_id, candidate) => {
      added.push(candidate);
    },
    confirmWebRtcVideo: () => {},
    downgradeWebRtc: () => {},
    stop: () => {},
    dispose: () => {},
  };
  const backend = {
    capabilities: async () => ({ platform: 'win32', capture: true, input: true }),
    displays: async () => [{ id: '1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 }],
    windows: async () => [],
  } as unknown as DesktopBackend;
  const events: RemoteScreenEvent[] = [];
  const controller = new RemoteScreenController({
    isEnabled: () => true,
    getBackend: () => backend,
    acquireForegroundLease: async () => {},
    releaseForegroundLease: () => {},
    checkCapturePermission: async () => true,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async () => 'screen:1:0',
    createCaptureDriver: (cb) => {
      callbacks = cb;
      return driver;
    },
    banner: {
      show: async () => {},
      hide: () => {},
      setIgnoreMouseEvents: () => {},
      dispose: () => {},
      bounds: () => null,
    },
    idleTimeoutMs: 0,
    windowFitLedgerPath: () => path.join(os.tmpdir(), 'remote-screen-video-test', 'ledger.json'),
    displayWorkArea: () => null,
    ...(lookup
      ? {
          resolveMdnsCandidate: createMdnsCandidateResolver({
            platform: 'win32',
            lookup,
            localCidrs: () => ['192.168.1.5/24'],
          }),
        }
      : {}),
  });
  const open = async () => {
    const started = await controller.start(
      1,
      {
        sourceId: 'primary',
        maxWidth: 1280,
        maxHeight: 800,
        fps: 8,
        quality: 68,
        preferWebRtc: true,
      },
      { sendFrame: () => {}, sendEvent: (event) => events.push(event) }
    );
    if (!started.ok) throw new Error(started.error);
    return started.sessionId;
  };
  let sessionId = await open();
  const phone = (signal: Signal) =>
    controller.signal(1, { ...signal, sessionId } as RemoteScreenSignalToHost);
  const page = (signal: object) =>
    callbacks?.onSignal({ attempt, sessionId, ...signal } as Parameters<
      CaptureDriverCallbacks['onSignal']
    >[0]);
  return {
    added,
    events,
    phone,
    page,
    ice: (candidate: string) => phone({ kind: 'ice', candidate, sdpMid: '0', sdpMLineIndex: 0 }),
    stop: () => controller.stop(1, sessionId),
    lock: (locked: boolean) => controller.onScreenLockChanged(locked),
    reopen: async () => {
      sessionId = await open();
    },
    attempt: () => attempt,
  };
}

let logged: string[] = [];
const lines = () => logged.filter((line) => line.startsWith('[remote-screen] video'));

beforeEach(() => {
  vi.useFakeTimers();
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((line) => {
    logged.push(String(line));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('phone candidates on their way to the video connection', () => {
  it('goes in with the address the system found, and holds nothing else up', async () => {
    let answer = (_: string[]) => {};
    const h = await setup(() => new Promise((resolve) => (answer = resolve)));
    await h.phone({ kind: 'request-offer' });
    await h.phone({ kind: 'answer', sdp: 'v=0' });
    await h.ice(host(NAME));
    await h.ice(SRFLX);
    expect(h.added).toEqual([SRFLX]);
    answer(['192.168.1.20']);
    await settle();
    expect(h.added).toEqual([SRFLX, host('192.168.1.20')]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.added).toHaveLength(2);
  });

  it('hands over the original, once, when the system fails or is slow', async () => {
    const failing = await setup(async () => {
      throw new Error('ENOTFOUND');
    });
    await failing.phone({ kind: 'request-offer' });
    await failing.ice(host(NAME));
    await settle();
    expect(failing.added).toEqual([host(NAME)]);

    let answer = (_: string[]) => {};
    const slow = await setup(() => new Promise((resolve) => (answer = resolve)));
    await slow.phone({ kind: 'request-offer' });
    await slow.ice(host(NAME));
    await vi.advanceTimersByTimeAsync(3_000);
    answer(['192.168.1.20']);
    await settle();
    expect(slow.added).toEqual([host(NAME)]);
  });

  it('sends end-of-candidates after the candidates still being looked up', async () => {
    let answer = (_: string[]) => {};
    const h = await setup(() => new Promise((resolve) => (answer = resolve)));
    await h.phone({ kind: 'request-offer' });
    await h.ice(host(NAME));
    await h.ice('');
    await settle();
    expect(h.added).toEqual([]);
    answer(['192.168.1.20']);
    await settle();
    expect(h.added).toEqual([host('192.168.1.20'), '']);
  });

  it('drops an answer that arrives after its attempt or session is over', async () => {
    const answers: Array<(a: string[]) => void> = [];
    const h = await setup(() => new Promise((resolve) => answers.push(resolve)));
    const finish = async () => {
      answers.shift()?.(['192.168.1.20']);
      await settle();
    };
    await h.phone({ kind: 'request-offer' });
    await h.ice(host(NAME));
    await h.phone({ kind: 'request-offer' });
    await finish();
    expect(h.added).toEqual([]);

    await h.ice(host(OTHER));
    h.stop();
    await h.reopen();
    await h.phone({ kind: 'request-offer' });
    await finish();
    expect(h.added).toEqual([]);
  });

  it('passes everything through untouched and in order without a resolver', async () => {
    const h = await setup();
    await h.phone({ kind: 'request-offer' });
    const all = [host(NAME), SRFLX, host(OTHER), ''];
    for (const candidate of all) await h.ice(candidate);
    expect(h.added).toEqual(all);
  });
});

describe('video log', () => {
  it('says why the picture stayed on JPEG, without any address', async () => {
    const h = await setup(async (name) => {
      if (name === NAME) return ['192.168.1.20'];
      throw new Error('ENOTFOUND');
    });
    await h.phone({ kind: 'request-offer' });
    h.page({ kind: 'webrtc-offer', sdp: 'v=0 secret-sdp' });
    h.page({ kind: 'webrtc-ice', candidate: host('192.168.1.5'), sdpMid: '0', sdpMLineIndex: 0 });
    h.page({ kind: 'webrtc-ice', candidate: host('2408::5'), sdpMid: '0', sdpMLineIndex: 0 });
    await h.phone({ kind: 'answer', sdp: 'v=0 secret-sdp' });
    await h.ice(host(NAME));
    await h.ice(host(OTHER));
    await h.ice(SRFLX);
    h.page({ kind: 'webrtc-state', ice: 'checking' });
    await vi.advanceTimersByTimeAsync(8_000);
    await h.phone({ kind: 'downgrade', reason: 'connect-timeout ice-checking play-blocked' });
    // The page answers our own downgrade
    h.page({ kind: 'webrtc-downgrade', reason: 'connect-timeout' });

    expect(lines()).toHaveLength(1);
    const [line] = lines();
    for (const part of [
      'attempt=1',
      'result=failed',
      'by=phone',
      'reason=connect-timeout',
      'phone=ice-checking,play-blocked',
      'step=ice',
      'ice=checking',
      'elapsedMs=8000',
      'local=host/v4:1,host/v6:1',
      'remote=mdns:2,srflx/v4:1',
      'mdns=resolved:1,failed:1',
      'firstFrame=no',
    ]) {
      expect(line).toContain(part);
    }
    for (const secret of ['192.168', '203.0.113', '2408', '.local', NAME, 'secret-sdp', 'Zx9q']) {
      expect(line).not.toContain(secret);
    }
  });

  it('tells apart where an attempt got stuck, and counts the retries', async () => {
    const h = await setup();
    const fail = () => h.phone({ kind: 'downgrade', reason: 'connect-timeout' });
    await h.phone({ kind: 'request-offer' });
    await fail();
    await h.phone({ kind: 'request-offer' });
    h.page({ kind: 'webrtc-offer', sdp: 'v=0' });
    await fail();
    await h.phone({ kind: 'request-offer' });
    h.page({ kind: 'webrtc-offer', sdp: 'v=0' });
    await h.phone({ kind: 'answer', sdp: 'v=0' });
    h.page({ kind: 'webrtc-state', ice: 'connected' });
    await fail();
    expect(lines()).toEqual([
      expect.stringMatching(/attempt=1 .*step=offer /),
      expect.stringMatching(/attempt=2 .*step=answer /),
      expect.stringMatching(/attempt=3 .*step=first-frame /),
    ]);
    expect(lines()[0]).toContain('mdns=off');
  });

  it('records the first frame with its route, then a later drop', async () => {
    const h = await setup();
    await h.phone({ kind: 'request-offer' });
    h.page({ kind: 'webrtc-state', ice: 'connected' });
    await h.phone({ kind: 'video-playing' });
    h.page({ kind: 'webrtc-path', path: { local: 'host/v4', remote: 'prflx/v4', codec: 'VP8' } });
    expect(lines()).toEqual([expect.stringContaining('result=playing')]);
    expect(lines()[0]).toMatch(/firstFrame=yes via=host\/v4>prflx\/v4 codec=VP8/);

    h.page({ kind: 'webrtc-state', ice: 'failed' });
    h.page({ kind: 'webrtc-downgrade', reason: 'ice-failed' });
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatch(/result=dropped by=computer reason=ice-failed .*ice=failed/);
    expect(h.events.at(-1)).toMatchObject({ kind: 'webrtc-downgrade', reason: 'ice-failed' });
  });

  it('does not blame a new attempt for the end of the previous one', async () => {
    const h = await setup();
    await h.phone({ kind: 'request-offer' });
    await h.phone({ kind: 'downgrade', reason: 'network-changed' });
    const old = h.attempt();
    await h.phone({ kind: 'request-offer' });
    h.page({ kind: 'webrtc-downgrade', reason: 'network-changed', attempt: old });
    expect(lines()).toHaveLength(1);
    await h.phone({ kind: 'downgrade', reason: 'ice-failed' });
    expect(lines()[1]).toMatch(/attempt=2 .*reason=ice-failed/);
  });

  it('records a phone that cannot do video, and a session that ends mid-attempt', async () => {
    const h = await setup();
    await h.phone({ kind: 'downgrade', reason: 'no-webrtc' });
    expect(lines()).toEqual([expect.stringMatching(/attempt=0 .*reason=no-webrtc/)]);
    await h.phone({ kind: 'request-offer' });
    h.stop();
    expect(lines()[1]).toMatch(/attempt=1 result=stopped/);
  });

  describe('while the computer is locked', () => {
    it('does not call a playing video or an unfinished attempt a failure', async () => {
      const playing = await setup();
      await playing.phone({ kind: 'request-offer' });
      await playing.phone({ kind: 'video-playing' });
      playing.page({ kind: 'webrtc-path', path: { codec: 'VP8' } });
      playing.lock(true);
      // 手机还没收到锁屏通知，先发现连接断了
      await playing.phone({ kind: 'downgrade', reason: 'ice-failed' });
      expect(lines()).toEqual([expect.stringContaining('attempt=1 result=playing')]);

      logged = [];
      const connecting = await setup();
      await connecting.phone({ kind: 'request-offer' });
      connecting.lock(true);
      await connecting.phone({ kind: 'downgrade', reason: 'connect-timeout' });
      expect(lines()).toEqual([
        expect.stringMatching(/attempt=1 result=stopped reason=screen-locked/),
      ]);
    });

    it('does not count what the phone sent before it heard about the lock', async () => {
      const h = await setup();
      h.lock(true);
      await h.phone({ kind: 'downgrade', reason: 'no-webrtc' });
      await h.phone({ kind: 'request-offer' });
      expect(h.attempt()).toBe(0);
      h.lock(false);
      await settle();
      expect(lines()).toEqual([]);
      await h.phone({ kind: 'request-offer' });
      await h.phone({ kind: 'video-playing' });
      h.page({ kind: 'webrtc-path' });
      expect(lines()).toEqual([expect.stringContaining('attempt=1 result=playing')]);
    });

    it('numbers the video reopened after unlock as the next attempt and records its own result', async () => {
      const h = await setup();
      await h.phone({ kind: 'request-offer' });
      await h.phone({ kind: 'video-playing' });
      h.page({ kind: 'webrtc-path' });
      h.lock(true);
      h.lock(false);
      await settle();
      await h.phone({ kind: 'request-offer' });
      expect(h.attempt()).toBe(2);
      await h.phone({ kind: 'downgrade', reason: 'connect-timeout no-offer' });
      expect(lines()).toEqual([
        expect.stringContaining('attempt=1 result=playing'),
        expect.stringMatching(/attempt=2 result=failed by=phone reason=connect-timeout/),
      ]);
    });

    it('does not pass the closed connection on to the phone', async () => {
      const h = await setup();
      await h.phone({ kind: 'request-offer' });
      h.lock(true);
      h.page({ kind: 'webrtc-offer', sdp: 'v=0' });
      h.page({ kind: 'webrtc-ice', candidate: SRFLX, sdpMid: '0', sdpMLineIndex: 0 });
      expect(h.events.filter((event) => event.kind.startsWith('webrtc'))).toEqual([]);
    });
  });

  it('never repeats free text from the other side', async () => {
    const h = await setup();
    for (const reason of ['192.168.1.20', NAME, 'a=candidate:1 1 udp', 'x\n[pair] forged']) {
      await h.phone({ kind: 'request-offer' });
      await h.phone({ kind: 'downgrade', reason });
    }
    const all = lines().join('|');
    expect(lines()).toHaveLength(4);
    expect(all).toContain('reason=other');
    for (const text of ['192.168', '.local', 'candidate', 'forged', '\n']) {
      expect(all).not.toContain(text);
    }
  });

  it('writes a bounded number of lines, and says how many it left out', async () => {
    const h = await setup();
    const spam = async (times: number) => {
      for (let n = 0; n < times; n++) {
        await h.phone({ kind: 'request-offer' });
        await h.phone({ kind: 'downgrade', reason: 'ice-failed' });
      }
    };
    await spam(1_000);
    const written = lines().length;
    expect(written).toBeLessThanOrEqual(30);
    await vi.advanceTimersByTimeAsync(600_000);
    await spam(1);
    expect(lines()).toHaveLength(written + 1);
    expect(lines().at(-1)).toContain(`skipped=${1_000 - written}`);
  });
});
