import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MACOS_GIT_MISSING_COMMAND, setGitExecutablePath } from '../../shared/gitExecutable';
import {
  type CheckpointHost,
  createCheckpoint,
  DEFAULT_MAX_CHECKPOINTS,
  GIT_OUTPUT_MAX_BYTES,
  git,
  loadAllCheckpoints,
  loadCheckpointFromRef,
  localCheckpointHost,
  MAX_CHECKPOINTS_PER_REPO,
  MAX_INLINE_UNTRACKED,
  MAX_UNTRACKED_FILE_SIZE,
  parseCheckpointRefName,
  pruneCheckpoints,
  pruneRepositoryCheckpoints,
  pruneStaleCheckpoints,
  restoreCheckpoint,
} from './core';
import { CheckpointManager, withCheckpoint } from './manager';

const runGit = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** 只实现 git 的 host:用来断言某条路径到底发了哪些 git 命令 */
const stubHost = (gitFn: CheckpointHost['git']): CheckpointHost => ({
  git: gitFn,
  statBatch: async () => new Map(),
  mkdtemp: async () => '/tmp',
  rmrf: async () => {},
  join: (...parts) => parts.join('/'),
});

// 每个用例都要建临时 git 仓库，一次 checkpoint 又要 spawn 十几个 git 进程，
// 单例常跑到数秒，5s 默认超时不够。只放宽本文件，避免掩盖别处真正的卡死。
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

let root: string;
let home: string;
let templateRoot: string;

beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'enso-cp-tpl-'));
  runGit(templateRoot, 'init', '-q', '-b', 'main');
  runGit(templateRoot, 'config', 'user.name', 'test');
  runGit(templateRoot, 'config', 'user.email', 'test@test');
  writeFileSync(join(templateRoot, 'a.txt'), 'v1\n');
  runGit(templateRoot, 'add', '.');
  runGit(templateRoot, 'commit', '-q', '-m', 'init');
});

