// verify-remote-screen-lock.mjs 的手机端：挂真实 ScreenLiveView，指令经 IPC 送到电脑端。
import { createRoot, type Root } from 'react-dom/client';
import { ScreenLiveView } from '@/components/remoteScreen/ScreenLiveView';
import { markTouchGuideSeen } from '@/components/remoteScreen/touchGuideSeen';

type Ipc = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, value: never) => void): void;
};
const { ipcRenderer } = (
  window as unknown as { require(name: string): { ipcRenderer: Ipc } }
).require('electron');

for (const mode of ['touch', 'trackpad', 'pointer'] as const) markTouchGuideSeen(mode);

const listen = (channel: string) => {
  let current: ((value: never) => void) | null = null;
  ipcRenderer.on(channel, (_event, value) => current?.(value));
  return (cb: (value: never) => void) => {
    current = cb;
    return () => {
      current = null;
    };
  };
};
const methods = ['listSources', 'start', 'stop', 'updateOptions', 'nudge', 'ack', 'signal'];
const api = {
  ...Object.fromEntries(
    [...methods, 'input'].map((name) => [
      name,
      (...args: unknown[]) => ipcRenderer.invoke('screen', name, args),
    ])
  ),
  listApps: async () => ({ ok: true, apps: [] }),
  onFrame: listen('screen-frame'),
  onEvent: listen('screen-event'),
};
(window as unknown as { electronAPI: unknown }).electronAPI = {
  env: { platform: 'darwin' },
  remoteScreen: api,
};
const RealPeer = window.RTCPeerConnection;
window.RTCPeerConnection = function Peer(config: RTCConfiguration) {
  return new RealPeer({ ...config, iceServers: [] });
} as unknown as typeof RTCPeerConnection;

let root: Root | null = null;
const find = (name: string) => document.querySelector<HTMLElement>(`[data-enso="${name}"]`);
(window as unknown as { phone: unknown }).phone = {
  enter() {
    root = createRoot(document.getElementById('root') as HTMLElement);
    root.render(
      <ScreenLiveView
        minimized={false}
        onMinimize={() => {}}
        onExpand={() => {}}
        onClose={() => {
          root?.unmount();
          root = null;
        }}
      />
    );
  },
  click: (name: string) => find(name)?.click(),
  tap() {
    const surface = find('screen-surface') as HTMLElement;
    const box = surface.getBoundingClientRect();
    for (const type of ['pointerdown', 'pointerup']) {
      surface.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: box.left + box.width / 2,
          clientY: box.top + box.height / 2,
        })
      );
    }
  },
  state() {
    const video = find('screen-video-layer') as HTMLVideoElement | null;
    return {
      mode: find('remote-screen-live')?.getAttribute('data-mode') ?? null,
      hint: find('screen-locked-hint')?.textContent ?? null,
      freeze: find('screen-freeze-banner') !== null,
      videoFrames: video?.getVideoPlaybackQuality().totalVideoFrames ?? 0,
      text: document.body.innerText,
    };
  },
};
