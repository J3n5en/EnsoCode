// 设置 store 一加载就会用到 electronAPI，所以要最先导入这个文件。
const pairStatus = {
  relayUrl: 'https://relay.example.com',
  allowSelfSigned: false,
  pairing: false,
  devices: [],
  secureStorage: true,
};
const off = () => () => {};
const mode = new URLSearchParams(location.search).get('settings') ?? '';
const platform = mode.startsWith('windows') ? 'win32' : 'darwin';
const setup = window as unknown as { __setupResult?: string };
let installed = mode.endsWith('outdated') ? 'outdated' : 'missing';
(window as unknown as { electronAPI: unknown }).electronAPI = {
  env: { platform },
  remoteScreen: {
    lockServiceStatus: async () => installed,
    changeLockService: async (on: boolean) => {
      if (setup.__setupResult === 'cancelled') return { ok: false, reason: 'cancelled' };
      installed = on ? 'ready' : 'missing';
      return { ok: true };
    },
  },
  settings: { read: async () => null, writeKey: async () => true, onChanged: off },
  sourceAuthority: { read: async () => ({ projects: [], conversations: [] }), onChanged: off },
  pair: { status: async () => pairStatus, onStatusChanged: off },
  computer: {
    capabilities: async () => ({
      ok: true,
      capabilities: {
        platform,
        capturePermission: 'granted',
        axPermission: 'granted',
      },
    }),
  },
  nodes: {
    onStatusChanged: off,
    onActiveChanged: off,
    onPairRequested: off,
    list: async () => ({ nodes: [], secureStorage: true }),
    active: async () => 'local',
  },
};