beforeEach(() => {
  // 隔离开发机的全局/系统 git 配置与默认全局 ignore（如 core.quotePath、~/.config/git/ignore），
  // 用例结果只取决于临时仓库本身
  home = mkdtempSync(join(tmpdir(), 'enso-cp-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  root = mkdtempSync(join(tmpdir(), 'enso-cp-test-'));
  rmSync(root, { recursive: true, force: true });
  cpSync(templateRoot, root, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
afterAll(() => {
  rmSync(templateRoot, { recursive: true, force: true });
});

describe('createCheckpoint / restoreCheckpoint', () => {
  it('还原被修改与新增的文件,清掉快照后新出现的未跟踪文件', async () => {
    // 快照前已有的未跟踪文件:还原时必须保留
    writeFileSync(join(root, 'pre-existing.txt'), 'keep me\n');
    const cp = await createCheckpoint({
      root,
      id: 'tool-s1-1',
      sessionId: 's1',
      trigger: 'tool',
      entryId: 'e1',
      entryTimestamp: 1000,
    });

    writeFileSync(join(root, 'a.txt'), 'v2\n');
    writeFileSync(join(root, 'new-file.txt'), 'created after\n');

    await restoreCheckpoint(root, cp);

    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(existsSync(join(root, 'new-file.txt'))).toBe(false);
    expect(readFileSync(join(root, 'pre-existing.txt'), 'utf8')).toBe('keep me\n');
  });

  // 真实场景:ls-files 不加 -z 时 git 把非 ASCII、含引号的路径转义成 "\350…",
  // 拼进 clean 命令后匹配不到真实文件,还原后新文件残留(Windows 文件名不允许 ")
  it.skipIf(process.platform === 'win32')(
    '快照后新建的非 ASCII 与含引号文件名的未跟踪文件,还原时都被清掉',
    async () => {
      const cp = await createCheckpoint({
        root,
        id: 'tool-s1-q',
        sessionId: 's1',
        trigger: 'tool',
      });
      const names = ['说明.md', 'a"b.txt', "it's.txt"];
      for (const name of names) writeFileSync(join(root, name), 'new\n');

      await restoreCheckpoint(root, cp);

      expect(names.filter((name) => existsSync(join(root, name)))).toEqual([]);
    }
  );

  // 真实场景:Next.js 动态路由 [id].tsx 当 pathspec 会按通配匹配 d.tsx;
  // 快照时因过大跳过的 d.tsx 不在还原后的 index 里,会被 clean 连带删掉
  it('清理快照后新建的 [id].tsx 按字面匹配,不误删快照时跳过的大文件 d.tsx', async () => {
    writeFileSync(join(root, 'd.tsx'), Buffer.alloc(MAX_UNTRACKED_FILE_SIZE + 1));
    const cp = await createCheckpoint({ root, id: 'tool-s1-g', sessionId: 's1', trigger: 'tool' });
    writeFileSync(join(root, '[id].tsx'), 'new\n');

    await restoreCheckpoint(root, cp);

    expect([existsSync(join(root, '[id].tsx')), existsSync(join(root, 'd.tsx'))]).toEqual([
      false,
      true,
    ]);
  });

  it('快照按字面收录 [id].tsx,不连带收进本应跳过的大文件 d.tsx', async () => {
    writeFileSync(join(root, '[id].tsx'), 'page\n');
    writeFileSync(join(root, 'd.tsx'), Buffer.alloc(MAX_UNTRACKED_FILE_SIZE + 1));

    const cp = await createCheckpoint({ root, id: 'tool-s1-h', sessionId: 's1', trigger: 'tool' });

    expect(runGit(root, 'ls-tree', '--name-only', cp.worktreeTreeSha).split('\n')).toEqual([
      '[id].tsx',
      'a.txt',
    ]);
  });

  it('node_modules 不入快照,还原也不删', async () => {
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules', 'x.js'), 'x\n');
    const cp = await createCheckpoint({ root, id: 'tool-s1-2', sessionId: 's1', trigger: 'tool' });
    writeFileSync(join(root, 'node_modules', 'y.js'), 'y\n');
    await restoreCheckpoint(root, cp);
    expect(existsSync(join(root, 'node_modules', 'x.js'))).toBe(true);
    expect(existsSync(join(root, 'node_modules', 'y.js'))).toBe(true);
  });

  it('元数据经 ref 往返完整(entryId/entryTimestamp)', async () => {
    await createCheckpoint({
      root,
      id: 'tool-s1-3',
      sessionId: 's1',
      trigger: 'tool',
      toolName: 'edit',
      entryId: 'abc123',
      entryTimestamp: 1700000000000,
    });
    const all = await loadAllCheckpoints(root, 's1');
    expect(all).toHaveLength(1);
    expect(all[0].entryId).toBe('abc123');
    expect(all[0].entryTimestamp).toBe(1700000000000);
    expect(all[0].toolName).toBe('edit');
    expect(all[0].branch).toBe('main');
  });

  it('按会话加载只打一次 for-each-ref，不逐条 cat-file', async () => {
    const msg = [
      'enso-checkpoint:tool-s1-1',
      'sessionId s1',
      'trigger tool',
      'branch main',
      `head ${'a'.repeat(40)}`,
      `index-tree ${'b'.repeat(40)}`,
      `worktree-tree ${'c'.repeat(40)}`,
      'created 2026-09-19T00:00:00.000Z',
    ].join('\n');
    const git = vi.fn(async (cmd: string) => {
      if (cmd.startsWith('for-each-ref')) {
        expect(cmd).toContain('tool-s1-');
        expect(cmd).toContain('before-restore-s1-');
        expect(cmd).not.toContain('tool-s2');
        return `refs/enso-checkpoints/tool-s1-1\0${msg}\0`;
      }
      throw new Error(`unexpected git ${cmd}`);
    });
    const host: CheckpointHost = {
      git,
      statBatch: async () => new Map(),
      mkdtemp: async () => '/tmp',
      rmrf: async () => {},
      join: (...parts) => parts.join('/'),
    };
    const all = await loadAllCheckpoints('/repo', 's1', host);
    expect(git).toHaveBeenCalledTimes(1);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: 'tool-s1-1', sessionId: 's1', trigger: 'tool' });
  });

  it('pruneStaleCheckpoints 只清过期快照,其它会话的近期快照保留', async () => {
    await createCheckpoint({ root, id: 'tool-old-1', sessionId: 'old', trigger: 'tool' });
    await createCheckpoint({ root, id: 'tool-cur-1', sessionId: 'cur', trigger: 'tool' });
    // 全部都是刚创建的:即便属于其它会话也不能删(多会话共存同一 repo)
    expect(await pruneStaleCheckpoints(root)).toBe(0);
    expect((await loadAllCheckpoints(root)).map((cp) => cp.sessionId).sort()).toEqual([
      'cur',
      'old',
    ]);
    // maxAge 为 0:全部过期,应清空
    expect(await pruneStaleCheckpoints(root, 0)).toBe(2);
    expect(await loadAllCheckpoints(root)).toHaveLength(0);
  });
});

describe('CheckpointManager', () => {
  it('每轮只打一次快照,resetTurn 后放行下一次', async () => {
    const manager = new CheckpointManager(root, 's1', () => ({
      entryId: 'e1',
      entryTimestamp: 1000,
    }));
    await manager.ensureTurnCheckpoint('write');
    await manager.ensureTurnCheckpoint('bash');
    expect(await loadAllCheckpoints(root, 's1')).toHaveLength(1);
    manager.resetTurn();
    await manager.ensureTurnCheckpoint('edit');
    expect(await loadAllCheckpoints(root, 's1')).toHaveLength(2);
  });

  it('restoreForEntry:entryId 精确命中还原该轮之前的状态,并打 before-restore 快照', async () => {
    const manager = new CheckpointManager(root, 's1', () => ({
      entryId: 'e1',
      entryTimestamp: 1000,
    }));
    await manager.ensureTurnCheckpoint('write');
    writeFileSync(join(root, 'a.txt'), 'turn-1 output\n');

    const restored = await manager.restoreForEntry('e1', 1000);
    expect(restored).toBe(true);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    const all = await loadAllCheckpoints(root, 's1');
    expect(all.some((cp) => cp.trigger === 'before-restore')).toBe(true);
  });

  it('restoreForEntry:目标轮没写盘时取其后最早的快照;完全无命中返回 false', async () => {
    let entry = { entryId: 'e2', entryTimestamp: 2000 };
    const manager = new CheckpointManager(root, 's1', () => entry);
    // e1(ts=1000)那轮没写盘;e2(ts=2000)那轮写了盘 → 回退到 e1 应命中 e2 的快照
    await manager.ensureTurnCheckpoint('write');
    writeFileSync(join(root, 'a.txt'), 'turn-2 output\n');

    expect(await manager.restoreForEntry('e1', 1000)).toBe(true);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');

    // 目标时间戳晚于所有快照:无命中
    entry = { entryId: 'e9', entryTimestamp: 9000 };
    expect(await manager.restoreForEntry('e9', 9000)).toBe(false);
  });

  it.each(['powershell', 'apply_patch'])(
    'withCheckpoint 包装 %s 工具时也触发本轮快照',
    async (name) => {
      const manager = new CheckpointManager(root, 's1', () => ({
        entryId: 'e1',
        entryTimestamp: 1000,
      }));
      const definition = {
        name,
        label: name,
        description: '',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [], details: undefined }),
      } as unknown as Parameters<typeof withCheckpoint>[0];
      const wrapped = withCheckpoint(definition, manager);
      await wrapped.execute('t1', {}, undefined as never, undefined as never, undefined as never);
      expect(await loadAllCheckpoints(root, 's1')).toHaveLength(1);
    }
  );

  // 真实场景:pi 默认并行执行同一条消息里的工具,模型同时 edit a、edit b 时,
  // b 抢在本轮快照之前落盘就会被当成「本轮开始前」的状态,回退+文件后 b 仍是改后内容
  it('同一条消息里并行的写盘工具都等本轮快照落定后才执行', async () => {
    writeFileSync(join(root, 'b.txt'), 'v1\n');
    runGit(root, 'add', '.');
    runGit(root, 'commit', '-q', '-m', 'add b');
    const manager = new CheckpointManager(root, 's1', () => ({
      entryId: 'e1',
      entryTimestamp: 1000,
    }));
    const editOf = (file: string) =>
      withCheckpoint(
        {
          name: 'edit',
          label: 'edit',
          description: '',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            writeFileSync(join(root, file), 'turn-1 output\n');
            return { content: [], details: undefined };
          },
        } as unknown as Parameters<typeof withCheckpoint>[0],
        manager
      );

    await Promise.all(
      ['a.txt', 'b.txt'].map((file) =>
        editOf(file).execute(file, {}, undefined as never, undefined as never, undefined as never)
      )
    );
    await manager.restoreForEntry('e1', 1000);

    expect(['a.txt', 'b.txt'].map((file) => readFileSync(join(root, file), 'utf8'))).toEqual([
      'v1\n',
      'v1\n',
    ]);
  });

  // 真实场景:文件名含 " 时快照拼出的 git add 参数被拆错而失败,该文件不删就每轮都失败,
  // 连续 3 次后会话静默停用快照
  it.skipIf(process.platform === 'win32')(
    '工作树里有含引号文件名的未跟踪文件时,回退照常还原',
    async () => {
      writeFileSync(join(root, 'a"b.txt'), 'v1\n');
      const manager = new CheckpointManager(root, 's1', () => ({
        entryId: 'e1',
        entryTimestamp: 1000,
      }));
      await manager.ensureTurnCheckpoint('write');
      writeFileSync(join(root, 'a"b.txt'), 'turn-1 output\n');

      await manager.restoreForEntry('e1', 1000);

      expect(readFileSync(join(root, 'a"b.txt'), 'utf8')).toBe('v1\n');
    }
  );

  // 背景:快照失败只计数、3 次后静默停用,正是 checkpoint-cross-session-wipe 记录的
  // 「静默降级掩盖故障」;git 仓库里打不出快照属于「该有而没有」,至少要留下原因
  it('git 仓库里快照失败时留一行带原因的日志', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const host: CheckpointHost = {
        git: async (cmd) => {
          if (cmd === 'rev-parse --show-toplevel') return '/repo';
          throw new Error('fatal: index file corrupt');
        },
        statBatch: async () => new Map(),
        mkdtemp: async () => '/tmp/enso-checkpoint-x',
        rmrf: async () => {},
        join: (...parts) => parts.join('/'),
      };
      const manager = new CheckpointManager('/repo', 's1', () => ({}), host);

      await manager.ensureTurnCheckpoint('write');

      expect(warn.mock.calls.flat().join(' ')).toContain('fatal: index file corrupt');
    } finally {
      warn.mockRestore();
    }
  });

  // 读不到快照列表(例如超过 git 输出上限)不是「目标之后没写过盘」:返回 false 等于告诉调用方
  // 工作树已是目标状态,回退照常完成、文件却没还原,连一行日志都没有
  it('restoreForEntry:快照列表读失败时抛错,不当成无需还原', async () => {
    const host: CheckpointHost = {
      ...localCheckpointHost,
      git: (cmd, cwd, opts) =>
        cmd.startsWith('for-each-ref')
          ? Promise.reject(new Error('git for-each-ref produced more than 64 MiB of output'))
          : localCheckpointHost.git(cmd, cwd, opts),
    };
    const manager = new CheckpointManager(root, 's1', () => ({}), host);

    await expect(manager.restoreForEntry('e1', 1000)).rejects.toThrow('64 MiB');
  });

  it('非 git 目录静默降级,不抛错', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'enso-cp-plain-'));
    try {
      const manager = new CheckpointManager(plain, 's1', () => ({}));
      await expect(manager.ensureTurnCheckpoint('write')).resolves.toBeUndefined();
      expect(await manager.restoreForEntry('e1', 1000)).toBe(false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  // 真实场景:用户 merge 出冲突后让 agent 帮忙解,冲突期间每轮快照都失败,
  // 3 轮后整个会话永久停用快照,冲突解完也回不来
  it('有未解决冲突时跳过本轮快照且不累计失败,冲突解完照常快照', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      runGit(root, 'checkout', '-q', '-b', 'side');
      writeFileSync(join(root, 'a.txt'), 'side\n');
      runGit(root, 'commit', '-q', '-am', 'side');
      runGit(root, 'checkout', '-q', 'main');
      writeFileSync(join(root, 'a.txt'), 'main\n');
      runGit(root, 'commit', '-q', '-am', 'main');
      expect(() => runGit(root, 'merge', '-q', 'side')).toThrow();
      const manager = new CheckpointManager(root, 's1', () => ({}));
      for (let i = 0; i < 4; i++) {
        manager.resetTurn();
        await manager.ensureTurnCheckpoint('write');
      }
      expect(await loadAllCheckpoints(root, 's1')).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();

      writeFileSync(join(root, 'a.txt'), 'resolved\n');
      runGit(root, 'add', 'a.txt');
      manager.resetTurn();
      await manager.ensureTurnCheckpoint('write');
      expect(await loadAllCheckpoints(root, 's1')).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('index.lock 冲突时短暂重试一次', async () => {
    let locked = true;
    const host: CheckpointHost = {
      ...localCheckpointHost,
      git: async (cmd, cwd, opts) => {
        if (cmd === 'write-tree' && !opts?.env && locked) {
          locked = false;
          throw new Error(
            `fatal: Unable to create '${root}/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository`
          );
        }
        return localCheckpointHost.git(cmd, cwd, opts);
      },
    };
    const manager = new CheckpointManager(root, 's1', () => ({}), host);
    await manager.ensureTurnCheckpoint('write');
    expect(await loadAllCheckpoints(root, 's1')).toHaveLength(1);
  });

  // 真实场景:会话所在的 worktree 刚被删掉,之后每轮都报 spawn git ENOENT
  it('工作目录已被删除时静默跳过,不刷 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gone = mkdtempSync(join(tmpdir(), 'enso-cp-gone-'));
    try {
      cpSync(root, gone, { recursive: true });
      const manager = new CheckpointManager(gone, 's1', () => ({}));
      await manager.ensureTurnCheckpoint('write');
      rmSync(gone, { recursive: true, force: true });
      for (let i = 0; i < 3; i++) {
        manager.resetTurn();
        await manager.ensureTurnCheckpoint('write');
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      rmSync(gone, { recursive: true, force: true });
    }
  });
});

describe('git 输出上限', () => {
  // 无上限时 `for-each-ref --format=%(contents)` 会把每条 message 拼成一个串,
  // 累积到 V8 单串上限就在 data 监听里抛 RangeError: Invalid string length,worker 直接退出。
  it.skipIf(process.platform === 'win32')(
    '输出超过上限时整条命令失败,错误里带上限与已读字节数',
    async () => {
      const bin = mkdtempSync(join(tmpdir(), 'enso-cp-fakegit-'));
      const bytes = GIT_OUTPUT_MAX_BYTES + 1024;
      writeFileSync(join(bin, 'git'), `#!/bin/sh\nhead -c ${bytes} /dev/zero | tr '\\0' x\n`, {
        mode: 0o755,
      });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      try {
        const error = await git('for-each-ref --format=%(refname)', root).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(RangeError);
        const message = (error as Error).message;
        expect(message).toContain('produced more than 64 MiB of output');
        // 报出的是真实读到的字节数:不小于发出的量,且没有无限增长
        const reported = Number(/\((\d+) bytes read\)/.exec(message)?.[1]);
        expect(reported).toBeGreaterThanOrEqual(bytes);
        expect(reported).toBeLessThan(bytes + GIT_OUTPUT_MAX_BYTES);
      } finally {
        vi.unstubAllEnvs();
        rmSync(bin, { recursive: true, force: true });
      }
    }
  );

  // 管道按块交付:一个多字节字符的字节可能落在两个 data 块里。逐块转字符串会把它拆成两个 U+FFFD,
  // 快照 message 里的未跟踪名单就对不上真实文件名,还原时 safeClean 会把这个本该保留的文件删掉
  it.skipIf(process.platform === 'win32')('多字节字符跨块到达时输出原样还原', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'enso-cp-fakegit-'));
    // 「中」= E4 B8 AD:第一个字节和后两个字节分两次写,中间停一下让它们成为两个 data 块
    writeFileSync(
      join(bin, 'git'),
      "#!/bin/sh\nprintf 'a\\344'\nsleep 0.3\nprintf '\\270\\255b'\n",
      {
        mode: 0o755,
      }
    );
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    try {
      expect(await git('status', root)).toBe('a中b');
    } finally {
      vi.unstubAllEnvs();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  // status 读不全(超限或别的失败)时若当作「工作树干净」:快照里没有改动、未跟踪名单为空,
  // 回退时 reset --hard 抹掉未提交改动、safeClean 删掉全部未跟踪文件。宁可这一轮没有快照
  it('status 失败时不打快照,而不是记一个空工作树', async () => {
    writeFileSync(join(root, 'keep.txt'), 'user work\n');
    const host: CheckpointHost = {
      ...localCheckpointHost,
      git: (cmd, cwd, opts) =>
        cmd.startsWith('status')
          ? Promise.reject(new Error('git status produced more than 64 MiB of output'))
          : localCheckpointHost.git(cmd, cwd, opts),
    };

    await expect(
      createCheckpoint({ root, id: 'tool-s1-1', sessionId: 's1', trigger: 'tool' }, host)
    ).rejects.toThrow('64 MiB');
    expect(runGit(root, 'for-each-ref', 'refs/enso-checkpoints/')).toBe('');
  });

  it('裁剪与过期清理只读 ref 名与 committer date,不取 commit message', async () => {
    const now = Math.floor(Date.now() / 1000);
    const gitFn = vi.fn(async (cmd: string) => {
      if (cmd.startsWith('for-each-ref')) {
        // message 里内联完整未跟踪文件列表:取回它就是那条会崩的路径
        expect(cmd).not.toContain('contents');
        expect(cmd).toContain('committerdate');
        return [
          `refs/enso-checkpoints/tool-s1-1\0${now}\0`,
          `refs/enso-checkpoints/tool-s1-2\0${now}\0`,
          `refs/enso-checkpoints/before-restore-s1-3\0${now}\0`,
          `refs/enso-checkpoints/tool-s2-4\0${now}\0`,
        ].join('');
      }
      if (cmd.startsWith('update-ref -d')) return '';
      throw new Error(`unexpected git ${cmd}`);
    });
    const host = stubHost(gitFn);

    // 只裁本会话最旧的 tool 快照:不动 before-restore,不动别的会话
    expect(await pruneCheckpoints('/repo', 's1', 1, host)).toBe(1);
    expect(
      gitFn.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith('update-ref'))
    ).toEqual(['update-ref -d refs/enso-checkpoints/tool-s1-1']);
  });

  it('ref 名解析:trigger / sessionId / 时刻,解析不出来的名字返回 null', () => {
    expect(parseCheckpointRefName('tool-abc-1700000000000')).toEqual({
      id: 'tool-abc-1700000000000',
      sessionId: 'abc',
      trigger: 'tool',
      timestamp: 1700000000000,
    });
    expect(parseCheckpointRefName('before-restore-a-b-1700000000000')).toMatchObject({
      sessionId: 'a-b',
      trigger: 'before-restore',
    });
    expect(parseCheckpointRefName('tool-abc')).toBeNull();
    expect(parseCheckpointRefName('nonsense')).toBeNull();
  });
});

