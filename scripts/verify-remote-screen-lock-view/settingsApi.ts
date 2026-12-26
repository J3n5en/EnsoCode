// 设置 store 一加载就会用到 electronAPI，所以要最先导入这个文件。
const pairStatus = {
  relayUrl: 'https://relay.example.com',
  allowSelfSigned: false,
  pairing: false,
  devices: [],
  secureStorage: true,
};
const off = () => () => {};
(window as unknown as { electronAPI: unknown }).electronAPI = {
  env: { platform: 'darwin' },
  settings: { read: async () => null, writeKey: async () => true, onChanged: off },
  sourceAuthority: { read: async () => ({ projects: [], conversations: [] }), onChanged: off },
  pair: { status: async () => pairStatus, onStatusChanged: off },
  computer: {
    capabilities: async () => ({
      ok: true,
      capabilities: {
        platform: 'darwin',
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
