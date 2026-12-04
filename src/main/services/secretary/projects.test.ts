// 秘书项目工具：确认前不写盘，确认后才建目录、登记并加入可见项目。
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseProfile } from '@shared/secretary/parse';
import type { SecretaryProfile, SecretaryProposal } from '@shared/types/secretary';
import { afterEach, describe, expect, it } from 'vitest';
import { confirmProject, gitInitDirectory, type ProjectPorts, projectHandlers } from './projects';
import { saveProposalRecord } from './proposals';
import { proposalUpdate } from './results';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

function git(args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: GIT_ENV, timeout: 30_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function baseProfile(patch: Partial<SecretaryProfile> = {}): SecretaryProfile {
  const dir = patch.defaultProjectDir;
  const parsed = parseProfile({ visibleProjectIds: [], ...patch });
  if (!parsed) throw new Error('profile');
  if (dir) parsed.defaultProjectDir = dir;
  return parsed;
}

interface World {
  root: string;
  home: string;
  userData: string;
  parent: string;
  ports: ProjectPorts;
  proposals: () => SecretaryProposal[];
  projectCount: () => number;
  profileWrites: () => number;
  profile: () => SecretaryProfile | null;
  audits: () => string;
  cloneCalls: () => number;
  setProfile: (profile: SecretaryProfile | null) => void;
}

function world(patch: Partial<SecretaryProfile> = {}): World {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'enso-proj-')));
  roots.push(root);
  const home = path.join(root, 'home');
  const userData = path.join(root, 'userData');
  const parent = path.join(root, 'parent');
  mkdirSync(home);
  mkdirSync(userData);
  mkdirSync(parent);
  let current: SecretaryProfile | null = baseProfile(patch);
  let writes = 0;
  let seq = 0;
  let clones = 0;
  const projects = new Map<string, { projectId: string; canonicalPath: string; state: string }>();
  const file = {
    version: 1 as const,
    dispatched: {},
    named: [],
    proposals: {} as Record<string, SecretaryProposal>,
    outbox: [],
  };
  const audits: unknown[] = [];
  const ports: ProjectPorts = {
    home,
    userData,
    now: () => 1_700_000_000_000,
    newId: () => `prop-${++seq}`,
    profile: () => current,
    findProject: (canonicalPath) => {
      for (const project of projects.values()) {
        if (project.canonicalPath === canonicalPath && project.state === 'active') {
          return { projectId: project.projectId, state: project.state };
        }
      }
      return null;
    },
    createProject: async (targetPath) => {
      const canonicalPath = realpathSync(targetPath);
      for (const project of projects.values()) {
        if (project.canonicalPath === canonicalPath) return { projectId: project.projectId };
      }
      const projectId = `p${projects.size + 1}`;
      projects.set(projectId, { projectId, canonicalPath, state: 'active' });
      return { projectId };
    },
    saveProposal: async (proposal) => {
      const { saved } = saveProposalRecord(file, proposal);
      return saved;
    },
    audit: (entry) => {
      audits.push(entry);
    },
    cloneRepo: async ({ parentDir, name }) => {
      clones += 1;
      await git(['clone', path.join(root, 'bare.git'), name], parentDir);
    },
    gitInit: gitInitDirectory,
    applyProfile: async (draft) => {
      if (!current) current = baseProfile();
      if (draft.visibleProjectIds) {
        current = { ...current, visibleProjectIds: draft.visibleProjectIds };
        writes += 1;
      }
      if ('defaultProjectDir' in draft) {
        const next = { ...current };
        if (draft.defaultProjectDir) next.defaultProjectDir = draft.defaultProjectDir;
        else delete next.defaultProjectDir;
        current = next;
        writes += 1;
      }
      return { ok: true };
    },
  };
  return {
    root,
    home,
    userData,
    parent,
    ports,
    proposals: () => Object.values(file.proposals),
    projectCount: () => projects.size,
    profileWrites: () => writes,
    profile: () => current,
    audits: () => JSON.stringify(audits),
    cloneCalls: () => clones,
    setProfile: (profile) => {
      current = profile;
    },
  };
}

const ctx = { secretaryConversationId: 'sec-1' };

describe('project_create / project_clone 没有位置时不猜', () => {
  it('没传 parentDir、档案也没有默认位置时拒绝，并且不建卡', async () => {
    const w = world();
    const handlers = projectHandlers(w.ports);
    for (const result of [
      await handlers.project_create({ name: 'demo' }, ctx),
      await handlers.project_clone({ url: 'https://example.com/demo.git' }, ctx),
    ]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.startsWith('default-project-dir-missing:')).toBe(true);
    }
    expect(w.proposals()).toEqual([]);
    expect(w.projectCount()).toBe(0);
    expect(readdirSync(w.parent)).toEqual([]);
  });
});

