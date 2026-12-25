import { describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceActivationObserver,
  type FocusDeps,
  FocusRegistry,
  FocusSession,
  MAC_WORKSPACE_DID_ACTIVATE_APP,
} from './focusSession';

function fakeDeps(overrides: Partial<FocusDeps> = {}) {
  const calls: string[] = [];
  const state = { front: 100 as number | undefined, hid: 30 as number | null };
  const deps: FocusDeps = {
    frontPid: () => state.front,
    activate: (pid, windowId) => {
      calls.push(`activate ${pid}:${windowId}`);
    },
    deactivate: (pid, windowId) => {
      calls.push(`deactivate ${pid}:${windowId}`);
    },
    setFront: (pid) => {
      calls.push(`front ${pid}`);
      state.front = pid;
      return true;
    },
    hidIdleSeconds: () => state.hid,
    sleep: async () => {},
    ...overrides,
  };
  return { deps, calls, state };
}

describe('FocusSession.enforce', () => {
  it('先激活目标窗口，已相信同一窗口时幂等', async () => {
    const { deps, calls } = fakeDeps();
    const session = new FocusSession(42, deps);
    await session.enforce(9);
    await session.enforce(9);
    expect(calls).toEqual(['activate 42:9']);
    expect(session.state()).toEqual({ believedActive: true, window: 9, reallyActive: false });
  });

  it('换窗口：先反激活旧窗口，再激活新窗口（顺序固定）', async () => {
    const { deps, calls } = fakeDeps();
    const session = new FocusSession(42, deps);
    await session.enforce(9);
    await session.enforce(10);
    expect(calls).toEqual(['activate 42:9', 'deactivate 42:9', 'activate 42:10']);
  });

  it('目标本来就是真前台且用户没在操作：不发激活包', async () => {
    const { deps, calls, state } = fakeDeps();
    state.front = 42;
    const session = new FocusSession(42, deps);
    await session.enforce(9);
    expect(calls).toEqual([]);
    expect(session.state().reallyActive).toBe(true);
  });

  it('目标是真前台且用户正在操作：拒绝后台输入', async () => {
    const { deps, state } = fakeDeps();
    state.front = 42;
    state.hid = 0.2;
    const session = new FocusSession(42, deps);
    await expect(session.enforce(9)).rejects.toMatchObject({ code: 'user-active' });
  });

  it('teardown 后不可再用；teardown 幂等且只反激活一次', async () => {
    const { deps, calls } = fakeDeps();
    const session = new FocusSession(42, deps);
    await session.enforce(9);
    session.teardown();
    session.teardown();
    expect(calls).toEqual(['activate 42:9', 'deactivate 42:9']);
    await expect(session.enforce(9)).rejects.toThrow(/closed/);
  });

  it('没激活过就 teardown 不发反激活', () => {
    const { deps, calls } = fakeDeps();
    new FocusSession(42, deps).teardown();
    expect(calls).toEqual([]);
  });
});

describe('FocusSession：目标成了真前台', () => {
  it('用户自己切到目标后，后续动作不再把前台“还”给旧 app', async () => {
    const { deps, calls, state } = fakeDeps();
    const session = new FocusSession(42, deps);
    await session.enforce(9);
    // 用户切到目标 app，之后停手超过 1s
    state.front = 42;
    await session.guard(9, async () => {});
    expect(calls).not.toContain('front 100');
    expect(session.state().believedActive).toBe(false);
  });

  it('收尾时目标已是真前台：不发反激活，免得它以为自己失去激活', async () => {
    const { deps, calls, state } = fakeDeps();
    const session = new FocusSession(42, deps);
    await session.enforce(9);
    state.front = 42;
    session.teardown();
    expect(calls).toEqual(['activate 42:9']);
  });
});

