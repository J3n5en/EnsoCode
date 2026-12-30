import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchMainEvent } from '../shared/types/agent';
import { IPC_CHANNELS } from '../shared/types/ipc';
import type { ElectronAPI } from './index';
import './index';

const mocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  setZoomFactor: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.exposeInMainWorld },
  ipcRenderer: {
    invoke: mocks.invoke,
    on: mocks.on,
    removeListener: mocks.removeListener,
  },
  webUtils: { getPathForFile: vi.fn() },
  webFrame: { getZoomFactor: () => 1, setZoomFactor: mocks.setZoomFactor },
}));

type DispatchApi = {
  agentDispatch: {
    onEvent(callback: (event: DispatchMainEvent) => void): () => void;
  };
};

const electronAPI = mocks.exposeInMainWorld.mock.calls[0]?.[1] as DispatchApi;

// 类型层面锁定：window 出口不再有 Enso 召唤/预填
const noSummonExports: Extract<
  keyof ElectronAPI['window'],
  'summonAgent' | 'onAgentComposerPrefill'
> extends never
  ? true
  : false = true;

const event = {
  dispatchId: '66666666-6666-4666-8666-666666666666',
  child: {
    sessionId: 'conversation-1::cw-33333333',
    generation: '22222222-2222-4222-8222-222222222222',
    parent: {
      sessionId: 'conversation-1',
      generation: '11111111-1111-4111-8111-111111111111',
    },
    instanceId: '33333333-3333-4333-8333-333333333333',
    instanceName: 'Enso 3333',
    typeKey: 'agent:enso',
    profileId: 'enso-locked-v1',
  },
  mainSeq: 1,
  phase: 'running',
} as const;

describe('秘书接管 IPC 出口', () => {
  const api = () => mocks.exposeInMainWorld.mock.calls[0]?.[1] as ElectronAPI;

  it('逐个授权通道已删除，取消接管仍然暴露', () => {
    expect(api().secretary).not.toHaveProperty('grantTakeover');
    expect(typeof api().secretary.revokeTakeover).toBe('function');
    expect(Object.values(IPC_CHANNELS)).not.toContain('secretary:takeover-grant');
  });

  it('取消接管仍走 SECRETARY_TAKEOVER_REVOKE', async () => {
    mocks.invoke.mockResolvedValueOnce({ ok: true });
    await expect(api().secretary.revokeTakeover('c1')).resolves.toEqual({ ok: true });
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.SECRETARY_TAKEOVER_REVOKE, {
      conversationId: 'c1',
    });
  });
});

describe('preload agentDispatch.onEvent', () => {
  it('git.graphHistory 走 GIT_GRAPH_HISTORY 并透传请求', async () => {
    const api = mocks.exposeInMainWorld.mock.calls[0]?.[1] as ElectronAPI;
    const request = { conversationId: 'c', projectId: 'p', skip: 0, limit: 20 };
    mocks.invoke.mockResolvedValueOnce({
      ok: true,
      entries: [],
      refs: { current: null, remote: null, base: null },
      mergeBase: null,
      hasMore: false,
    });
    await expect(api.git.graphHistory(request)).resolves.toMatchObject({ ok: true });
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.GIT_GRAPH_HISTORY, request);
  });

  it('window.openDevTools 走 WINDOW_OPEN_DEV_TOOLS，不带参数，返回结果对象', async () => {
    const api = mocks.exposeInMainWorld.mock.calls[0]?.[1] as ElectronAPI;
    const typed: () => Promise<{ ok: true } | { ok: false; error: string }> =
      api.window.openDevTools;
    mocks.invoke.mockResolvedValueOnce({ ok: true });
    await expect(typed()).resolves.toEqual({ ok: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WINDOW_OPEN_DEV_TOOLS);
  });

  it('window.resetZoom 走 WINDOW_RESET_ZOOM IPC，不调临时 webFrame.setZoomFactor', async () => {
    const api = mocks.exposeInMainWorld.mock.calls[0]?.[1] as ElectronAPI;
    mocks.invoke.mockClear();
    mocks.setZoomFactor.mockClear();
    mocks.invoke.mockResolvedValueOnce(undefined);
    await api.window.resetZoom();
    expect(mocks.invoke).toHaveBeenCalledWith(IPC_CHANNELS.WINDOW_RESET_ZOOM);
    expect(mocks.setZoomFactor).not.toHaveBeenCalled();
  });

  it('window 出口不含 summonAgent / onAgentComposerPrefill', () => {
    expect(noSummonExports).toBe(true);
    const api = mocks.exposeInMainWorld.mock.calls[0]?.[1] as ElectronAPI | undefined;
    expect(api).toBeDefined();
    const windowApi = api?.window;
    expect(windowApi).toBeDefined();
    expect(windowApi).not.toHaveProperty('summonAgent');
    expect(windowApi).not.toHaveProperty('onAgentComposerPrefill');
  });

  beforeEach(() => {
    mocks.on.mockClear();
    mocks.removeListener.mockClear();
  });

  it('独立订阅 Main dispatch event，回调前拒绝非 strict payload', () => {
    const callback = vi.fn();
    const unsubscribe = electronAPI.agentDispatch.onEvent(callback);
    const registration = mocks.on.mock.calls.find(
      ([channel]) => channel === IPC_CHANNELS.AGENT_DISPATCH_EVENT
    );
    expect(registration).toBeDefined();
    const listener = registration?.[1] as (ipcEvent: unknown, payload: unknown) => void;

    listener({}, event);
    expect(callback).toHaveBeenCalledWith(event);

    listener({}, { ...event, mainSeq: 2, workerSeq: 99 });
    listener({}, { ...event, child: { ...event.child, generation: 'stale' } });
    expect(callback).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DISPATCH_EVENT, listener);
  });
});