describe('确认前不写盘，确认后才落地', () => {
  it('open / create / clone 都只回确认卡', async () => {
    const w = world();
    w.setProfile(baseProfile({ defaultProjectDir: w.parent, visibleProjectIds: [] }));
    const existing = path.join(w.parent, 'already');
    mkdirSync(existing);
    const handlers = projectHandlers(w.ports);

    const opened = await handlers.project_open({ path: existing }, ctx);
    const created = await handlers.project_create({ name: 'fresh', gitInit: true }, ctx);
    const cloned = await handlers.project_clone({ url: 'https://example.com/widget.git' }, ctx);

    for (const result of [opened, created, cloned]) {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result).toMatchObject({ status: 'awaiting_confirmation' });
      }
    }
    expect(existsSync(path.join(w.parent, 'fresh'))).toBe(false);
    expect(existsSync(path.join(w.parent, 'widget'))).toBe(false);
    expect(w.projectCount()).toBe(0);
    expect(w.cloneCalls()).toBe(0);
    expect(w.proposals()).toHaveLength(3);
  });

  it('确认创建后目录、git 和可见项目都齐，全部可见时不改档案', async () => {
    const w = world();
    w.setProfile(baseProfile({ defaultProjectDir: w.parent, visibleProjectIds: ['keep'] }));
    const handlers = projectHandlers(w.ports);
    const proposed = await handlers.project_create({ name: 'fresh', gitInit: true }, ctx);
    expect(proposed.ok).toBe(true);
    const proposal = w.proposals()[0];
    expect(proposal?.kind).toBe('project');
    if (proposal?.kind !== 'project') return;
    const confirmed = await confirmProject(w.ports, proposal);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(existsSync(path.join(w.parent, 'fresh', '.git'))).toBe(true);
    expect(confirmed.projectId).toBe('p1');
    expect(confirmed.path).toBe(realpathSync(path.join(w.parent, 'fresh')));
    expect(w.profile()?.visibleProjectIds).toEqual(['keep', 'p1']);
    const update = proposalUpdate({ ...proposal, status: 'succeeded', projectId: 'p1' }, 2);
    expect(update.text).toContain('p1');

    const all = world();
    all.setProfile(baseProfile({ defaultProjectDir: all.parent, visibleProjectIds: 'all' }));
    const again = await projectHandlers(all.ports).project_create({ name: 'solo' }, ctx);
    expect(again.ok).toBe(true);
    const card = all.proposals()[0];
    if (card?.kind !== 'project') throw new Error('missing card');
    const done = await confirmProject(all.ports, card);
    expect(done.ok).toBe(true);
    expect(all.profileWrites()).toBe(0);
    expect(all.profile()?.visibleProjectIds).toBe('all');
  });

  it('不初始化 git 时不出现 .git', async () => {
    const w = world();
    w.setProfile(baseProfile({ defaultProjectDir: w.parent, visibleProjectIds: [] }));
    const proposed = await projectHandlers(w.ports).project_create(
      { name: 'plain', gitInit: false },
      ctx
    );
    expect(proposed.ok).toBe(true);
    const proposal = w.proposals()[0];
    if (proposal?.kind !== 'project') throw new Error('missing card');
    const confirmed = await confirmProject(w.ports, proposal);
    expect(confirmed.ok).toBe(true);
    expect(existsSync(path.join(w.parent, 'plain'))).toBe(true);
    expect(existsSync(path.join(w.parent, 'plain', '.git'))).toBe(false);
  });
});

describe('打开已有目录', () => {
  it('已经可见的活动项目直接返回，登记不增加；确认两次仍是同一个 id', async () => {
    const w = world();
    const dir = path.join(w.parent, 'mine');
    mkdirSync(dir);
    const registered = await w.ports.createProject(dir);
    w.setProfile(baseProfile({ visibleProjectIds: [registered.projectId] }));
    const handlers = projectHandlers(w.ports);
    const result = await handlers.project_open({ path: dir }, ctx);
    expect(result).toEqual({
      ok: true,
      result: { status: 'exists', projectId: registered.projectId },
    });
    expect(w.proposals()).toEqual([]);
    expect(w.projectCount()).toBe(1);

    w.setProfile(baseProfile({ visibleProjectIds: [] }));
    const hidden = await handlers.project_open({ path: dir }, ctx);
    expect(hidden.ok).toBe(true);
    if (!hidden.ok) return;
    expect(hidden.result).toMatchObject({ status: 'awaiting_confirmation' });
    const proposal = w.proposals()[0];
    if (proposal?.kind !== 'project') throw new Error('missing card');
    const first = await confirmProject(w.ports, proposal);
    const second = await confirmProject(w.ports, proposal);
    expect(first).toEqual(second);
    expect(first.ok && first.projectId).toBe(registered.projectId);
    expect(w.projectCount()).toBe(1);
    expect(w.profile()?.visibleProjectIds).toEqual([registered.projectId]);
  });
});

