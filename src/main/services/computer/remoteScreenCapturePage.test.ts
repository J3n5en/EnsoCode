import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** 采集页脚本跑在真实的 vm 里，只替换 DOM 与 getUserMedia，驱动照常走 executeJavaScript */
const page = vi.hoisted(() => ({
  userData: '',
  context: null as object | null,
  opened: [] as Array<{ sourceId: string; stopped: boolean }>,
  failNext: false,
  peers: [] as Array<{ replaceTrack: () => Promise<void> }>,
}));

function openPage(file: string): void {
  const html = readFileSync(file, 'utf8');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const video = {
    readyState: 0,
    srcObject: null,
    play: async () => {},
    addEventListener: () => {},
  };
  const canvas = { getContext: () => null };
  class FakePeer {
    iceConnectionState = 'new';
    connectionState = 'new';
    sender = {
      getParameters: () => ({ encodings: [{}] }),
      setParameters: async () => {},
      replaceTrack: async () => {},
    };
    constructor() {
      page.peers.push(this.sender);
    }
    addTrack() {
      return this.sender;
    }
    createOffer = async () => ({ sdp: 'offer' });
    setLocalDescription = async () => {};
    close() {}
  }
  const context = {
    document: {
      title: '',
      getElementById: (id: string) => (id === 'v' ? video : canvas),
    },
    navigator: {
      mediaDevices: {
        getUserMedia: async (req: { video: { mandatory: { chromeMediaSourceId: string } } }) => {
          if (page.failNext) {
            page.failNext = false;
            throw new Error('source gone');
          }
          const entry = { sourceId: req.video.mandatory.chromeMediaSourceId, stopped: false };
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
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
  };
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

  it('reopens the stream when the same resolution is retried after a failure', async () => {
    const driver = await started();
    const next = { ...OPTS, maxWidth: 2560, maxHeight: 1600 };
    page.failNext = true;
    await expect(driver.updateOptions(next)).rejects.toThrow('source gone');
    await driver.updateOptions(next);
    expect(page.opened).toHaveLength(2);
    expect(live()).toHaveLength(1);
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
    const update = driver.updateOptions({ ...OPTS, maxWidth: 2560, maxHeight: 1600 });
    await vi.waitFor(() => expect(replacing).toBe(true));
    driver.stop();
    finishReplace();
    await expect(update).rejects.toThrow('stale-session');
    expect(live()).toEqual([]);
  });
});