describe('未跟踪名单只存摘要', () => {
  /** 每个目录少于 MAX_UNTRACKED_DIR_FILES(200),否则整目录被跳过、名单根本进不了 message */
  const fillUntracked = (dirs: number, per: number) => {
    for (let d = 0; d < dirs; d++) {
      const dir = join(root, `gen-${d}`);
      mkdirSync(dir);
      for (let f = 0; f < per; f++) writeFileSync(join(dir, `f-${f}.txt`), 'x\n');
    }
  };

  it('超过上限时 message 只留前 N 条并记下总数,不再随未跟踪文件数膨胀', async () => {
    fillUntracked(12, 90);
    const total = 12 * 90;

    const cp = await createCheckpoint({
      root,
      id: 'tool-s1-big',
      sessionId: 's1',
      trigger: 'tool',
    });
    expect(cp.preexistingUntrackedFiles).toHaveLength(total);
    expect(cp.untrackedTruncated).toBe(true);

    const stored = await loadCheckpointFromRef(root, 'tool-s1-big');
    expect(stored?.untrackedCount).toBe(total);
    expect(stored?.untrackedTruncated).toBe(true);
    expect(stored?.preexistingUntrackedFiles).toHaveLength(MAX_INLINE_UNTRACKED);

    // 旧实现每条 message 都内联全量名单(未跟踪文件多时约 1MB),上千条 ref 就是几百 MB
    const message = runGit(root, 'cat-file', 'commit', 'refs/enso-checkpoints/tool-s1-big');
    expect(message.length).toBeLessThan(64 * 1024);
  });

  // 截断的只是 message 里的名单;快照前的未跟踪文件全在快照树里,还原后都在 index 中,
  // 不会被当成「快照后新建」。回退仍要删掉快照后新建的文件,且不碰名单外的旧文件
  it('名单被截断时还原仍删快照后新建的文件,名单外的旧未跟踪文件全部保留', async () => {
    fillUntracked(12, 90);
    await createCheckpoint({ root, id: 'tool-s1-big2', sessionId: 's1', trigger: 'tool' });
    const stored = await loadCheckpointFromRef(root, 'tool-s1-big2');
    expect(stored?.untrackedTruncated).toBe(true);
    if (!stored) throw new Error('checkpoint ref not found');

    writeFileSync(join(root, 'a.txt'), 'v2\n');
    writeFileSync(join(root, 'created-after.txt'), 'new\n');

    await restoreCheckpoint(root, stored);

    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(existsSync(join(root, 'created-after.txt'))).toBe(false);
    for (let d = 0; d < 12; d++) {
      for (let f = 0; f < 90; f++) {
        expect(existsSync(join(root, `gen-${d}`, `f-${f}.txt`))).toBe(true);
      }
    }
  });
});

