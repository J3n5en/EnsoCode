import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecretaryStoredReport } from '@shared/types/secretary';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDoneReport, type DoneReportDeps } from './doneReport';
import { runGit } from './repoStatus';

const REPORT: SecretaryStoredReport = {
  at: 1,
  text: '完成，PR https://github.com/o/r/pull/7 ，commit: abcdef1',
  images: [],
};

function deps(over: Partial<DoneReportDeps> = {}): DoneReportDeps & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    report: () => REPORT,
    workspace: () => ({ cwd: '/repo' }),
    git: async (_cwd, args) => {
      calls.push(['git', ...args]);
      return { code: 0, stdout: '3\t1\tsrc/from-git.ts\0', stderr: '' };
    },
    gh: async (args) => {
      calls.push(['gh', ...args]);
      return JSON.stringify({
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        state: 'MERGED',
        mergeCommit: { oid: '1234567890abcdef1234567890abcdef12345678' },
        files: [{ path: 'src/a.ts', additions: 2, deletions: 0 }],
      });
    },
    ...over,
  };
}

describe('buildDoneReport', () => {
  it('有 PR 时用 gh 的号、合并 sha 与文件统计，不再跑 git', async () => {
    const d = deps();
    expect(await buildDoneReport('c1', d)).toEqual({
      report: REPORT,
      pr: {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        state: 'MERGED',
        mergeSha: '1234567890abcdef1234567890abcdef12345678',
      },
      files: [{ path: 'src/a.ts', additions: 2, deletions: 0 }],
    });
    expect(d.calls.some((call) => call[0] === 'git')).toBe(false);
  });

  it('gh 不可用时退回汇报里的提交号跑 git show --numstat', async () => {
    const d = deps({ gh: async () => null });
    const result = await buildDoneReport('c1', d);
    expect(result.pr).toBeUndefined();
    expect(result.files).toEqual([{ path: 'src/from-git.ts', additions: 3, deletions: 1 }]);
    expect(d.calls).toContainEqual(['git', 'show', '--numstat', '-z', '--format=', 'abcdef1']);
  });

  it('没有 PR、没有提交号时用 worktree 的起点算改动；什么都拿不到就不给', async () => {
    const plain = { ...REPORT, text: '做完了' };
    const d = deps({
      report: () => plain,
      workspace: () => ({ cwd: '/wt', baseCommit: 'base0001' }),
    });
    expect((await buildDoneReport('c1', d)).files).toHaveLength(1);
    expect(d.calls).toContainEqual(['git', 'diff', '--numstat', '-z', 'base0001', 'HEAD']);
    const none = deps({ report: () => plain, workspace: () => null });
    expect(await buildDoneReport('c1', none)).toEqual({ report: plain });
    const failing = deps({
      report: () => plain,
      workspace: () => ({ cwd: '/wt', baseCommit: 'base0001' }),
      git: async () => ({ code: 128, stdout: '', stderr: 'bad' }),
    });
    expect(await buildDoneReport('c1', failing)).toEqual({ report: plain });
  });
});

const gitSync = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

const head = (cwd: string): string => gitSync(cwd, ['rev-parse', 'HEAD']).trim();

/** UTF-8 字节序列的排序键：逐字节比较，不受 locale 排序影响 */
const byteKeys = (values: readonly string[]): string[] =>
  values.map((value) => Buffer.from(value, 'utf8').toString('hex')).sort();

const roots: string[] = [];
let home = '';

/**
 * 临时仓库：base 提交只有 base.txt 与改名前的文件，后续提交新增 names 并重命名。
 * 返回两次提交的 sha，供 `git show --numstat` 与 `git diff --numstat <base> HEAD` 两条读数路径使用。
 */
