import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** 采集页脚本跑在真实的 vm 里，只替换 DOM 与 getUserMedia，驱动照常走 executeJavaScript */
const page = vi.hoisted(() => ({
  userData: '',
  context: null as object | null,
  opened: [] as Array<{ sourceId: string; stopped: boolean; device: Size }>,
  failNext: false,
  peers: [] as Array<{ replaceTrack: () => Promise<void>; params: SenderParams }>,
  sourceSize: { width: 1014, height: 1486 },
  targetBitrate: 5_000_000,
  answer: '',
  pulse: () => {},
  timeouts: new Map<number, () => void>(),
}));

interface Size {
  width: number;
  height: number;
}
interface SenderParams {
  encodings: Array<{
    maxBitrate?: number;
    maxFramerate?: number;
    scaleResolutionDownTo?: { maxWidth: number; maxHeight: number };
  }>;
  degradationPreference?: string;
}

function fitInto(size: Size, box: Size): Size {
  const scale = Math.min(1, box.width / size.width, box.height / size.height);
  return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
}

/** 采集设备实际给出的画面 */
function capturedSize(): Size {
  const current = page.opened.filter((s) => !s.stopped).at(-1);
  if (!current) throw new Error('nothing is being captured');
  return fitInto(page.sourceSize, current.device);
}

/** 手机收到的画面：采集之后再按发送参数缩，长短边跟着画面朝向走 */
function sentSize(): Size {
  const captured = capturedSize();
  const box = page.peers.at(-1)?.params.encodings[0]?.scaleResolutionDownTo;
  if (!box) return captured;
  const long = Math.max(box.maxWidth, box.maxHeight);
  const short = Math.min(box.maxWidth, box.maxHeight);
  return fitInto(
    captured,
    captured.width >= captured.height
      ? { width: long, height: short }
      : { width: short, height: long }
  );
}

function openPage(file: string): void {
  const html = readFileSync(file, 'utf8');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const video = {
    get readyState() {
      return page.opened.some((s) => !s.stopped) ? 2 : 0;
    },
    get videoWidth() {
      return capturedSize().width;
    },
    get videoHeight() {
      return capturedSize().height;
    },
    srcObject: null,
    play: async () => {},
    addEventListener: () => {},
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => {} }),
    toDataURL: () => 'data:image/jpeg;base64,AAAA',
  };
  class FakePeer {
    iceConnectionState = 'new';
    connectionState = 'new';
    sender = {
      params: { encodings: [{}] } as SenderParams,
      getParameters: () => structuredClone(this.sender.params),
      setParameters: async (params: SenderParams) => {
        this.sender.params = structuredClone(params);
      },
      replaceTrack: async () => {},
      getStats: async () => {
        const { width, height } = sentSize();
        const { targetBitrate } = page;
        return [{ type: 'outbound-rtp', targetBitrate, frameWidth: width, frameHeight: height }];
      },
    };
    constructor() {
      page.peers.push(this.sender);
    }
    addTrack() {
      return this.sender;
    }
    createOffer = async () => ({ sdp: 'offer' });
    setLocalDescription = async () => {};
    oniceconnectionstatechange: (() => void) | null = null;
    setRemoteDescription = async (desc: { sdp: string }) => {
      page.answer = desc.sdp;
      this.iceConnectionState = 'connected';
      this.oniceconnectionstatechange?.();
    };
    close() {}
  }
  const context = {
    document: {
      title: '',
      getElementById: (id: string) => (id === 'v' ? video : canvas),
    },
    navigator: {
      mediaDevices: {
        getUserMedia: async (req: {
          video: {
            mandatory: { chromeMediaSourceId: string; maxWidth: number; maxHeight: number };
          };
        }) => {
          if (page.failNext) {
            page.failNext = false;
            throw new Error('source gone');
          }
          const wanted = req.video.mandatory;
          const sourceId = wanted.chromeMediaSourceId;
          // Chromium：同一个源还开着时，新流共用已打开的设备，新上限不起作用
          const shared = page.opened.find((s) => !s.stopped && s.sourceId === sourceId);
          const entry = {
            sourceId,
            stopped: false,
            device: shared?.device ?? { width: wanted.maxWidth, height: wanted.maxHeight },
          };
          page.opened.push(entry);
          const track = {
            readyState: 'live',
            addEventListener: () => {},
            stop: () => {
              entry.stopped = true;
            },
          };
          return { getTracks: () => [track], getVideoTracks: () => [track] };
        },
      },
    },
    RTCPeerConnection: FakePeer,
    setInterval: (fn: () => void, ms: number) => {
      if (ms === 1500) page.pulse = fn;
      return 1;
    },
    clearInterval: () => {},
    setTimeout: (fn: () => void) => {
      const id = page.timeouts.size + 1;
      page.timeouts.set(id, fn);
      return id;
    },
    clearTimeout: (id: number) => page.timeouts.set(id, () => {}),
  };
  page.timeouts.clear();
  page.context = vm.createContext(Object.assign(context, { window: context }));
  vm.runInContext(script, page.context);
}

