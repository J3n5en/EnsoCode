import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectAuthority } from '../../../shared/types/agent';
import {
  createSessionWorktree,
  deleteUntouchedSessionBranch,
  removeSessionWorktree,
} from '../worktree/service';
import { createSessionFromMain, type SessionFactoryPorts } from './sessionFactory';

// 真实 git 仓库：回滚后分支是否还在，只有 git 说了算
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const runGit = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

let repo: string;
let root: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'enso-rollback-repo-'));
  root = mkdtempSync(join(tmpdir(), 'enso-rollback-root-'));
  runGit(repo, 'init', '-q', '-b', 'main');
  runGit(repo, 'config', 'user.name', 'test');
  runGit(repo, 'config', 'user.email', 'test@test');
  writeFileSync(join(repo, 'a.txt'), 'v1\n');
  runGit(repo, 'add', '.');
  runGit(repo, 'commit', '-q', '-m', 'init');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

function gitPorts(spawnOk: () => boolean): SessionFactoryPorts {
  let seq = 0;
  const project: ProjectAuthority = {
    projectId: 'proj-1',
    canonicalPath: repo,
    kind: 'local',
    state: 'active',
    version: 1,
  };
  return {
    project: (id) => (id === project.projectId ? project : undefined),
    createConversation: (projectId) => ({
      conversationId: `conv-${++seq}`,
      projectId,
      kind: 'root',
      lifecycle: 'draft',
      version: 1,
    }),
    removeConversation: () => undefined,
    defaults: () => ({
      ok: true,
      value: {
        providerId: 'p',
        modelId: 'm1',
        reasoningEnabled: true,
        thinkingLevel: 'medium',
        approvalMode: 'assistant',
      },
    }),
    createWorktree: (conversationId, projectId, base) =>
      createSessionWorktree({ repoPath: repo, conversationId, projectId, root, ...base }),
    removeWorktree: (record) => removeSessionWorktree(record),
    deleteUntouchedBranch: (record) => deleteUntouchedSessionBranch(record),
    writeRow: () => undefined,
    removeRow: () => undefined,
    spawn: async () => (spawnOk() ? { ok: true } : { ok: false, error: 'spawn boom' }),
    release: async () => undefined,
    prompt: () => ({ ok: true }),
    imageInput: async () => false,
    newId: () => 'delivery-1',
    now: () => 1,
  };
}

const branches = (): string[] =>
  runGit(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();

describe('createSessionFromMain 启动失败回滚', () => {
  it('删掉本次新建的分支：同名分支马上能再派一次', async () => {
    let spawnOk = false;
    const ports = gitPorts(() => spawnOk);
    const request = { projectId: 'proj-1', prompt: '修 bug', worktree: true, branch: 'fix/retry' };

    expect(await createSessionFromMain(ports, request)).toEqual({
      ok: false,
      error: 'spawn boom',
    });
    expect(branches()).toEqual(['main']);

    spawnOk = true;
    expect(await createSessionFromMain(ports, request)).toMatchObject({ ok: true });
    expect(branches()).toEqual(['fix/retry', 'main']);
  });

  it('baseRef 指向的已有分支原样保留', async () => {
    runGit(repo, 'branch', 'feature');
    const tip = runGit(repo, 'rev-parse', 'feature');
    const ports = gitPorts(() => false);

    const result = await createSessionFromMain(ports, {
      projectId: 'proj-1',
      prompt: '修 bug',
      worktree: true,
      baseRef: 'feature',
      branch: 'fix/on-feature',
    });

    expect(result).toEqual({ ok: false, error: 'spawn boom' });
    expect(branches()).toEqual(['feature', 'main']);
    expect(runGit(repo, 'rev-parse', 'feature')).toBe(tip);
  });

  it('指定的分支本来就存在：拒绝建会话，已有分支不动', async () => {
    runGit(repo, 'branch', 'taken');
    const tip = runGit(repo, 'rev-parse', 'taken');
    const ports = gitPorts(() => false);

    const result = await createSessionFromMain(ports, {
      projectId: 'proj-1',
      prompt: '修 bug',
      worktree: true,
      branch: 'taken',
    });

    expect(result).toEqual({ ok: false, error: 'branch already exists: taken' });
    expect(branches()).toEqual(['main', 'taken']);
    expect(runGit(repo, 'rev-parse', 'taken')).toBe(tip);
  });
});
