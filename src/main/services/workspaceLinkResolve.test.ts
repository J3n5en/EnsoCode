import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_LINK_BATCH, resolveWorkspaceLinks } from './workspaceLinkResolve';

let root = '';
const temporary = (prefix: string) => realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
const created: string[] = [];

function makeRoot(prefix: string, files: string[], dirs: string[] = []): string {
  const dir = temporary(prefix);
  created.push(dir);
  for (const rel of dirs) mkdirSync(path.join(dir, rel), { recursive: true });
  for (const rel of files) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), '');
  }
  return dir;
}

beforeEach(() => {
  created.length = 0;
  root = makeRoot('link-resolve-', ['src/a.ts', 'top.ts'], ['src/sub']);
});
afterEach(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('resolveWorkspaceLinks', () => {
  it('工作区内：存在的文件/目录返回 workspace 归属，不存在、越界、绝对路径、反斜杠返回 null', async () => {
    const outside = makeRoot('link-out-', ['x.ts']);
    symlinkSync(outside, path.join(root, 'escape'));
    expect(
      await resolveWorkspaceLinks(root, [
        { rel: 'src/a.ts' },
        { rel: 'src/sub' },
        { rel: 'top.ts' },
        { rel: 'oauthProviders.ts' },
        { rel: 'src/missing.ts' },
        { rel: '../x.ts' },
        { rel: '/etc/hosts' },
        { rel: 'escape/x.ts' },
        { rel: 'src\\a.ts' },
        { rel: '' },
        { abs: path.join(root, 'src/a.ts') },
        { abs: path.join(outside, 'x.ts') },
        { abs: 'relative.txt' },
        {},
      ])
    ).toEqual([
      { scope: 'workspace', rel: 'src/a.ts', kind: 'file' },
      { scope: 'workspace', rel: 'src/sub', kind: 'dir' },
      { scope: 'workspace', rel: 'top.ts', kind: 'file' },
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { scope: 'workspace', rel: 'src/a.ts', kind: 'file' },
      null,
      null,
      null,
    ]);
  });

  it('相对路径在本会话工作区没有时，按已注册项目根归属', async () => {
    const other = makeRoot('link-other-', ['src/renderer/App.tsx']);
    expect(
      await resolveWorkspaceLinks(root, [{ rel: 'src/renderer/App.tsx' }], {
        roots: [{ projectId: 'p1', path: other }],
      })
    ).toEqual([{ scope: 'project', projectId: 'p1', rel: 'src/renderer/App.tsx', kind: 'file' }]);
  });

  it('本会话工作区命中优先，同名的别项目文件不参与', async () => {
    const other = makeRoot('link-other-', ['src/a.ts']);
    expect(
      await resolveWorkspaceLinks(root, [{ rel: 'src/a.ts' }], {
        roots: [{ projectId: 'p1', path: other }],
      })
    ).toEqual([{ scope: 'workspace', rel: 'src/a.ts', kind: 'file' }]);
  });

  it('worktree 命中带上它的会话 id，供 renderer 切到同一个工作区', async () => {
    const worktree = makeRoot('link-worktree-', ['src/renderer/App.tsx']);
    expect(
      await resolveWorkspaceLinks(root, [{ rel: 'src/renderer/App.tsx' }], {
        roots: [
          { projectId: 'p1', path: path.join(worktree, 'nope') },
          { projectId: 'p1', path: worktree, conversationId: 'conversation-wt' },
        ],
      })
    ).toEqual([
      {
        scope: 'project',
        projectId: 'p1',
        worktreeConversationId: 'conversation-wt',
        rel: 'src/renderer/App.tsx',
        kind: 'file',
      },
    ]);
  });

  it('多个项目都有同一相对路径时判为歧义，不猜', async () => {
    const first = makeRoot('link-p1-', ['src/dup.ts']);
    const second = makeRoot('link-p2-', ['src/dup.ts']);
    const roots = [
      { projectId: 'p1', path: first },
      { projectId: 'p2', path: second },
    ];
    // 只有一边有时照常命中，不叫歧义
    rmSync(path.join(second, 'src/dup.ts'));
    expect(await resolveWorkspaceLinks(root, [{ rel: 'src/dup.ts' }], { roots })).toEqual([
      { scope: 'project', projectId: 'p1', rel: 'src/dup.ts', kind: 'file' },
    ]);
    writeFileSync(path.join(second, 'src/dup.ts'), '');
    expect(await resolveWorkspaceLinks(root, [{ rel: 'src/dup.ts' }], { roots })).toEqual([
      { scope: 'ambiguous', projectIds: ['p1', 'p2'] },
    ]);
    expect(await resolveWorkspaceLinks(root, [{ rel: 'src/shared.ts' }], { roots })).toEqual([
      null,
    ]);
  });

  it('绝对路径按项目根归属，含 worktree；不属于任何根时返回 null', async () => {
    const other = makeRoot('link-abs-', ['docs/readme.md']);
    const worktree = makeRoot('link-abs-wt-', ['docs/readme.md']);
    const roots = [
      { projectId: 'p1', path: other },
      { projectId: 'p1', path: worktree, conversationId: 'wt' },
    ];
    expect(
      await resolveWorkspaceLinks(root, [{ abs: path.join(other, 'docs/readme.md') }], { roots })
    ).toEqual([{ scope: 'project', projectId: 'p1', rel: 'docs/readme.md', kind: 'file' }]);
    expect(
      await resolveWorkspaceLinks(root, [{ abs: path.join(worktree, 'docs') }], { roots })
    ).toEqual([
      {
        scope: 'project',
        projectId: 'p1',
        worktreeConversationId: 'wt',
        rel: 'docs',
        kind: 'dir',
      },
    ]);
    expect(await resolveWorkspaceLinks(root, [{ abs: '/etc/hosts' }], { roots })).toEqual([null]);
  });

  it('项目根里的软链接指向根外时不认', async () => {
    const other = makeRoot('link-link-', []);
    const outside = makeRoot('link-link-out-', ['secret.ts']);
    symlinkSync(path.join(outside, 'secret.ts'), path.join(other, 'alias.ts'));
    expect(
      await resolveWorkspaceLinks(root, [{ rel: 'alias.ts' }], {
        roots: [{ projectId: 'p1', path: other }],
      })
    ).toEqual([null]);
  });

  it('非字符串与超量条目不处理，结果与输入等长', async () => {
    const links = Array.from({ length: MAX_LINK_BATCH + 5 }, () => ({ rel: 'src/a.ts' }));
    const result = await resolveWorkspaceLinks(root, [42, ...links] as unknown[]);
    expect(result).toHaveLength(MAX_LINK_BATCH);
    expect(result[0]).toBeNull();
    expect(result[1]).toEqual({ scope: 'workspace', rel: 'src/a.ts', kind: 'file' });
  });

  it('超时未完成的条目按打不开处理', async () => {
    const result = await resolveWorkspaceLinks(root, [{ rel: 'src/a.ts' }], { timeoutMs: 0 });
    expect(result).toEqual([null]);
  });

  it('工作区根不存在时全部打不开', async () => {
    expect(await resolveWorkspaceLinks(path.join(root, 'nope'), [{ rel: 'src/a.ts' }])).toEqual([
      null,
    ]);
  });
});
