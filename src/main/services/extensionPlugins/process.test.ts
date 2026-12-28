import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { MainToPluginHost } from '@shared/extensionPlugins/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginProcess, type PluginProcessDeps } from './process';

class FakeChild extends EventEmitter {
  pid = 1;
  inbox: MainToPluginHost[] = [];
  killed = false;
  postMessage(message: MainToPluginHost) {
    this.inbox.push(message);
  }
  kill() {
    this.killed = true;
    queueMicrotask(() => this.emit('exit', 0));
    return true;
  }
  reply(message: unknown) {
    this.emit('message', message);
  }
}

const registered = { tools: ['lookup'], commands: [], triggers: [], rendererMethods: [] };

function setup(patch: Partial<PluginProcessDeps> = {}) {
  const children: FakeChild[] = [];
  const onExit = vi.fn();
  const proc = new PluginProcess({
    fork: () => {
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child as never;
    },
    hostPath: '/tmp/plugin-host.js',
    env: {},
    init: { pluginId: 'a.b', pluginRoot: '/p', main: 'main.js', dataDir: '/d' },
    handleHostCall: async () => 'host-value',
    onExit,
    idleMs: 1000,
    readyTimeoutMs: 500,
    ...patch,
  });
  const child = () => {
    const c = children.at(-1);
    if (!c) throw new Error('no child');
    return c;
  };
  return { proc, children, child, onExit };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function readyProcess(s: ReturnType<typeof setup>) {
  const ready = s.proc.ready();
  await flush();
  s.child().reply({ t: 'ready', registered });
  return ready;
}

describe('PluginProcess', () => {
  it('按需拉起，spawn 后发送 init，收到 ready 后返回注册表', async () => {
    const s = setup();
    expect(s.children).toHaveLength(0);
    expect(await readyProcess(s)).toEqual(registered);
    expect(s.child().inbox[0]).toMatchObject({ t: 'init', pluginId: 'a.b' });
  });

  it('init-error 时 ready 失败', async () => {
    const s = setup();
    const ready = s.proc.ready();
    await flush();
    s.child().reply({ t: 'init-error', message: 'boom' });
    await expect(ready).rejects.toMatchObject({ code: 'PLUGIN_INIT_FAILED' });
  });

  it('调用往返，并把插件的宿主调用交给 Main 处理', async () => {
    const handleHostCall = vi.fn(async () => 'host-value');
    const s = setup({ handleHostCall });
    await readyProcess(s);
    const result = s.proc.call(
      'tool.execute',
      { name: 'lookup' },
      { invocationId: 'i1', sessionId: 's1', projectRoot: null, timeoutMs: 1000 }
    );
    await flush();
    const sentCall = s.child().inbox.find((m) => m.t === 'call');
    if (sentCall?.t !== 'call') throw new Error('no call');
    s.child().reply({
      t: 'call',
      id: 'h1',
      api: 'fs.readText',
      args: { path: 'a' },
      invocationId: 'i1',
    });
    await flush();
    expect(handleHostCall).toHaveBeenCalledWith('fs.readText', { path: 'a' }, 'i1');
    expect(s.child().inbox).toContainEqual({ t: 'res', id: 'h1', ok: true, value: 'host-value' });
    s.child().reply({ t: 'res', id: sentCall.id, ok: true, value: { content: 'ok' } });
    await expect(result).resolves.toEqual({ content: 'ok' });
  });

  it('插件日志交给 onLog，级别不合法按 info', async () => {
    const onLog = vi.fn();
    const s = setup({ onLog });
    await readyProcess(s);
    s.child().reply({ t: 'log', level: 'error', message: 'boom' });
    s.child().reply({ t: 'log', level: 'nope', message: 'x' });
    s.child().reply({ t: 'log', level: 'info', message: 42 });
    expect(onLog.mock.calls.filter((call) => call[2] === 'console')).toEqual([
      ['error', 'boom', 'console'],
      ['info', 'x', 'console'],
    ]);
  });

  it('stdout/stderr 用管道一直读走，按行记下，不完整的最后一行在退出时补记', async () => {
    const onLog = vi.fn();
    const forks: unknown[] = [];
    let piped: (FakeChild & { stdout: PassThrough; stderr: PassThrough }) | null = null;
    const s = setup({
      onLog,
      fork: (_path, _args, options) => {
        forks.push(options);
        const child = Object.assign(new FakeChild(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        piped = child;
        queueMicrotask(() => child.emit('spawn'));
        return child as never;
      },
    });
    const ready = s.proc.ready();
    await flush();
    if (!piped) throw new Error('no child');
    const child: FakeChild & { stdout: PassThrough; stderr: PassThrough } = piped;
    child.reply({ t: 'ready', registered });
    await ready;
    expect(forks).toEqual([expect.objectContaining({ stdio: 'pipe' })]);
    const euro = Buffer.from('€');
    child.stdout.write(Buffer.concat([Buffer.from('one\r\ntw'), euro.subarray(0, 1)]));
    child.stdout.write(Buffer.concat([euro.subarray(1), Buffer.from('o\n\nthr')])); // 多字节字符被拆在两块里
    child.stderr.write('warn-a\nwarn-');
    await flush();
    child.emit('exit', 3);
    await flush();
    const output = onLog.mock.calls.filter((call) => call[2] === 'stdout' || call[2] === 'stderr');
    expect(output).toEqual([
      ['info', 'one', 'stdout'],
      ['info', 'tw€o', 'stdout'],
      ['warn', 'warn-a', 'stderr'],
      ['info', 'thr', 'stdout'],
      ['warn', 'warn-', 'stderr'],
    ]);
    expect(onLog).toHaveBeenCalledWith('info', '进程已启动 pid=1', 'lifecycle');
    expect(onLog).toHaveBeenLastCalledWith('warn', '进程意外退出 code=3', 'lifecycle');
  });

  it.each([true, false])(
    'mirrorOutput=%s：开发时 stdout/stderr 原样镜像到终端，日志照记',
    async (mirror) => {
      const onLog = vi.fn();
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        let piped: (FakeChild & { stdout: PassThrough; stderr: PassThrough }) | null = null;
        const s = setup({
          onLog,
          mirrorOutput: mirror,
          fork: () => {
            const child = Object.assign(new FakeChild(), {
              stdout: new PassThrough(),
              stderr: new PassThrough(),
            });
            piped = child;
            queueMicrotask(() => child.emit('spawn'));
            return child as never;
          },
        });
        const ready = s.proc.ready();
        await flush();
        if (!piped) throw new Error('no child');
        const child: FakeChild & { stdout: PassThrough; stderr: PassThrough } = piped;
        child.reply({ t: 'ready', registered });
        await ready;
        child.stdout.write('dev-out\n');
        child.stderr.write('dev-err\n');
        await flush();
        const written = (spy: typeof out) => spy.mock.calls.map((call) => String(call[0]));
        expect(written(out)).toEqual(mirror ? ['dev-out\n'] : []);
        expect(written(err)).toEqual(mirror ? ['dev-err\n'] : []);
        expect(onLog).toHaveBeenCalledWith('info', 'dev-out', 'stdout');
        expect(onLog).toHaveBeenCalledWith('warn', 'dev-err', 'stderr');
      } finally {
        out.mockRestore();
        err.mockRestore();
      }
    }
  );

  it('主动停止的退出记为预期；加载失败记下原因', async () => {
    const onLog = vi.fn();
    const s = setup({ onLog });
    const failing = s.proc.ready();
    await flush();
    s.child().reply({ t: 'init-error', message: 'boom' });
    await expect(failing).rejects.toMatchObject({ code: 'PLUGIN_INIT_FAILED' });
    expect(onLog).toHaveBeenCalledWith('warn', '加载失败：boom', 'lifecycle');
    await vi.advanceTimersByTimeAsync(5000);
    expect(onLog).toHaveBeenCalledWith('info', '进程退出 code=0', 'lifecycle');

    onLog.mockClear();
    await readyProcess(s);
    s.proc.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onLog.mock.calls.filter((call) => call[2] === 'lifecycle')).toEqual([
      ['info', '进程已启动 pid=1', 'lifecycle'],
      ['info', '进程退出 code=0', 'lifecycle'],
    ]);
  });

  it('未知宿主接口直接拒绝，不交给 Main', async () => {
    const handleHostCall = vi.fn(async () => 'host-value');
    const s = setup({ handleHostCall });
    await readyProcess(s);
    s.child().reply({ t: 'call', id: 'h2', api: 'session.messages', args: {} });
    await flush();
    expect(handleHostCall).not.toHaveBeenCalled();
    expect(s.child().inbox).toContainEqual(
      expect.objectContaining({
        id: 'h2',
        ok: false,
        error: expect.objectContaining({ code: 'UNKNOWN_API' }),
      })
    );
  });

  it('超时：发送 cancel 并以 TIMEOUT 失败，晚到结果被丢弃', async () => {
    const s = setup();
    await readyProcess(s);
    const result = s.proc.call(
      'tool.execute',
      {},
      { invocationId: 'i2', sessionId: null, projectRoot: null, timeoutMs: 100 }
    );
    const assertion = expect(result).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(150);
    await assertion;
    expect(s.child().inbox).toContainEqual({ t: 'cancel', invocationId: 'i2' });
    const sentCall = s.child().inbox.find((m) => m.t === 'call');
    if (sentCall?.t === 'call')
      s.child().reply({ t: 'res', id: sentCall.id, ok: true, value: 'late' });
  });

  it('业务错误只失败本次调用', async () => {
    const s = setup();
    await readyProcess(s);
    const result = s.proc.call(
      'command.run',
      {},
      { invocationId: 'i3', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    await flush();
    const sentCall = s.child().inbox.find((m) => m.t === 'call');
    if (sentCall?.t === 'call')
      s.child().reply({
        t: 'res',
        id: sentCall.id,
        ok: false,
        error: { code: 'X', message: 'bad', userMessage: '请在微信里给机器人发一条消息' },
      });
    await expect(result).rejects.toMatchObject({
      code: 'X',
      message: 'bad',
      userMessage: '请在微信里给机器人发一条消息',
    });
    expect(s.onExit).not.toHaveBeenCalled();
  });

  it('非预期退出：挂起调用失败并上报 unexpected', async () => {
    const s = setup();
    await readyProcess(s);
    const result = s.proc.call(
      'tool.execute',
      {},
      { invocationId: 'i4', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    const assertion = expect(result).rejects.toMatchObject({ code: 'PLUGIN_EXITED' });
    await flush();
    s.child().emit('exit', 1);
    await assertion;
    expect(s.onExit).toHaveBeenCalledWith({ unexpected: true });
  });

  it('闲置超时正常退出，不算崩溃；下次调用重新拉起', async () => {
    const s = setup();
    await readyProcess(s);
    await vi.advanceTimersByTimeAsync(1100);
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
    expect(s.children[0]?.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.children[0]?.killed).toBe(true);
    expect(s.onExit).toHaveBeenCalledWith({ unexpected: false });
    await readyProcess(s);
    expect(s.children).toHaveLength(2);
  });

  it('常驻进程不因空闲退出', async () => {
    const s = setup({ resident: true });
    await readyProcess(s);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.children[0]?.killed).toBe(false);
    expect(s.onExit).not.toHaveBeenCalled();
  });

  it('有代理在跑时不因空闲退出，终态推给进程后重新计时', async () => {
    let busy = true;
    const s = setup({ busy: () => busy });
    await readyProcess(s);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.child().inbox).not.toContainEqual({ t: 'shutdown' });
    s.proc.notifyAgentRun('r1', { type: 'text', text: 'x' });
    busy = false;
    s.proc.notifyAgentRun('r1', { type: 'end', ok: true, text: 'y' });
    expect(s.child().inbox).toContainEqual({
      t: 'agent-run',
      runId: 'r1',
      event: { type: 'end', ok: true, text: 'y' },
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
  });

  it('stop 先发 shutdown，进程自己退出就不再 kill', async () => {
    const s = setup();
    await readyProcess(s);
    const stopped = s.proc.whenStopped();
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
    expect(s.child().killed).toBe(false);
    s.child().emit('exit', 0);
    await flush();
    await stopped;
    expect(s.child().killed).toBe(false);
    expect(s.onExit).toHaveBeenCalledWith({ unexpected: false });
  });

  it('主动 stop 后调用以 PLUGIN_EXITED 失败，并且不再拉起进程', async () => {
    const s = setup();
    await readyProcess(s);
    const first = s.child();
    s.proc.stop();
    let settled = false;
    const result = s.proc.call(
      'tool.execute',
      { n: 1 },
      { invocationId: 'i-stop', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flush();
    expect(settled).toBe(true);
    await expect(result).rejects.toMatchObject({ code: 'PLUGIN_EXITED' });
    expect(s.children).toHaveLength(1);
    expect(first.inbox.some((m) => m.t === 'call')).toBe(false);
  });

  it('空闲退出期间的调用等进程退出后发给新进程', async () => {
    const s = setup();
    await readyProcess(s);
    const first = s.child();
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.inbox).toContainEqual({ t: 'shutdown' });
    const result = s.proc.call(
      'tool.execute',
      { n: 1 },
      { invocationId: 'i-idle', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    await flush();
    expect(s.children).toHaveLength(1);
    first.emit('exit', 0);
    await flush();
    expect(s.children).toHaveLength(2);
    const second = s.children[1];
    if (!second) throw new Error('no second child');
    second.reply({ t: 'ready', registered });
    await flush();
    const sent = second.inbox.find((m) => m.t === 'call');
    expect(sent?.t).toBe('call');
    if (sent?.t === 'call') second.reply({ t: 'res', id: sent.id, ok: true, value: 'next' });
    await expect(result).resolves.toBe('next');
    expect(first.inbox.some((m) => m.t === 'call')).toBe(false);
  });

  it('空闲退出途中再 stop，调用不再拉起进程', async () => {
    const s = setup();
    await readyProcess(s);
    const first = s.child();
    await vi.advanceTimersByTimeAsync(1000);
    s.proc.stop();
    let settled = false;
    const result = s.proc.call(
      'tool.execute',
      { n: 1 },
      { invocationId: 'i-closed', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    first.emit('exit', 0);
    await flush();
    expect(settled).toBe(true);
    await expect(result).rejects.toMatchObject({ code: 'PLUGIN_EXITED' });
    expect(s.children).toHaveLength(1);
  });

  it('加载失败后的调用会重新拉起', async () => {
    const s = setup();
    const ready = s.proc.ready();
    await flush();
    s.child().reply({ t: 'init-error', message: 'boom' });
    const failed = expect(ready).rejects.toMatchObject({ code: 'PLUGIN_INIT_FAILED' });
    s.child().emit('exit', 1);
    await failed;
    const result = s.proc.call(
      'tool.execute',
      {},
      { invocationId: 'i-retry', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    await flush();
    expect(s.children).toHaveLength(2);
    const second = s.children[1];
    if (!second) throw new Error('no second child');
    second.reply({ t: 'ready', registered });
    await flush();
    const sent = second.inbox.find((m) => m.t === 'call');
    if (sent?.t !== 'call') throw new Error('no call');
    second.reply({ t: 'res', id: sent.id, ok: true, value: 'again' });
    await expect(result).resolves.toBe('again');
  });

  it('kill 后没有 exit 时改用 SIGKILL，迟到的 exit 不拆掉新进程', async () => {
    const s = setup();
    await readyProcess(s);
    const first = s.child();
    first.pid = 424242;
    first.kill = () => {
      first.killed = true;
      return true;
    };
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await vi.advanceTimersByTimeAsync(1000);
    const result = s.proc.call(
      'tool.execute',
      { n: 1 },
      { invocationId: 'i-force', sessionId: null, projectRoot: null, timeoutMs: 1000 }
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(first.killed).toBe(true);
    expect(kill).not.toHaveBeenCalled();
    expect(s.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(kill).toHaveBeenCalledWith(424242, 'SIGKILL');
    await flush();
    expect(s.children).toHaveLength(2);
    const second = s.children[1];
    if (!second) throw new Error('no second child');
    second.reply({ t: 'ready', registered });
    await flush();
    const sent = second.inbox.find((m) => m.t === 'call');
    if (sent?.t !== 'call') throw new Error('no call');
    second.reply({ t: 'res', id: sent.id, ok: true, value: 'next' });
    await expect(result).resolves.toBe('next');
    first.emit('exit', 0);
    await flush();
    expect(s.proc.running).toBe(true);
    expect(second.listenerCount('exit')).toBeGreaterThan(0);
    kill.mockRestore();
  });

  it('stop 收不到 exit 时 SIGKILL 并结束等待', async () => {
    const s = setup();
    await readyProcess(s);
    const first = s.child();
    first.pid = 515151;
    first.kill = () => {
      first.killed = true;
      return true;
    };
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const stopped = s.proc.whenStopped();
      let settled = false;
      void stopped.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(settled).toBe(false);
      expect(first.killed).toBe(true);
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(kill).toHaveBeenCalledWith(515151, 'SIGKILL');
      await flush();
      expect(settled).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it('ready 超时视为加载失败', async () => {
    const s = setup();
    const ready = s.proc.ready();
    const assertion = expect(ready).rejects.toMatchObject({ code: 'PLUGIN_INIT_FAILED' });
    await vi.advanceTimersByTimeAsync(600);
    await assertion;
  });

  it('touchIdle=false 的被动调用不刷新空闲计时器', async () => {
    const s = setup({ idleMs: 1000 });
    await readyProcess(s);
    await vi.advanceTimersByTimeAsync(600);
    const call = s.proc.call(
      'event.dispatch',
      { event: 'tool_result' },
      {
        invocationId: 'obs-1',
        sessionId: 's1',
        projectRoot: null,
        timeoutMs: 500,
        touchIdle: false,
      }
    );
    await flush();
    const sent = s.child().inbox.find((m) => m.t === 'call');
    if (sent?.t !== 'call') throw new Error('no call');
    s.child().reply({ t: 'res', id: sent.id, ok: true, value: null });
    await expect(call).resolves.toBeNull();
    // 距离 ready 满 1000ms 时就应退出，而不是从 600ms 重新算 1000ms
    await vi.advanceTimersByTimeAsync(400);
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
  });

  it('touchIdle=false 调用进行中时空闲到期不中途停进程，调用结束后立即退出', async () => {
    const s = setup({ idleMs: 1000 });
    await readyProcess(s);
    await vi.advanceTimersByTimeAsync(900);
    const call = s.proc.call(
      'event.dispatch',
      { event: 'tool_result' },
      {
        invocationId: 'obs-2',
        sessionId: 's1',
        projectRoot: null,
        timeoutMs: 500,
        touchIdle: false,
      }
    );
    await flush();
    await vi.advanceTimersByTimeAsync(200);
    expect(s.child().inbox).not.toContainEqual({ t: 'shutdown' });
    const sent = s.child().inbox.find((m) => m.t === 'call');
    if (sent?.t !== 'call') throw new Error('no call');
    s.child().reply({ t: 'res', id: sent.id, ok: true, value: null });
    await expect(call).resolves.toBeNull();
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
  });

  it('空闲计时到期时 busy() 为真会重排计时器，busy() 变假后能正常空闲退出', async () => {
    let busy = false;
    const s = setup({ idleMs: 1000, busy: () => busy });
    await readyProcess(s);
    await vi.advanceTimersByTimeAsync(500);
    busy = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.child().inbox).not.toContainEqual({ t: 'shutdown' });
    busy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
  });

  it('短 idleMs 调用唤醒后按短宽限退出，但不缩短已有交互调用的正常宽限', async () => {
    const s = setup({ idleMs: 1000 });
    // 冷启动由短 idleMs 调用唤醒
    const bg = s.proc.call(
      'schedule.run',
      { id: 'tick' },
      { invocationId: 'bg-1', sessionId: null, projectRoot: null, timeoutMs: 500, idleMs: 200 }
    );
    await flush();
    s.child().reply({ t: 'ready', registered });
    await flush();
    const bgSent = s.child().inbox.find((m) => m.t === 'call');
    if (bgSent?.t !== 'call') throw new Error('no call');
    s.child().reply({ t: 'res', id: bgSent.id, ok: true, value: null });
    await bg;
    await vi.advanceTimersByTimeAsync(200);
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
    s.child().emit('exit', 0);
    await flush();

    // 交互调用后紧跟短 idleMs 调用，保留原 1000ms 宽限
    const interactive = s.proc.call(
      'tool.execute',
      { name: 'lookup' },
      { invocationId: 'ui-1', sessionId: 's1', projectRoot: null, timeoutMs: 500 }
    );
    await flush();
    s.child().reply({ t: 'ready', registered });
    await flush();
    const uiSent = s.child().inbox.find((m) => m.t === 'call');
    if (uiSent?.t !== 'call') throw new Error('no call');
    s.child().reply({ t: 'res', id: uiSent.id, ok: true, value: 'ok' });
    await interactive;

    await vi.advanceTimersByTimeAsync(100);
    const bg2 = s.proc.call(
      'schedule.run',
      { id: 'tick' },
      { invocationId: 'bg-2', sessionId: null, projectRoot: null, timeoutMs: 500, idleMs: 200 }
    );
    await flush();
    const bg2Sent = s
      .child()
      .inbox.filter((m) => m.t === 'call')
      .at(-1);
    if (bg2Sent?.t !== 'call') throw new Error('no call');
    s.child().reply({ t: 'res', id: bg2Sent.id, ok: true, value: null });
    await bg2;

    await vi.advanceTimersByTimeAsync(300);
    expect(s.child().inbox).not.toContainEqual({ t: 'shutdown' });
    await vi.advanceTimersByTimeAsync(700);
    expect(s.child().inbox).toContainEqual({ t: 'shutdown' });
  });

  it('启动独立插件进程时将 cwd 设为插件 dataDir，避免继承程序安装目录', async () => {
    const forked: FakeChild[] = [];
    const fork = vi.fn((_path: string, _args: string[], options: { cwd?: string }) => {
      expect(options.cwd).toBe('/d');
      const child = new FakeChild();
      forked.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child as never;
    });
    const s = setup({ fork });
    const ready = s.proc.ready();
    await flush();
    expect(fork).toHaveBeenCalledTimes(1);
    forked[0]!.reply({ t: 'ready', registered });
    await expect(ready).resolves.toEqual(registered);
  });
});
