import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPluginHost } from '../../../pluginHost/host';
import { ExtensionPluginService } from './service';

class InProcessChild extends EventEmitter {
  pid = 1;
  private handler: (m: unknown) => void = () => {};
  constructor() {
    super();
    runPluginHost({
      send: (m) => queueMicrotask(() => this.emit('message', m)),
      onMessage: (h) => (this.handler = h),
    });
    queueMicrotask(() => this.emit('spawn'));
  }
  postMessage(m: unknown) {
    queueMicrotask(() => {
      this.handler(m);
      if (typeof m === 'object' && m !== null && (m as { t?: string }).t === 'shutdown')
        this.emit('exit', 0);
    });
  }
  kill() {
    queueMicrotask(() => this.emit('exit', 0));
    return true;
  }
}

const temps: string[] = [];
const services: ExtensionPluginService[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MAIN = `export function activate(enso) {
  enso.renderer.handle('mark', async (args) => {
    await enso.session.setBadges([{ sessionId: 's1', id: 'pr', badge: { count: args.count, tone: 'success' } }]);
    await enso.session.setMetadata('s1', { pr: args.count });
    return enso.session.getMetadata('s1');
  });
  enso.renderer.handle('list', () => enso.session.listMetadata());
}
`;

function createService() {
  const root = temp('badge-service-');
  const service = new ExtensionPluginService({
    root,
    hostVersion: '0.2.12',
    hostPath: '/unused',
    env: { PATH: '/bin' },
    fork: (() => new InProcessChild()) as never,
    gate: {
      fetch: vi.fn(),
      notify: () => true,
      composer: async () => null,
      mcpTools: async () => [],
      mcpCall: async () => ({ content: '', isError: false }),
      now: () => Date.now(),
    },
  });
  services.push(service);
  return { root, service };
}

async function install(service: ExtensionPluginService) {
  const dir = temp('badge-plugin-');
  const files: Record<string, string> = {
    'enso-plugin.json': JSON.stringify({
      schemaVersion: 1,
      id: 'example.hub',
      name: 'Hub',
      version: '1.0.0',
      main: 'main.mjs',
      permissions: ['ui.view', 'session.badge', 'session.metadata'],
      contributes: {
        views: [{ id: 'panel', title: 'PR 面板', entry: 'panel.html' }],
        sessionBadges: [{ id: 'pr', title: 'PR', view: 'panel' }],
      },
    }),
    'main.mjs': MAIN,
    'panel.html': '<!doctype html><p>panel</p>',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  const preview = await service.stage({ kind: 'dir', path: dir });
  if (!preview.ok) throw new Error(preview.error);
  const committed = await service.commit(preview.preview.token);
  if (!committed.ok) throw new Error(committed.error);
  await service.setEnabled('example.hub', true);
}

const mark = (service: ExtensionPluginService, count: number) =>
  service.callUi({
    pluginId: 'example.hub',
    method: 'renderer.call',
    payload: { method: 'mark', args: { count } },
    sessionId: 's1',
    projectRoot: null,
  });

describe('会话徽标与元数据（经插件进程）', () => {
  it('main.mjs 挂徽标、存元数据；合批通知；停用清徽标、留元数据；卸载删元数据', async () => {
    const { root, service } = createService();
    await install(service);
    const changes = vi.fn();
    service.onSessionBadgesChange(changes);

    await expect(mark(service, 3)).resolves.toEqual({ pr: 3 });
    await expect(mark(service, 120)).resolves.toEqual({ pr: 120 });
    expect(service.sessionBadgeSnapshot()).toEqual({
      s1: [
        {
          pluginId: 'example.hub',
          id: 'pr',
          text: '99+',
          tone: 'success',
          tooltip: 'Hub · PR',
          viewId: 'panel',
          viewTitle: 'PR 面板',
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(changes).toHaveBeenCalledTimes(1);

    await service.setEnabled('example.hub', false);
    expect(service.sessionBadgeSnapshot()).toEqual({});
    await service.setEnabled('example.hub', true);
    expect(service.sessionBadgeSnapshot()).toEqual({});
    await expect(
      service.callUi({
        pluginId: 'example.hub',
        method: 'renderer.call',
        payload: { method: 'list', args: null },
        sessionId: null,
        projectRoot: null,
      })
    ).resolves.toEqual({ s1: { pr: 120 } });

    await mark(service, 1);
    service.forgetSession('s1');
    expect(service.sessionBadgeSnapshot()).toEqual({});
    await mark(service, 2);

    const file = join(root, 'session-metadata', 'example.hub.json');
    expect(existsSync(file)).toBe(true);
    await service.uninstall('example.hub');
    expect(existsSync(file)).toBe(false);
    expect(service.sessionBadgeSnapshot()).toEqual({});
  });
});
