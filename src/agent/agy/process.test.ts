import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

import { startAgyProcess } from './process';

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function onPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function start() {
  const agy = new FakeChild();
  const taskkill = new EventEmitter();
  spawn.mockImplementation((file: string) => (/taskkill\.exe$/i.test(file) ? taskkill : agy));
  const proc = startAgyProcess({ command: 'agy', args: ['acp'], cwd: '/work', env: {} });
  return { agy, proc };
}

function recordStdinEnd(agy: FakeChild, order: string[]) {
  const end = agy.stdin.end.bind(agy.stdin);
  vi.spyOn(agy.stdin, 'end').mockImplementation(((...args: Parameters<typeof end>) => {
    order.push('stdin.end');
    return end(...args);
  }) as typeof agy.stdin.end);
}

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  spawn.mockReset();
  vi.restoreAllMocks();
});

describe('startAgyProcess', () => {
  it('Windows 不 detached 并隐藏控制台，agy 拉起的 MCP 子进程继承隐藏控制台', () => {
    onPlatform('win32');
    start();
    expect(spawn.mock.calls[0][2]).toMatchObject({ detached: false, windowsHide: true });
  });

  it.each(['darwin', 'linux'] as const)('%s 仍 detached，停止时按进程组清理', async (platform) => {
    onPlatform(platform);
    const order: string[] = [];
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      order.push('group SIGTERM');
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
    const { agy, proc } = start();
    recordStdinEnd(agy, order);
    expect(spawn.mock.calls[0][2]).toMatchObject({ detached: true });
    await proc.kill();
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['stdin.end', 'group SIGTERM']);
  });

  it('Windows 停止时用 taskkill /T 杀整棵进程树，并等 agy 真正退出', async () => {
    onPlatform('win32');
    const { agy, proc } = start();
    let stopped = false;
    const stopping = proc.kill().then(() => {
      stopped = true;
    });
    const [file, args] = spawn.mock.calls[1];
    expect(file).toMatch(/System32[\\/]taskkill\.exe$/i);
    expect(args).toEqual(['/pid', '4242', '/T', '/F']);
    await Promise.resolve();
    expect(stopped).toBe(false);
    agy.exitCode = 1;
    agy.emit('exit', 1, null);
    await stopping;
    expect(stopped).toBe(true);
  });

  it('Windows 先 taskkill /T，等 agy 退出后才关 stdin，免得 agy 收 EOF 抢先退出、MCP 子进程成孤儿', async () => {
    onPlatform('win32');
    const { agy, proc } = start();
    const order: string[] = [];
    recordStdinEnd(agy, order);
    spawn.mockImplementation((file: string) => {
      order.push(/taskkill\.exe$/i.test(file) ? 'taskkill' : file);
      return new EventEmitter();
    });
    const stopping = proc.kill();
    expect(order).toEqual(['taskkill']);
    agy.exitCode = 1;
    agy.emit('exit', 1, null);
    await stopping;
    expect(order).toEqual(['taskkill', 'stdin.end']);
  });

  it('Windows 上 agy 已退出时不再 taskkill', async () => {
    onPlatform('win32');
    const { agy, proc } = start();
    agy.exitCode = 0;
    await proc.kill();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('drains stderr into a bounded sanitized tail and fires onExit once when the child exits', () => {
    const { agy, proc } = start();
    let exitCount = 0;
    proc.onExit(() => {
      exitCount += 1;
    });

    agy.stderr.write('x'.repeat(5_000));
    agy.stderr.write('\nfatal: sign in at https://accounts.google.com/o/oauth2/auth?secret=123\n');
    const tail = proc.stderr();
    expect(tail.length).toBeLessThanOrEqual(4_096);
    expect(tail).toContain('fatal: sign in at [auth-url]');
    expect(tail).not.toContain('secret=123');

    agy.exitCode = 1;
    agy.emit('exit', 1, null);
    agy.emit('error', new Error('late'));
    expect(exitCount).toBe(1);
  });
});