vi.mock('electron', () => {
  class FakeWindow {
    private onLoad: (() => void) | null = null;
    webContents = {
      setWindowOpenHandler: () => {},
      on: () => {},
      once: (event: string, fn: () => void) => {
        if (event === 'did-finish-load') this.onLoad = fn;
      },
      executeJavaScript: async (script: string) =>
        vm.runInContext(script, page.context as vm.Context),
    };
    isDestroyed = () => false;
    destroy = () => {};
    loadFile = async (file: string) => {
      openPage(file);
      this.onLoad?.();
    };
  }
  return {
    app: { getPath: () => page.userData },
    BrowserWindow: FakeWindow,
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
      }),
    },
  };
});

import { createElectronCaptureDriver } from './remoteScreenCapture';

const OPTS = { maxWidth: 1920, maxHeight: 1200, fps: 15, quality: 82 };
const live = () => page.opened.filter((s) => !s.stopped).map((s) => s.sourceId);

describe('remote screen capture page', () => {
  beforeEach(() => {
    page.userData ||= mkdtempSync(path.join(tmpdir(), 'enso-capture-page-'));
    page.opened = [];
    page.peers = [];
    page.failNext = false;
    page.sourceSize = { width: 1014, height: 1486 };
  });
  afterAll(() => rmSync(page.userData, { recursive: true, force: true }));

  async function started() {
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    await driver.start({ sessionId: 's1', mediaSourceId: 'screen:1', ...OPTS });
    expect(live()).toEqual(['screen:1']);
    return driver;
  }

  it('stays on the current source when a switch failed and the resolution then changes', async () => {
    const driver = await started();
    page.failNext = true;
    await expect(driver.switchSource('window:9', 1920, 1200)).rejects.toThrow('source gone');
    await driver.updateOptions({ ...OPTS, maxWidth: 2560, maxHeight: 1600 });
    expect(live()).toEqual(['screen:1']);
  });

  it('sends more pixels once the viewer asks for a larger picture of the same source', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.updateOptions({ ...OPTS, maxWidth: 1328, maxHeight: 864 });
    await driver.switchSource('window:9', 1328, 864);
    await driver.updateOptions({ ...OPTS, maxWidth: 1328, maxHeight: 1936 });
    expect(sentSize()).toEqual({ width: 1014, height: 1486 });
    await driver.updateOptions({ ...OPTS, maxWidth: 640, maxHeight: 944 });
    expect(sentSize().height).toBe(938);
    expect(sentSize().width).toBe(640);
  });

  it('holds a portrait picture to the long side of the quality, not its landscape height', async () => {
    page.sourceSize = { width: 2160, height: 3840 };
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    const uhd = { ...OPTS, maxWidth: 3840, maxHeight: 2160 };
    await driver.start({ sessionId: 's1', mediaSourceId: 'window:9', ...uhd });
    const jpeg = vm.runInContext('window.__drain()', page.context as vm.Context).frame;
    expect({ width: jpeg.width, height: jpeg.height }).toEqual({ width: 2160, height: 3840 });
    await driver.requestWebRtcOffer('s1');
    expect(sentSize()).toEqual({ width: 2160, height: 3840 });
  });

  it('trades frame rate for clarity on a slow link, and gives it back when the link recovers', async () => {
    page.sourceSize = { width: 1014, height: 1486 };
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.updateOptions({ ...OPTS, fps: 30, maxWidth: 1328, maxHeight: 1936 });
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:96 VP8/90000\r\n');
    expect(page.answer).toBe('a=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-start-bitrate=2000\r\n');
    const framerateAt = async (kbps: number) => {
      page.targetBitrate = kbps * 1000;
      page.pulse();
      await new Promise((resolve) => setTimeout(resolve, 5));
      return page.peers[0].params.encodings[0].maxFramerate;
    };
    expect(await framerateAt(500)).toBe(30);
    expect(await framerateAt(500)).toBe(5);
    expect(sentSize()).toEqual({ width: 1014, height: 1486 });
    expect(await framerateAt(700)).toBe(5);
    expect(await framerateAt(2000)).toBe(30);

    // A 4K stream still ramping up on a good link is not a slow link
    page.sourceSize = { width: 3840, height: 2160 };
    await driver.updateOptions({ ...OPTS, fps: 30, maxWidth: 3840, maxHeight: 2160 });
    expect(await framerateAt(2500)).toBe(30);
    expect(await framerateAt(2500)).toBe(30);
  });

  it('keeps sending pictures until the viewer has seen the first video frame', async () => {
    const driver = await started();
    const drain = () => vm.runInContext('window.__drain()', page.context as vm.Context);
    const sendsPicture = async () => {
      drain();
      await driver.nudge('s1');
      return drain().frame !== null;
    };
    const connect = async () => {
      await driver.requestWebRtcOffer('s1');
      await driver.setWebRtcAnswer('s1', 'answer');
    };
    const pulseMode = () => {
      drain();
      page.pulse();
      return drain().signals.find((s: { kind: string }) => s.kind === 'pulse').mode;
    };

    await connect();
    expect(await sendsPicture()).toBe(true);
    expect(pulseMode()).toBe('jpeg');
    driver.confirmWebRtcVideo('old-session');
    expect(await sendsPicture()).toBe(true);
    driver.confirmWebRtcVideo('s1');
    expect(await sendsPicture()).toBe(false);
    expect(pulseMode()).toBe('webrtc');

    // A new attempt must not inherit the confirmation of the previous one
    await connect();
    expect(await sendsPicture()).toBe(true);
    driver.downgradeWebRtc('s1', 'connect-timeout');
    expect(await sendsPicture()).toBe(true);
  });

  it('stops the pictures on its own when a connected viewer never confirms', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'answer');
    for (const fire of page.timeouts.values()) fire();
    vm.runInContext('window.__drain()', page.context as vm.Context);
    await driver.nudge('s1');
    expect(vm.runInContext('window.__drain()', page.context as vm.Context).frame).toBeNull();
  });

  it('keeps the resolution when bandwidth is short, and budgets bitrate by pixels', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    const bitrate = async (maxWidth: number, maxHeight: number) => {
      await driver.updateOptions({ ...OPTS, maxWidth, maxHeight });
      return page.peers[0].params.encodings[0].maxBitrate;
    };
    expect(await bitrate(1280, 800)).toBe(2_500_000);
    expect(await bitrate(1920, 1200)).toBe(5_000_000);
    expect(await bitrate(2560, 1600)).toBe(8_000_000);
    expect(await bitrate(3840, 2160)).toBe(12_000_000);
    expect(await bitrate(1328, 1936)).toBe(5_000_000);
    expect(page.peers[0].params.degradationPreference).toBe('maintain-resolution');
  });

  it('leaves no capture running when the session stops while the WebRTC track is being replaced', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    let finishReplace = () => {};
    let replacing = false;
    page.peers[0].replaceTrack = () => {
      replacing = true;
      return new Promise<void>((resolve) => {
        finishReplace = resolve;
      });
    };
    const update = driver.switchSource('window:9', 1920, 1200);
    await vi.waitFor(() => expect(replacing).toBe(true));
    driver.stop();
    finishReplace();
    await expect(update).rejects.toThrow('stale-session');
    expect(live()).toEqual([]);
  });
});
