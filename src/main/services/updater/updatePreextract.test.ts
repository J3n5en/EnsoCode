import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isOwnedStageDir,
  type PreextractChild,
  type PreextractDeps,
  parseStageRecord,
  UpdatePreextract,
} from './updatePreextract';

const LOCAL_APP_DATA = 'C:\\Users\\me\\AppData\\Local';
const INSTALL_DIR = `${LOCAL_APP_DATA}\\Programs\\enso-code`;
const EXE = `${INSTALL_DIR}\\EnsoCode.exe`;
const STAGE_DIR = `${LOCAL_APP_DATA}\\enso-code-updater`;
const STAGE_FILE = `${STAGE_DIR}\\stage.json`;
const INSTALLER = `${STAGE_DIR}\\EnsoCode-Setup-0.3.17.exe`;
const GUID = '{0f0e8d3c-1a2b-4c5d-8e9f-0123456789ab}';
const STAGED_DIR = `${INSTALL_DIR}.staged-${GUID}`;

const CALM = { windowFocused: false, userActive: false };
const BUSY = { windowFocused: true, userActive: true };

class FakeChild implements PreextractChild {
  readonly events = new EventEmitter();
  killed = false;

  once(event: 'exit' | 'error', listener: (...args: never[]) => void): this {
    this.events.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  kill(): boolean {
    this.killed = true;
    this.events.emit('exit', null, 'SIGTERM');
    return true;
  }

  exit(code: number | null): void {
    this.events.emit('exit', code, null);
  }

  fail(error: Error): void {
    this.events.emit('error', error);
  }
}

function stageRecord(version: string, dir = STAGED_DIR): string {
  return JSON.stringify({ version, arch: '64', bytes: 123, files: 7, completedAt: 1, dir });
}

function harness(
  overrides: Partial<PreextractDeps> = {},
  options: { execPath?: string; files?: Record<string, string> } = {}
) {
  const files = new Map<string, string>(Object.entries(options.files ?? {}));
  const removed: string[] = [];
  const logs: string[] = [];
  const spawned: Array<{ command: string; args: readonly string[]; child: FakeChild }> = [];
  const beforeQuit: Array<(event: { preventDefault: () => void }) => void> = [];
  const quits: number[] = [];

  const deps: PreextractDeps = {
    platform: 'win32',
    appVersion: () => '0.3.16',
    execPath: options.execPath ?? EXE,
    localAppData: LOCAL_APP_DATA,
    spawn: (command, args) => {
      const child = new FakeChild();
      spawned.push({ command, args, child });
      return child;
    },
    fs: {
      readFile: async (file) => {
        const value = files.get(file);
        if (value === undefined) {
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
        }
        return value;
      },
      removeTree: async (dir) => {
        removed.push(dir);
        files.delete(dir);
      },
      removeFile: async (file) => {
        removed.push(file);
        files.delete(file);
      },
    },
    log: (message) => logs.push(message),
    host: {
      onBeforeQuit: (listener) => beforeQuit.push(listener),
      quit: () => quits.push(1),
    },
    ...overrides,
  };

  return {
    preextract: new UpdatePreextract(deps),
    files,
    removed,
    logs,
    spawned,
    beforeQuit,
    quits,
  };
}

/** 空闲 → 等满延迟 → 拉起子进程 */
async function runIdle(h: ReturnType<typeof harness>, version = '0.3.17'): Promise<void> {
  h.preextract.noteIdleState(CALM);
  await h.preextract.noteDownload(version, INSTALLER);
  await vi.advanceTimersByTimeAsync(90_000);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('什么时候启用', () => {
  it('Windows 且 per-user 安装：空闲满延迟后静默拉起 --enso-preextract /S', async () => {
    const h = harness();
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(h.spawned).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0].command).toBe(INSTALLER);
    expect(h.spawned[0].args).toEqual(['--enso-preextract', '/S']);
    expect(h.logs.join('\n')).toContain('pre-extract');
  });

  it('非 Windows：静默跳过，不起子进程也不读记录', async () => {
    const h = harness({ platform: 'darwin' }, { files: { [STAGE_FILE]: stageRecord('0.1.0') } });
    await runIdle(h);
    await h.preextract.cleanupOnStartup();
    expect(h.spawned).toHaveLength(0);
    expect(h.removed).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it('per-machine（装在 Program Files）：静默跳过', async () => {
    const h = harness({}, { execPath: 'C:\\Program Files\\enso-code\\EnsoCode.exe' });
    await runIdle(h);
    expect(h.spawned).toHaveLength(0);
    expect(h.logs.join('\n')).toContain('per-machine');
  });

  it('拿不到 LOCALAPPDATA：跳过', async () => {
    const h = harness({ localAppData: undefined });
    await runIdle(h);
    expect(h.spawned).toHaveLength(0);
  });

  it('下载事件没带 downloadedFile：跳过，不猜路径', async () => {
    const h = harness();
    await h.preextract.noteDownload('0.3.18', undefined);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.spawned).toHaveLength(0);
  });
});

describe('空闲才跑，不抢前台 I/O', () => {
  it('下载完成时用户正在操作：先不跑，转空闲后再等满延迟', async () => {
    const h = harness();
    h.preextract.noteIdleState(BUSY);
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.spawned).toHaveLength(0);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.spawned).toHaveLength(1);
  });