function repoFixture(
  names: readonly string[],
  rename: readonly [string, string] | null
): { root: string; base: string; commit: string } {
  const root = mkdtempSync(join(tmpdir(), 'enso-done-report-'));
  roots.push(root);
  gitSync(root, ['init', '-q', '-b', 'main']);
  gitSync(root, ['config', 'user.name', 'test']);
  gitSync(root, ['config', 'user.email', 'test@test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  if (rename) writeFileSync(join(root, rename[0]), 'rename me\n');
  gitSync(root, ['add', '-A']);
  gitSync(root, ['commit', '-q', '-m', 'base']);
  const base = head(root);
  for (const name of names) writeFileSync(join(root, name), 'added\n');
  if (rename) gitSync(root, ['mv', '--', rename[0], rename[1]]);
  gitSync(root, ['add', '-A']);
  gitSync(root, ['commit', '-q', '-m', 'changes']);
  return { root, base, commit: head(root) };
}

/** 走真实 git：show 分支用汇报里的提交号，diff 分支用 worktree 的起点 */
async function reportedFiles(
  root: string,
  mode: 'show' | 'diff',
  refs: { base: string; commit: string }
): Promise<{ path: string; additions: number | null; deletions: number | null }[]> {
  const text = mode === 'show' ? `做完了，commit: ${refs.commit.slice(0, 7)}` : '做完了';
  const result = await buildDoneReport('c1', {
    report: () => ({ at: 1, text, images: [] }),
    workspace: () => (mode === 'show' ? { cwd: root } : { cwd: root, baseCommit: refs.base }),
    git: runGit,
    gh: async () => null,
  });
  return result.files ?? [];
}

describe('buildDoneReport 的改动路径', () => {
  beforeEach(() => {
    // 隔离开发机的全局/系统 git 配置：core.quotePath 决定 git 是否把非 ASCII 路径转义
    home = mkdtempSync(join(tmpdir(), 'enso-done-report-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', home);
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  });

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const names = [
    'PHP-高级实战3251-Web渗透测试.md',
    '带 空格.txt',
    '😀 emoji-测试.txt',
    '日本語のファイル.md',
    `long-${'a'.repeat(200)}.txt`,
  ];

  it.each(['show', 'diff'] as const)(
    'git %s --numstat 的中文/空格/emoji/日文/超长名与重命名，路径与磁盘逐字节一致',
    async (mode) => {
      const fixture = repoFixture(names, ['中文A.md', '中文B.md']);
      const files = await reportedFiles(fixture.root, mode, fixture);
      const paths = files.map((file) => file.path);

      // 改名按新路径一条，与 `git mv 中文A 中文B` 的实际结果一致
      expect(byteKeys(paths)).toEqual(byteKeys([...names, '中文B.md']));
      expect(paths.filter((path) => /^"|\\[0-7]{3}/u.test(path))).toEqual([]);

      // 与 `git ls-files -z`（NUL 分隔、永不加引号）交叉对账：界面上每条路径都能对上磁盘真实文件名
      const listed = gitSync(fixture.root, ['ls-files', '-z']).split('\0').filter(Boolean);
      for (const path of paths) expect(listed).toContain(path);

      for (const file of files.filter((entry) => entry.path !== '中文B.md')) {
        expect([file.additions, file.deletions]).toEqual([1, 0]);
      }
    }
  );

  // Windows 文件名不允许 " \ 与控制字符；这里验证 POSIX 上 git 连这些路径也会加引号
  it.skipIf(process.platform === 'win32')(
    '名字里带引号、反斜杠、换行、制表符时同样是原样文件名',
    async () => {
      const tricky = [
        '引号"在名字里.txt',
        '反斜杠\\在名字里.txt',
        '换行\n在名字里.txt',
        '制表符\t在名字里.txt',
      ];
      const fixture = repoFixture(tricky, null);
      for (const mode of ['show', 'diff'] as const) {
        const paths = (await reportedFiles(fixture.root, mode, fixture)).map((file) => file.path);
        expect(byteKeys(paths)).toEqual(byteKeys(tricky));
        const listed = gitSync(fixture.root, ['ls-files', '-z']).split('\0').filter(Boolean);
        for (const path of paths) expect(listed).toContain(path);
      }
    }
  );
});
