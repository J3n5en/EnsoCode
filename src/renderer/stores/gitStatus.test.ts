import type { GitStatusResult } from '@shared/types/git';
import { parseHTML } from 'linkedom';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginGitStatusMutation, useGitStatus, useGitStatusStore } from './gitStatus';

const status = vi.fn<(request: { conversationId: string; projectId: string }) => unknown>();

type Probe = ReturnType<typeof useGitStatus>;
const probes: Record<string, Probe> = {};

interface ProbeProps {
  name: string;
  enabled: boolean;
  conversationId?: string;
  scope?: string;
  refreshKey?: string;
}

function GitStatusProbe({
  name,
  enabled,
  conversationId = 'c1',
  scope = '/repo',
  refreshKey,
}: ProbeProps) {
  probes[name] = useGitStatus({ conversationId, projectId: 'p1', scope, enabled, refreshKey });
  return null;
}

const snapshot = (path: string): GitStatusResult => ({
  ok: true,
  prefix: '',
  branch: 'main',
  head: 'abc',
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [{ path, status: 'modified' }],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let root: Root;

async function render(...consumers: ProbeProps[]) {
  await act(async () =>
    root.render(
      createElement(
        Fragment,
        null,
        consumers.map((props) => createElement(GitStatusProbe, { key: props.name, ...props }))
      )
    )
  );
}
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}
async function focusWindow() {
  await act(async () => {
    window.dispatchEvent(new window.Event('focus'));
  });
}
async function settle(run: () => void) {
  await act(async () => run());
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(dom.document, 'visibilityState', { configurable: true, value: 'visible' });
  Object.assign(dom.document, { hasFocus: () => true });
  Object.assign(dom.window, { electronAPI: { git: { status } } });
  status.mockReset().mockResolvedValue(snapshot('a.ts'));
  for (const name of Object.keys(probes)) delete probes[name];
  root = createRoot(dom.document.getElementById('root') as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useGitStatus 同一会话共享一次读取', () => {
  it('两个消费方挂在同一会话上，每个周期只跑一次 git status，两边拿到同一份结果', async () => {
    await render({ name: 'panel', enabled: true }, { name: 'tree', enabled: true });
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith({ conversationId: 'c1', projectId: 'p1' });
    expect(probes.panel.status?.unstaged).toEqual([{ path: 'a.ts', status: 'modified' }]);
    expect(probes.tree.status).toBe(probes.panel.status);
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(2);
    await advance(5_000);
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(4);
  });

  it('不同会话各读各的', async () => {
    await render(
      { name: 'a', enabled: true, conversationId: 'c1' },
      { name: 'b', enabled: true, conversationId: 'c2' }
    );
    expect(status.mock.calls.map(([request]) => request.conversationId).sort()).toEqual([
      'c1',
      'c2',
    ]);
  });

  it('所有消费方都不可见时不读；有一个变可见立即读一次并恢复轮询', async () => {
    await render({ name: 'panel', enabled: false }, { name: 'tree', enabled: false });
    await advance(15_000);
    await focusWindow();
    expect(status).not.toHaveBeenCalled();
    expect(probes.tree.status).toBeNull();
    await render({ name: 'panel', enabled: false }, { name: 'tree', enabled: true });
    expect(status).toHaveBeenCalledTimes(1);
    expect(probes.panel.status).not.toBeNull();
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('可见 → 隐藏 → 可见：每次变可见读一次，隐藏期间一次都不读', async () => {
    await render({ name: 'tree', enabled: true });
    expect(status).toHaveBeenCalledTimes(1);
    await render({ name: 'tree', enabled: false });
    await advance(20_000);
    await focusWindow();
    expect(status).toHaveBeenCalledTimes(1);
    await render({ name: 'tree', enabled: true });
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('窗口不在前台时周期轮询不读，窗口重新聚焦时读一次', async () => {
    await render({ name: 'tree', enabled: true });
    Object.assign(document, { hasFocus: () => false });
    await advance(15_000);
    expect(status).toHaveBeenCalledTimes(1);
    await focusWindow();
    expect(status).toHaveBeenCalledTimes(2);
  });
});

describe('useGitStatus 强制刷新与 loading', () => {
  it('有读取在途时普通刷新不重复读，refresh(true) 照读', async () => {
    const pending = deferred<GitStatusResult>();
    status.mockReturnValue(pending.promise);
    await render({ name: 'panel', enabled: true });
    expect(status).toHaveBeenCalledTimes(1);
    await settle(() => probes.panel.refresh());
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(1);
    status.mockResolvedValue(snapshot('forced.ts'));
    await settle(() => probes.panel.refresh(true));
    expect(status).toHaveBeenCalledTimes(2);
    expect(probes.panel.status?.unstaged[0]?.path).toBe('forced.ts');
    // 先发的那次晚到，不能盖掉后发的结果
    await settle(() => pending.resolve(snapshot('stale.ts')));
    expect(probes.panel.status?.unstaged[0]?.path).toBe('forced.ts');
  });

  it('后台轮询不转 loading，强制刷新转 loading 直到结果回来', async () => {
    await render({ name: 'panel', enabled: true });
    expect(probes.panel.loading).toBe(false);
    const background = deferred<GitStatusResult>();
    status.mockReturnValue(background.promise);
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(2);
    expect(probes.panel.loading).toBe(false);
    await settle(() => background.resolve(snapshot('b.ts')));
    const forced = deferred<GitStatusResult>();
    status.mockReturnValue(forced.promise);
    await settle(() => probes.panel.refresh(true));
    expect(probes.panel.loading).toBe(true);
    expect(probes.panel.status?.unstaged[0]?.path).toBe('b.ts');
    await settle(() => forced.resolve(snapshot('c.ts')));
    expect(probes.panel.loading).toBe(false);
    expect(probes.panel.status?.unstaged[0]?.path).toBe('c.ts');
  });

  it('refreshKey 变了才强制读；首次渲染不额外读', async () => {
    await render({ name: 'panel', enabled: true, refreshKey: 'k1' });
    expect(status).toHaveBeenCalledTimes(1);
    await render({ name: 'panel', enabled: true, refreshKey: 'k1' });
    expect(status).toHaveBeenCalledTimes(1);
    await render({ name: 'panel', enabled: true, refreshKey: 'k2' });
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('换工作区根：旧根的数据不再返回，按新根读一次（refreshKey 同时变也只读一次）', async () => {
    await render({ name: 'panel', enabled: true, scope: '/repo', refreshKey: '0' });
    expect(probes.panel.status?.unstaged[0]?.path).toBe('a.ts');
    const next = deferred<GitStatusResult>();
    status.mockReturnValue(next.promise);
    await render({ name: 'panel', enabled: true, scope: '/worktree', refreshKey: '1' });
    expect(status).toHaveBeenCalledTimes(2);
    expect(probes.panel.status).toBeNull();
    await settle(() => next.resolve(snapshot('w.ts')));
    expect(probes.panel.status?.unstaged[0]?.path).toBe('w.ts');
  });
});

describe('useGitStatus Git 写操作期间', () => {
  it('写操作期间不读、在途结果不落地；释放后的强制刷新才读', async () => {
    await render({ name: 'panel', enabled: true });
    const inFlight = deferred<GitStatusResult>();
    status.mockReturnValue(inFlight.promise);
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(2);

    const release = beginGitStatusMutation({ conversationId: 'c1', projectId: 'p1' });
    await settle(() => inFlight.resolve(snapshot('before-commit.ts')));
    expect(probes.panel.status?.unstaged[0]?.path).toBe('a.ts');
    status.mockResolvedValue(snapshot('after-commit.ts'));
    await advance(10_000);
    await focusWindow();
    await settle(() => probes.panel.refresh(true));
    expect(status).toHaveBeenCalledTimes(2);

    release();
    release();
    await settle(() => probes.panel.refresh(true));
    expect(status).toHaveBeenCalledTimes(3);
    expect(probes.panel.status?.unstaged[0]?.path).toBe('after-commit.ts');
  });
});

describe('useGitStatus 读失败', () => {
  it('不是仓库：保留失败码，status 为空', async () => {
    status.mockResolvedValue({ ok: false, code: 'not-repo', error: 'fatal: not a git repository' });
    await render({ name: 'panel', enabled: true });
    expect(probes.panel.status).toBeNull();
    expect(probes.panel.failure).toEqual({
      code: 'not-repo',
      message: 'fatal: not a git repository',
    });
    expect(probes.panel.loading).toBe(false);
  });

  it('调用抛错变成读失败，不留未处理的 rejection', async () => {
    status.mockRejectedValue(new Error('ipc closed'));
    await render({ name: 'panel', enabled: true });
    expect(probes.panel.status).toBeNull();
    expect(probes.panel.failure).toEqual({ message: 'Could not read Git status.' });
    expect(probes.panel.loading).toBe(false);
  });

  it('没有 git 接口（如远程客户端缺桥）时同样是读失败', async () => {
    Object.assign(window, { electronAPI: {} });
    await render({ name: 'panel', enabled: true });
    expect(probes.panel.failure).toEqual({ message: 'Could not read Git status.' });
  });

  it('失败后再读成功，失败清掉', async () => {
    status.mockResolvedValueOnce({ ok: false, code: 'timeout', error: 'git timed out' });
    await render({ name: 'panel', enabled: true });
    expect(probes.panel.failure?.code).toBe('timeout');
    await advance(5_000);
    expect(probes.panel.failure).toBeNull();
    expect(probes.panel.status?.unstaged[0]?.path).toBe('a.ts');
  });
});

describe('useGitStatus 稳定失败不再周期重试', () => {
  it.each(['not-repo', 'missing-git', 'dubious-ownership'] as const)(
    '%s 之后推进 3 个周期不再读 git status',
    async (code) => {
      status.mockResolvedValue({ ok: false, code, error: code });
      await render({ name: 'tree', enabled: true });
      expect(status).toHaveBeenCalledTimes(1);
      await advance(5_000);
      await advance(5_000);
      await advance(5_000);
      expect(status).toHaveBeenCalledTimes(1);
    }
  );

  it('not-repo 之后窗口聚焦会再读，读成功后下一个周期继续读', async () => {
    status.mockResolvedValue({ ok: false, code: 'not-repo', error: 'not a repo' });
    await render({ name: 'tree', enabled: true });
    status.mockResolvedValue(snapshot('a.ts'));
    await focusWindow();
    expect(status).toHaveBeenCalledTimes(2);
    expect(probes.tree.failure).toBeNull();
    expect(probes.tree.status?.unstaged).toEqual([{ path: 'a.ts', status: 'modified' }]);
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('not-repo 之后消费方从不可见变为可见会再读，读成功后下一个周期继续读', async () => {
    status.mockResolvedValue({ ok: false, code: 'not-repo', error: 'not a repo' });
    await render({ name: 'tree', enabled: true });
    await render({ name: 'tree', enabled: false });
    status.mockResolvedValue(snapshot('ok.ts'));
    await render({ name: 'tree', enabled: true });
    expect(status).toHaveBeenCalledTimes(2);
    expect(probes.tree.failure).toBeNull();
    expect(probes.tree.status?.unstaged[0]?.path).toBe('ok.ts');
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('timeout 失败后下一个 5 秒周期仍会再读', async () => {
    status.mockResolvedValue({ ok: false, code: 'timeout', error: 'git timed out' });
    await render({ name: 'tree', enabled: true });
    expect(status).toHaveBeenCalledTimes(1);
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(2);
  });
});

describe('useGitStatus 卸载', () => {
  it('最后一个消费方卸载后停掉轮询与聚焦监听，并丢掉该会话的数据', async () => {
    await render({ name: 'panel', enabled: true }, { name: 'tree', enabled: true });
    await render({ name: 'tree', enabled: true });
    await advance(5_000);
    expect(status).toHaveBeenCalledTimes(2);
    expect(useGitStatusStore.getState().byConversation.c1).toBeDefined();
    await render();
    expect(useGitStatusStore.getState().byConversation.c1).toBeUndefined();
    await advance(10_000);
    await focusWindow();
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('卸载时在途的读取晚到，不会把数据写回 store', async () => {
    const pending = deferred<GitStatusResult>();
    status.mockReturnValue(pending.promise);
    await render({ name: 'panel', enabled: true });
    await render();
    await settle(() => pending.resolve(snapshot('late.ts')));
    expect(useGitStatusStore.getState().byConversation.c1).toBeUndefined();
  });
});