describe('创建撞上已有内容', () => {
  it('非空目录在提案时拒绝，确认前被写进文件也在执行时拒绝', async () => {
    const w = world();
    w.setProfile(baseProfile({ defaultProjectDir: w.parent, visibleProjectIds: [] }));
    const taken = path.join(w.parent, 'taken');
    mkdirSync(taken);
    writeFileSync(path.join(taken, 'keep.txt'), 'x');
    const handlers = projectHandlers(w.ports);
    const refused = await handlers.project_create({ name: 'taken' }, ctx);
    expect(refused.ok).toBe(false);
    expect(w.proposals()).toEqual([]);
    expect(readFileSync(path.join(taken, 'keep.txt'), 'utf8')).toBe('x');

    const empty = path.join(w.parent, 'empty');
    mkdirSync(empty);
    const proposed = await handlers.project_create({ name: 'empty', gitInit: false }, ctx);
    expect(proposed.ok).toBe(true);
    writeFileSync(path.join(empty, 'late.txt'), 'late');
    const proposal = w.proposals()[0];
    if (proposal?.kind !== 'project') throw new Error('missing card');
    const confirmed = await confirmProject(w.ports, proposal);
    expect(confirmed.ok).toBe(false);
    expect(w.projectCount()).toBe(0);
    expect(existsSync(path.join(empty, 'late.txt'))).toBe(true);
    expect(existsSync(path.join(empty, '.git'))).toBe(false);
  });
});

describe('克隆地址', () => {
  it('拒绝 file、本地路径、http、owner/repo、带凭证和以 - 开头的地址', async () => {
    const w = world();
    w.setProfile(baseProfile({ defaultProjectDir: w.parent, visibleProjectIds: [] }));
    const handlers = projectHandlers(w.ports);
    for (const url of [
      'file:///tmp/repo.git',
      '/tmp/repo.git',
      'http://example.com/repo.git',
      'owner/repo',
      'https://user:tok@host/x.git',
      'https://user@host/x.git',
      'ssh://git:secret@host/x.git',
      '-https://example.com/x.git',
      'git://example.com/x.git',
    ]) {
      const result = await handlers.project_clone({ url }, ctx);
      expect(result.ok, url).toBe(false);
    }
    expect(w.proposals()).toEqual([]);
    expect(w.audits()).not.toContain('tok');
    expect(w.audits()).not.toContain('secret');
    expect(w.cloneCalls()).toBe(0);
  });

  it('用本地裸仓库克隆，不访问网络', async () => {
    const w = world();
    w.setProfile(baseProfile({ defaultProjectDir: w.parent, visibleProjectIds: [] }));
    const seed = path.join(w.root, 'seed');
    mkdirSync(seed);
    await git(['init'], seed);
    writeFileSync(path.join(seed, 'README'), 'hello\n');
    await git(['add', 'README'], seed);
    await git(['commit', '-m', 'init'], seed);
    await git(['clone', '--bare', seed, 'bare.git'], w.root);

    const proposed = await projectHandlers(w.ports).project_clone(
      { url: 'git@example.com:acme/widget.git' },
      ctx
    );
    expect(proposed.ok).toBe(true);
    expect(existsSync(path.join(w.parent, 'widget'))).toBe(false);
    const proposal = w.proposals()[0];
    if (proposal?.kind !== 'project') throw new Error('missing card');
    expect(proposal.draft).toMatchObject({
      action: 'clone',
      url: 'git@example.com:acme/widget.git',
    });
    const confirmed = await confirmProject(w.ports, proposal);
    expect(confirmed.ok).toBe(true);
    expect(readFileSync(path.join(w.parent, 'widget', 'README'), 'utf8')).toBe('hello\n');
    expect(w.cloneCalls()).toBe(1);
    expect(w.projectCount()).toBe(1);
    expect(w.audits()).not.toContain('git@example.com');
  });
});

describe('路径', () => {
  it('拒绝相对路径、应用数据目录和系统目录，~ 按注入的 home 展开', async () => {
    const w = world();
    const handlers = projectHandlers(w.ports);
    const relative = await handlers.project_open({ path: 'projects' }, ctx);
    const inside = await handlers.project_open({ path: path.join(w.userData, 'secret') }, ctx);
    const system = await handlers.project_open({ path: '/usr' }, ctx);
    const root = await handlers.project_open({ path: '/' }, ctx);
    for (const result of [relative, inside, system, root]) expect(result.ok).toBe(false);
    expect(w.proposals()).toEqual([]);

    const linked = path.join(w.home, 'link');
    mkdirSync(path.join(w.userData, 'secret'));
    symlinkSync(path.join(w.userData, 'secret'), linked);
    const escaped = await handlers.project_open({ path: linked }, ctx);
    expect(escaped.ok).toBe(false);

    const apps = path.join(w.home, 'apps');
    mkdirSync(apps);
    const opened = await handlers.project_open({ path: '~/apps' }, ctx);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.result).toMatchObject({ status: 'awaiting_confirmation' });
    const proposal = w.proposals()[0];
    if (proposal?.kind !== 'project') throw new Error('missing card');
    expect(proposal.draft).toMatchObject({ action: 'open', path: realpathSync(apps) });

    const named = await handlers.project_create({ name: '../escape', parentDir: w.parent }, ctx);
    expect(named.ok).toBe(false);
    const dashed = await handlers.project_create({ name: '-rf', parentDir: w.parent }, ctx);
    expect(dashed.ok).toBe(false);
  });
});