  it('等待期间用户回来：计时作废，重新空闲后从头计时', async () => {
    const h = harness();
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(60_000);
    h.preextract.noteIdleState(BUSY);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.spawned).toHaveLength(0);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(h.spawned).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.spawned).toHaveLength(1);
  });
});

describe('幂等与防并发', () => {
  it('同一版本重复触发只跑一次', async () => {
    const h = harness();
    await runIdle(h);
    h.spawned[0].child.exit(0);
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.spawned).toHaveLength(1);
  });

  it('同一版本连发两次下载事件：只排一次计时', async () => {
    const h = harness();
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.spawned).toHaveLength(1);
  });

  it('正在跑时收到的同版本下载事件不拉第二个', async () => {
    const h = harness();
    await runIdle(h);
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0].child.killed).toBe(false);
  });

  it('stage.json 已经是这个版本：重启后不重复解压，也不删它', async () => {
    const h = harness({}, { files: { [STAGE_FILE]: stageRecord('0.3.17') } });
    await runIdle(h);
    expect(h.spawned).toHaveLength(0);
    expect(h.removed).toEqual([]);
  });
});

describe('失败只记日志', () => {
  it('退出码 2：记日志，不重试同一版本', async () => {
    const h = harness();
    await runIdle(h);
    h.spawned[0].child.exit(2);
    expect(h.logs.join('\n')).toContain('exit 2');
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.spawned).toHaveLength(1);
  });

  it('退出码 3（per-machine 拒绝）：之后所有版本都不再尝试', async () => {
    const h = harness();
    await runIdle(h);
    h.spawned[0].child.exit(3);
    await h.preextract.noteDownload('0.3.18', INSTALLER);
    h.preextract.noteIdleState(CALM);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.spawned).toHaveLength(1);
  });

  it('子进程 error 事件与 spawn 抛异常都不外抛', async () => {
    const h = harness();
    await runIdle(h);
    expect(() => h.spawned[0].child.fail(new Error('spawn EACCES'))).not.toThrow();
    expect(h.logs.join('\n')).toContain('spawn EACCES');

    const throwing = harness({
      spawn: () => {
        throw new Error('ENOENT');
      },
    });
    await expect(runIdle(throwing)).resolves.toBeUndefined();
    expect(throwing.logs.join('\n')).toContain('ENOENT');
  });

  it('读写 stage 的失败也不外抛：更新链路看不到预解压的任何异常', async () => {
    const h = harness({
      fs: {
        readFile: async () => {
          throw new Error('EACCES: stage.json');
        },
        removeTree: async () => {
          throw new Error('EBUSY: staged dir');
        },
        removeFile: async () => {
          throw new Error('EBUSY: stage.json');
        },
      },
    });
    await expect(h.preextract.noteDownload('0.3.17', INSTALLER)).resolves.toBeUndefined();
    await expect(h.preextract.cleanupStage('test')).resolves.toBeUndefined();
    await expect(h.preextract.cleanupOnStartup()).resolves.toBeUndefined();
    expect(h.logs.join('\n')).toContain('EACCES');
  });
});