describe('FocusSession.guard（焦点窃取防护）', () => {
  it('动作期间目标抢成真前台、用户没动：还给用户原前台并在下次重新激活', async () => {
    const { deps, calls, state } = fakeDeps();
    const session = new FocusSession(42, deps);
    await session.guard(9, async () => {
      state.front = 42;
    });
    expect(calls).toEqual(['activate 42:9', 'front 100']);
    expect(state.front).toBe(100);
    expect(session.state().believedActive).toBe(false);
    await session.enforce(9);
    expect(calls.at(-1)).toBe('activate 42:9');
  });

  it('用户自己切到目标 app（刚有物理输入）：不抢回，报 user-active', async () => {
    const { deps, calls, state } = fakeDeps();
    const session = new FocusSession(42, deps);
    await expect(
      session.guard(9, async () => {
        state.front = 42;
        state.hid = 0.1;
      })
    ).rejects.toMatchObject({ code: 'user-active' });
    expect(calls).not.toContain('front 100');
  });

  it('反复被抢超过上限：报 focus-steal，不无限拉锯', async () => {
    const { deps, state } = fakeDeps();
    const session = new FocusSession(42, deps, { maxSteals: 2 });
    const steal = async () => {
      state.front = 42;
    };
    await session.guard(9, steal);
    await session.guard(9, steal);
    await expect(session.guard(9, steal)).rejects.toMatchObject({ code: 'focus-steal' });
  });

  it('用户原前台不可知（无前台进程）时不抢回', async () => {
    const { deps, calls, state } = fakeDeps();
    state.front = undefined;
    const session = new FocusSession(42, deps);
    await session.guard(9, async () => {
      state.front = 42;
    });
    expect(calls).toEqual(['activate 42:9']);
  });

  it('动作抛错时同样检查窃取并原样抛出', async () => {
    const { deps, calls, state } = fakeDeps();
    const session = new FocusSession(42, deps);
    await expect(
      session.guard(9, async () => {
        state.front = 42;
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(calls).toContain('front 100');
  });

  it('长动作期间轮询：中途被抢立刻还回', async () => {
    vi.useFakeTimers();
    try {
      const { deps, calls, state } = fakeDeps();
      const session = new FocusSession(42, deps, { pollMs: 10 });
      const run = session.guard(9, async () => {
        state.front = 42;
        await vi.advanceTimersByTimeAsync(15);
        expect(calls).toContain('front 100');
        state.front = 100;
      });
      await run;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('FocusRegistry', () => {
  it('同 pid 复用会话；空闲超时后统一 teardown', async () => {
    vi.useFakeTimers();
    try {
      const { deps, calls } = fakeDeps();
      const registry = new FocusRegistry(deps, { idleMs: 1000 });
      await registry.session(42).enforce(9);
      expect(registry.session(42)).toBe(registry.session(42));
      registry.touch(42);
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toEqual(['activate 42:9']);
      await vi.advanceTimersByTimeAsync(2);
      expect(calls).toEqual(['activate 42:9', 'deactivate 42:9']);
      expect(registry.has(42)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('动作进行中不按空闲收尾，结束后重新计时', async () => {
    vi.useFakeTimers();
    try {
      const { deps, calls } = fakeDeps();
      const registry = new FocusRegistry(deps, { idleMs: 1000, pollMs: 0 });
      let finish: () => void = () => {};
      const running = registry.session(42).guard(
        9,
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      await vi.advanceTimersByTimeAsync(3000);
      expect(registry.has(42)).toBe(true);
      expect(calls).toEqual(['activate 42:9']);
      finish();
      await running;
      registry.touch(42);
      await vi.advanceTimersByTimeAsync(1001);
      expect(registry.has(42)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('touch 续期；releaseAll 立即收尾所有会话', async () => {
    vi.useFakeTimers();
    try {
      const { deps, calls } = fakeDeps();
      const registry = new FocusRegistry(deps, { idleMs: 1000 });
      await registry.session(42).enforce(9);
      await registry.session(43).enforce(5);
      registry.touch(42);
      await vi.advanceTimersByTimeAsync(800);
      registry.touch(42);
      await vi.advanceTimersByTimeAsync(800);
      expect(calls).not.toContain('deactivate 42:9');
      registry.releaseAll();
      expect(calls).toContain('deactivate 42:9');
      expect(calls).toContain('deactivate 43:5');
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls.filter((call) => call.startsWith('deactivate'))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('反激活抛错（进程已退出）不影响其它会话收尾', async () => {
    const { deps, calls } = fakeDeps({
      deactivate: (pid, windowId) => {
        if (pid === 42) throw new Error('gone');
        calls.push(`deactivate ${pid}:${windowId}`);
      },
    });
    const registry = new FocusRegistry(deps, { idleMs: 1000 });
    await registry.session(42).enforce(9);
    await registry.session(43).enforce(5);
    registry.releaseAll();
    expect(calls).toContain('deactivate 43:5');
  });
});

describe('FocusSession 事件驱动监听与自适应退化轮询', () => {
  it('注册事件监听后即时还回前台，不启动轮询定时器，并在结束后取消订阅', async () => {
    let listener: ((pid: number | undefined) => void) | undefined;
    let unsubscribed = 0;
    let frontChecks = 0;
    const { deps, calls, state } = fakeDeps({
      frontPid: () => {
        frontChecks += 1;
        return state.front;
      },
      onFrontAppActivated: (cb) => {
        listener = cb;
        return () => {
          unsubscribed += 1;
        };
      },
    });
    const session = new FocusSession(42, deps, { pollMs: 10 });
    await session.guard(9, async () => {
      expect(session.watchMode()).toBe('event');
      const checksBefore = frontChecks;
      // 目标抢成真前台：事件回调立即还回，无须等待轮询
      state.front = 42;
      listener?.(42);
      expect(calls).toContain('front 100');
      expect(state.front).toBe(100);
      // 用户切到另一个 app（pid 200），随后目标再抢，应还回 200
      state.front = 200;
      listener?.(200);
      state.front = 42;
      listener?.(42);
      expect(calls.at(-1)).toBe('front 200');
      expect(state.front).toBe(200);
      expect(frontChecks).toBe(checksBefore);
    });
    expect(unsubscribed).toBe(1);
    expect(session.watchMode()).toBe('idle');
  });

  it('动作抛错或 teardown 时均清理事件监听', async () => {
    let unsubscribed = 0;
    const { deps } = fakeDeps({
      onFrontAppActivated: () => () => {
        unsubscribed += 1;
      },
    });
    const session = new FocusSession(42, deps);
    await expect(
      session.guard(9, async () => {
        throw new Error('action failed');
      })
    ).rejects.toThrow('action failed');
    expect(unsubscribed).toBe(1);
    expect(session.watchMode()).toBe('idle');

    let finish: () => void = () => {};
    const pending = session.guard(
      9,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    await Promise.resolve();
    session.teardown();
    expect(unsubscribed).toBe(2);
    expect(session.watchMode()).toBe('idle');
    finish();
    await pending;
  });

  it('事件订阅返回 null 或抛错时自动退回自适应轮询，安静期退避、被抢后复位', async () => {
    vi.useFakeTimers();
    try {
      let checks = 0;
      const { deps, calls, state } = fakeDeps({
        frontPid: () => {
          checks += 1;
          return state.front;
        },
        onFrontAppActivated: () => null,
      });
      const session = new FocusSession(42, deps, { pollMs: 10, maxPollMs: 80 });
      await session.guard(9, async () => {
        expect(session.watchMode()).toBe('poll');
        const startChecks = checks;
        // 退避序列：10 -> 20 -> 40 -> 80，200ms 内触发次数远少于固定 10ms 轮询（20 次）
        await vi.advanceTimersByTimeAsync(200);
        const quietTicks = checks - startChecks;
        expect(quietTicks).toBeGreaterThanOrEqual(3);
        expect(quietTicks).toBeLessThanOrEqual(6);
        // 发生窃取后立即还回并重置间隔
        state.front = 42;
        await vi.advanceTimersByTimeAsync(85);
        expect(calls).toContain('front 100');
      });
      expect(session.watchMode()).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  it('TCC / Accessibility 权限丢失时清晰上报 PermissionError', async () => {
    let trusted = false;
    const { deps, calls } = fakeDeps({
      isAccessibilityTrusted: () => trusted,
    });
    const session = new FocusSession(42, deps);
    await expect(session.enforce(9)).rejects.toMatchObject({
      code: 'permission',
      permission: 'input',
      retry: 'never',
      message: expect.stringMatching(/Accessibility permission \(TCC\)/i),
    });
    expect(calls).toEqual([]);

    // 初始授权正常，但激活中途权限被吊销
    trusted = true;
    const session2 = new FocusSession(42, {
      ...deps,
      activate: () => {
        trusted = false;
        throw new Error('SKY_CLICK_UNAVAILABLE: focus 1002');
      },
    });
    await expect(session2.enforce(9)).rejects.toMatchObject({
      code: 'permission',
      permission: 'input',
      retry: 'never',
    });

    // 动作期间权限丢失且还回失败
    trusted = true;
    let listener: ((pid: number | undefined) => void) | undefined;
    const { deps: deps3, state: state3 } = fakeDeps({
      isAccessibilityTrusted: () => trusted,
      setFront: () => false,
      onFrontAppActivated: (cb) => {
        listener = cb;
        return () => {};
      },
    });
    const session3 = new FocusSession(42, deps3);
    await expect(
      session3.guard(9, async () => {
        trusted = false;
        state3.front = 42;
        listener?.(42);
      })
    ).rejects.toMatchObject({
      code: 'permission',
      permission: 'input',
      retry: 'never',
    });
  });

  it('createWorkspaceActivationObserver 在 macOS 订阅并退订通知，非 macOS 返回 null', () => {
    const callbacks = new Map<
      number,
      (event: string, userInfo: Record<string, unknown>, object: string) => void
    >();
    let nextId = 1;
    const unsubscribed: number[] = [];
    const observer = createWorkspaceActivationObserver({
      platform: 'darwin',
      frontPid: () => 777,
      workspace: {
        subscribeWorkspaceNotification: (event, cb) => {
          expect(event).toBe(MAC_WORKSPACE_DID_ACTIVATE_APP);
          const id = nextId++;
          callbacks.set(id, cb);
          return id;
        },
        unsubscribeWorkspaceNotification: (id) => {
          unsubscribed.push(id);
          callbacks.delete(id);
        },
      },
    });
    const seen: Array<number | undefined> = [];
    const dispose = observer((pid) => seen.push(pid));
    expect(typeof dispose).toBe('function');
    callbacks.get(1)?.(MAC_WORKSPACE_DID_ACTIVATE_APP, { NSApplicationProcessIdentifier: 42 }, '');
    callbacks.get(1)?.(MAC_WORKSPACE_DID_ACTIVATE_APP, {}, '');
    expect(seen).toEqual([42, 777]);
    dispose?.();
    dispose?.();
    expect(unsubscribed).toEqual([1]);

    // Windows / 非 macOS 返回 null，不抛错
    const winObserver = createWorkspaceActivationObserver({
      platform: 'win32',
      frontPid: () => 1,
      workspace: {},
    });
    expect(winObserver(() => {})).toBeNull();
  });
});