describe('清理只靠 ref 名,不读 commit message', () => {
  const now = Math.floor(Date.now() / 1000);
  const old = now - 30 * 24 * 60 * 60;
  /** 一次读回所有 message 正是把 worker 打崩的那条路径:这里一旦取 contents 就失败 */
  const fakeGit = () =>
    vi.fn(async (cmd: string) => {
      if (cmd.startsWith('for-each-ref')) {
        expect(cmd).not.toContain('contents');
        expect(cmd).toContain('committerdate');
        return [
          `refs/enso-checkpoints/tool-s1-${old}\0${old}\0`,
          `refs/enso-checkpoints/tool-s2-${now}\0${now}\0`,
        ].join('');
      }
      if (cmd.startsWith('update-ref -d')) return '';
      throw new Error(`unexpected git ${cmd}`);
    });
  const deleted = (gitFn: ReturnType<typeof fakeGit>) =>
    gitFn.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith('update-ref'));

  it('过期清理与仓库上限都能在「内容读不动」时删掉过期 ref', async () => {
    const staleGit = fakeGit();
    expect(await pruneStaleCheckpoints('/repo', undefined, stubHost(staleGit))).toBe(1);
    expect(deleted(staleGit)).toEqual([`update-ref -d refs/enso-checkpoints/tool-s1-${old}`]);

    const cappedGit = fakeGit();
    expect(await pruneRepositoryCheckpoints('/repo', 1, stubHost(cappedGit))).toBe(1);
    expect(deleted(cappedGit)).toEqual([`update-ref -d refs/enso-checkpoints/tool-s1-${old}`]);
  });

  it('仓库上限是额外的跨会话安全阀,不是把每会话 50 改大', () => {
    expect(DEFAULT_MAX_CHECKPOINTS).toBe(50);
    expect(MAX_CHECKPOINTS_PER_REPO).toBeGreaterThan(DEFAULT_MAX_CHECKPOINTS);
  });

  // 会话一就绪就会跑这条清理(supervisor 调 cleanupOldSessions),
  // 所以它读不了 message 只是清理失效,一读就崩才是「0 步就崩」
  it('会话启动时的清理不读 message,也不往外抛', async () => {
    const calls: string[] = [];
    const host = stubHost(async (cmd) => {
      calls.push(cmd);
      expect(cmd).not.toContain('contents');
      if (cmd.startsWith('rev-parse --show-toplevel')) return '/repo';
      if (cmd.startsWith('for-each-ref')) return `refs/enso-checkpoints/tool-s1-${old}\0${old}\0`;
      return '';
    });
    const manager = new CheckpointManager('/repo', 's1', () => ({}), host);

    manager.cleanupOldSessions();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(calls.some((cmd) => cmd.startsWith('for-each-ref'))).toBe(true);
  });
});

describe('checkpoint 的 git 走宿主解析出的命令', () => {
  // 没装命令行工具的 Mac 上，解析结果是必然 ENOENT 的哨兵。checkpoint 若仍按 PATH 跑 git，
  // 就会执行 /usr/bin/git 占位程序，每次打开会话都弹一次安装窗。
  afterEach(() => setGitExecutablePath(undefined));

  it('解析结果是缺 git 哨兵时报 ENOENT，不去执行 PATH 上的 git', async () => {
    setGitExecutablePath(MACOS_GIT_MISSING_COMMAND);
    const cwd = mkdtempSync(join(tmpdir(), 'enso-cp-nogit-'));
    try {
      await expect(git('rev-parse --show-toplevel', cwd)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