describe('清理只认 stage.json 指名的精确路径', () => {
  it('启动时记录版本不高于当前版本：删它指名的目录与记录本身', async () => {
    const h = harness({}, { files: { [STAGE_FILE]: stageRecord('0.3.16', STAGED_DIR) } });
    await h.preextract.cleanupOnStartup();
    expect(h.removed).toEqual([STAGED_DIR, STAGE_FILE]);
  });

  it('记录版本比当前版本新：保留，留给这次更新用', async () => {
    const h = harness({}, { files: { [STAGE_FILE]: stageRecord('0.3.17') } });
    await h.preextract.cleanupOnStartup();
    expect(h.removed).toEqual([]);
  });

  it('记录损坏：删记录，但绝不删任何目录', async () => {
    const h = harness({}, { files: { [STAGE_FILE]: '{"version": "0.3.16", "dir": ' } });
    await h.preextract.cleanupOnStartup();
    expect(h.removed).toEqual([STAGE_FILE]);
  });

  it('dir 不在安装目录旁边（不是自己建的）：只删记录，不删那个目录', async () => {
    const foreign =
      'C:\\Users\\me\\Documents\\enso-code.staged-{0f0e8d3c-1a2b-4c5d-8e9f-0123456789ab}';
    const h = harness({}, { files: { [STAGE_FILE]: stageRecord('0.3.16', foreign) } });
    await h.preextract.cleanupOnStartup();
    expect(h.removed).toEqual([STAGE_FILE]);
  });

  it('没有记录：什么也不做', async () => {
    const h = harness();
    await h.preextract.cleanupOnStartup();
    expect(h.removed).toEqual([]);
  });

  it('per-machine 安装下清过期记录，但不动不属于这个安装目录的 staged 目录', async () => {
    const h = harness(
      {},
      {
        execPath: 'C:\\Program Files\\enso-code\\EnsoCode.exe',
        files: { [STAGE_FILE]: stageRecord('0.3.16', STAGED_DIR) },
      }
    );
    await h.preextract.cleanupOnStartup();
    expect(h.removed).toEqual([STAGE_FILE]);
  });

  it('换新版本：先清旧 stage（精确路径），再调度新版本', async () => {
    const h = harness({}, { files: { [STAGE_FILE]: stageRecord('0.3.16', STAGED_DIR) } });
    await h.preextract.noteIdleState(CALM);
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    expect(h.removed).toEqual([STAGED_DIR, STAGE_FILE]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.spawned).toHaveLength(1);
  });

  it('旧版本预解压还在跑：先停掉再清 stage、再调度新版本', async () => {
    const h = harness();
    await runIdle(h, '0.3.16');
    h.files.set(STAGE_FILE, stageRecord('0.3.16'));
    await h.preextract.noteDownload('0.3.17', INSTALLER);
    expect(h.spawned[0].child.killed).toBe(true);
    expect(h.removed).toEqual([STAGED_DIR, STAGE_FILE]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h.spawned).toHaveLength(2);
    expect(h.spawned[1].command).toBe(INSTALLER);
  });
});

describe('退出安装前的兜底', () => {
  it('子进程 3 秒内结束：等它，不 kill', async () => {
    const h = harness();
    await runIdle(h);
    const pending = h.preextract.settleForQuit();
    await vi.advanceTimersByTimeAsync(1_000);
    h.spawned[0].child.exit(0);
    await expect(pending).resolves.toBe('exited');
    expect(h.spawned[0].child.killed).toBe(false);
  });

  it('超过 3 秒：终止子进程后放行退出', async () => {
    const h = harness();
    await runIdle(h);
    const pending = h.preextract.settleForQuit();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(h.spawned[0].child.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('killed');
    expect(h.spawned[0].child.killed).toBe(true);
  });

  it('没有子进程：立刻返回', async () => {
    const h = harness();
    await expect(h.preextract.settleForQuit()).resolves.toBe('idle');
  });

  it('正常退出（autoInstallOnAppQuit）也兜住：before-quit 先拦下，最多等 3 秒再退', async () => {
    const h = harness();
    h.preextract.attachQuitHold();
    await runIdle(h);
    const event = { preventDefault: vi.fn() };
    h.beforeQuit[0](event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(h.quits).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.spawned[0].child.killed).toBe(true);
    expect(h.quits).toHaveLength(1);
    // 已经放行过：再拦一次就不再拦
    h.beforeQuit[0]({ preventDefault: vi.fn() });
    expect(h.quits).toHaveLength(1);
  });

  it('没有在跑的预解压：不拦退出', async () => {
    const h = harness();
    h.preextract.attachQuitHold();
    const event = { preventDefault: vi.fn() };
    h.beforeQuit[0](event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(h.quits).toHaveLength(0);
  });
});

describe('stage.json 解析', () => {
  it('只认带 version 与绝对 dir 的对象', () => {
    expect(parseStageRecord(stageRecord('0.3.16'))).toMatchObject({ version: '0.3.16' });
    expect(parseStageRecord('not json')).toBeNull();
    expect(parseStageRecord('{"dir":"C:\\\\x"}')).toBeNull();
    expect(parseStageRecord('{"version":"0.3.16"}')).toBeNull();
  });

  it('只认安装目录旁边、以 .staged-{GUID} 结尾的目录', () => {
    expect(isOwnedStageDir(STAGED_DIR, EXE)).toBe(true);
    // 大小写不重要（Windows 路径）
    expect(isOwnedStageDir(STAGED_DIR.toUpperCase(), EXE)).toBe(true);
    expect(isOwnedStageDir(`${INSTALL_DIR}.staged-not-a-guid`, EXE)).toBe(false);
    expect(isOwnedStageDir(`${INSTALL_DIR}.new-${GUID}`, EXE)).toBe(false);
    expect(isOwnedStageDir(`C:\\Users\\me\\Desktop\\enso-code.staged-${GUID}`, EXE)).toBe(false);
    expect(isOwnedStageDir(`${INSTALL_DIR}\\.staged-${GUID}`, EXE)).toBe(false);
  });
});
