import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeRemoteProjectPath, SourceAuthorityRegistry } from './sourceAuthorityRegistry';

const roots: string[] = [];
const temporary = () => {
  const root = path.join(process.cwd(), 'temp', `source-authority-${crypto.randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SourceAuthorityRegistry', () => {
  const botId = '33333333-3333-4333-8333-333333333333';
  const chatId = '44444444-4444-4444-8444-444444444444';

  it('bot-home 项目由 Main 幂等登记，renderer 投影与 renderer 操作都看不到它', () => {
    const root = temporary();
    const changes: unknown[] = [];
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
      onChanged: (projection) => changes.push(projection),
    });
    const home = path.join(root, 'bots', botId, 'workspace');
    const first = registry.ensureBotHomeProject(home);
    expect(first?.kind).toBe('bot-home');
    expect(registry.ensureBotHomeProject(home)?.projectId).toBe(first?.projectId);
    if (!first) return;

    const local = registry.createProject({ requestId: 'p', path: home });
    expect(local.accepted && local.value.projectId).not.toBe(first.projectId);

    expect(registry.rendererProjection().projects.map((p) => p.kind)).not.toContain('bot-home');
    expect(changes.at(-1)).toEqual(registry.rendererProjection());
    expect(
      registry.createConversation({ requestId: 'c', projectId: first.projectId, projectVersion: 1 })
        .accepted
    ).toBe(false);
    expect(
      registry.selectProject({ requestId: 's', projectId: first.projectId, version: 1 }).accepted
    ).toBe(false);
    expect(
      registry.removeProject({ requestId: 'r', projectId: first.projectId, version: 1 }).accepted
    ).toBe(false);
  });

  it('scratch 项目由 Main 幂等登记，renderer 不能创建或删除，但可以选中和建会话', () => {
    const root = temporary();
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
    });
    const dir = path.join(root, 'scratch');
    const first = registry.ensureScratchProject(dir);
    expect(first?.kind).toBe('scratch');
    expect(registry.ensureScratchProject(dir)?.projectId).toBe(first?.projectId);
    if (!first) return;

    expect(registry.rendererProjection().projects.map((project) => project.kind)).toContain(
      'scratch'
    );
    expect(registry.createProject({ requestId: 'p', path: dir, kind: 'scratch' }).accepted).toBe(
      false
    );
    expect(
      registry.selectProject({ requestId: 's', projectId: first.projectId, version: 1 }).accepted
    ).toBe(true);
    expect(
      registry.removeProject({ requestId: 'r', projectId: first.projectId, version: 1 }).accepted
    ).toBe(false);
    const conversation = registry.createConversation({
      requestId: 'c',
      projectId: first.projectId,
      projectVersion: 1,
    });
    expect(conversation.accepted).toBe(true);
  });

  it('secretary 项目由 Main 幂等登记，renderer 不能创建或删除，但可以选中和建会话', () => {
    const root = temporary();
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
    });
    const dir = path.join(root, 'secretary', 'workspace');
    const first = registry.ensureSecretaryProject(dir);
    expect(first?.kind).toBe('secretary');
    expect(registry.ensureSecretaryProject(dir)?.projectId).toBe(first?.projectId);
    if (!first) return;

    expect(registry.rendererProjection().projects.map((project) => project.kind)).toContain(
      'secretary'
    );
    expect(registry.createProject({ requestId: 'p', path: dir, kind: 'secretary' }).accepted).toBe(
      false
    );
    expect(
      registry.selectProject({ requestId: 's', projectId: first.projectId, version: 1 }).accepted
    ).toBe(true);
    expect(
      registry.removeProject({ requestId: 'r', projectId: first.projectId, version: 1 }).accepted
    ).toBe(false);
    expect(
      registry.createConversation({ requestId: 'c', projectId: first.projectId, projectVersion: 1 })
        .accepted
    ).toBe(true);
  });

  it('bot 会话只由 Main 创建/结束，renderer 投影和通用会话操作拒绝它', () => {
    const root = temporary();
    const registryFile = path.join(root, 'registry.json');
    const registry = new SourceAuthorityRegistry({ registryFile });
    const project = registry.ensureBotHomeProject(path.join(root, 'home'));
    if (!project) throw new Error('no project');
    const conversation = registry.createBotConversation(project.projectId, { botId, chatId });
    expect(conversation?.bot).toEqual({ botId, chatId });
    if (!conversation) return;
    expect(registry.projection().conversations).toHaveLength(1);
    expect(registry.rendererProjection().conversations).toHaveLength(0);
    expect(registry.botConversations().map((c) => c.conversationId)).toEqual([
      conversation.conversationId,
    ]);

    const request = {
      requestId: 'x',
      conversationId: conversation.conversationId,
      version: conversation.version,
    };
    expect(registry.selectConversation(request).accepted).toBe(false);
    expect(registry.endConversation(request).accepted).toBe(false);
    expect(registry.removeConversation(request).accepted).toBe(false);
    expect(
      registry.updateSelection({ ...request, selection: { providerId: 'p', modelId: 'm' } })
        .accepted
    ).toBe(false);

    const reloaded = new SourceAuthorityRegistry({ registryFile });
    expect(reloaded.conversation(conversation.conversationId)?.bot).toEqual({ botId, chatId });

    expect(registry.endBotConversation(conversation.conversationId)?.lifecycle).toBe('ended');
    expect(registry.removeBotConversation(conversation.conversationId)?.conversationId).toBe(
      conversation.conversationId
    );
    expect(registry.conversation(conversation.conversationId)).toBeUndefined();
  });

  it('结束的 bot 会话可由 Main 重新打开；项目不可用或非 bot 会话拒绝', () => {
    const root = temporary();
    const registryFile = path.join(root, 'r.json');
    const registry = new SourceAuthorityRegistry({ registryFile });
    const home = registry.ensureBotHomeProject(path.join(root, 'home'));
    if (!home) throw new Error('no project');
    const draft = registry.createBotConversation(home.projectId, { botId, chatId });
    const ready = registry.createBotConversation(home.projectId, { botId, chatId });
    if (!draft || !ready) throw new Error('no conversation');
    registry.markReady(ready.conversationId, path.join(root, 's.jsonl'), {
      providerId: 'p',
      modelId: 'm',
    });
    registry.endBotConversation(draft.conversationId);
    registry.endBotConversation(ready.conversationId);

    expect(registry.reopenBotConversation(draft.conversationId)?.lifecycle).toBe('draft');
    const reopened = registry.reopenBotConversation(ready.conversationId);
    expect(reopened?.lifecycle).toBe('ready');
    expect(reopened?.sessionFile).toBe(path.join(root, 's.jsonl'));
    expect(
      new SourceAuthorityRegistry({ registryFile }).conversation(ready.conversationId)?.lifecycle
    ).toBe('ready');
    expect(registry.reopenBotConversation('missing')).toBeUndefined();

    registry.endBotConversation(ready.conversationId);
    expect(registry.removeBotHomeProject(home.projectId)).toBe(true);
    expect(registry.reopenBotConversation(ready.conversationId)).toBeUndefined();
    expect(registry.conversation(ready.conversationId)?.lifecycle).toBe('ended');
  });

  it('Main 移除 bot-home 项目时结束其会话；bot 会话也可挂在本地 Code 项目下', () => {
    const root = temporary();
    const registry = new SourceAuthorityRegistry({ registryFile: path.join(root, 'r.json') });
    const home = registry.ensureBotHomeProject(path.join(root, 'home'));
    if (!home) throw new Error('no project');
    const conversation = registry.createBotConversation(home.projectId, { botId, chatId });
    expect(registry.removeBotHomeProject(home.projectId)).toBe(true);
    expect(registry.conversation(conversation!.conversationId)?.lifecycle).toBe('ended');
    expect(registry.createBotConversation(home.projectId, { botId, chatId })).toBeUndefined();

    const codePath = path.join(root, 'code');
    mkdirSync(codePath);
    const code = registry.createProject({ requestId: 'p', path: codePath });
    if (!code.accepted) throw new Error('no code project');
    expect(registry.removeBotHomeProject(code.value.projectId)).toBe(false);
    expect(registry.createBotConversation(code.value.projectId, { botId, chatId })?.projectId).toBe(
      code.value.projectId
    );
  });

  it('atomically owns project/conversation target and ignores later generic settings forgery', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const projectId = '11111111-1111-4111-8111-111111111111';
    const conversationId = '22222222-2222-4222-8222-222222222222';
    const settingsState = { projects: [{ id: projectId, path: projectPath }] };
    const settings: Record<string, unknown> = {
      'enso-settings': { state: settingsState },
      'enso-conversations': {
        state: { conversations: { [conversationId]: { projectId } } },
      },
    };
    const registryFile = path.join(root, 'agent', 'source-registry.json');
    const registry = new SourceAuthorityRegistry({ registryFile, legacySettings: () => settings });
    expect(registry.conversation(conversationId)?.projectId).toBe(projectId);

    settingsState.projects = [{ id: projectId, path: '/tmp/forged-target' }];
    expect(registry.project(projectId)?.canonicalPath).toBe(projectPath);
    expect(readFileSync(registryFile, 'utf8')).not.toContain('forged-target');
  });

  it('uses Main ids, versions, and prevents stale mutations from reviving ended roots', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const ids = ['project-main', 'conversation-main'];
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
      randomUuid: () => ids.shift()!,
    });
    const project = registry.createProject({ requestId: 'p', path: projectPath });
    expect(project.accepted).toBe(true);
    if (!project.accepted) return;
    const conversation = registry.createConversation({
      requestId: 'c',
      projectId: project.value.projectId,
      projectVersion: project.value.version,
    });
    expect(conversation.accepted).toBe(true);
    if (!conversation.accepted) return;
    const ended = registry.endConversation({
      requestId: 'e',
      conversationId: conversation.value.conversationId,
      version: conversation.value.version,
    });
    expect(ended.accepted).toBe(true);
    expect(
      registry.updateSelection({
        requestId: 'stale',
        conversationId: conversation.value.conversationId,
        version: conversation.value.version,
        selection: { providerId: 'forged', modelId: 'forged' },
      })
    ).toEqual({ accepted: false, error: 'Conversation authority is stale or unavailable.' });
  });

  it('persists forkedFrom across create, markReady, and reload', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const registryFile = path.join(root, 'registry.json');
    const ids = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ];
    const registry = new SourceAuthorityRegistry({
      registryFile,
      randomUuid: () => ids.shift()!,
    });
    const project = registry.createProject({ requestId: 'p', path: projectPath });
    expect(project.accepted).toBe(true);
    if (!project.accepted) return;
    const source = registry.createConversation({
      requestId: 'c1',
      projectId: project.value.projectId,
      projectVersion: project.value.version,
    });
    expect(source.accepted).toBe(true);
    if (!source.accepted) return;
    const origin = {
      conversationId: source.value.conversationId,
      entryId: 'leaf-1',
    };
    const branched = registry.createConversation({
      requestId: 'c2',
      projectId: project.value.projectId,
      projectVersion: project.value.version,
      forkedFrom: origin,
    });
    expect(branched.accepted).toBe(true);
    if (!branched.accepted) return;
    expect(branched.value.forkedFrom).toEqual(origin);
    registry.markReady(
      branched.value.conversationId,
      '/tmp/branch.jsonl',
      { providerId: 'p', modelId: 'm' },
      { conversationId: source.value.conversationId, entryId: 'leaf-2' }
    );
    const reloaded = new SourceAuthorityRegistry({ registryFile });
    expect(reloaded.conversation(branched.value.conversationId)?.forkedFrom).toEqual({
      conversationId: source.value.conversationId,
      entryId: 'leaf-2',
    });
  });

  it('skips legacy session files outside the safe session root', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    const sessions = path.join(root, 'agent', 'sessions');
    mkdirSync(projectPath);
    mkdirSync(sessions, { recursive: true });
    const outside = path.join(root, 'outside.jsonl');
    writeFileSync(outside, '{}\n');
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
      safeSessionRoot: sessions,
      legacySettings: () => ({
        'enso-settings': {
          state: {
            projects: [{ id: '33333333-3333-4333-8333-333333333333', path: projectPath }],
          },
        },
        'enso-conversations': {
          state: {
            conversations: {
              '44444444-4444-4444-8444-444444444444': {
                projectId: '33333333-3333-4333-8333-333333333333',
                sessionFile: outside,
              },
            },
          },
        },
      }),
    });
    expect(registry.conversation('44444444-4444-4444-8444-444444444444')).toMatchObject({
      lifecycle: 'draft',
    });
    expect(
      registry.conversation('44444444-4444-4444-8444-444444444444')?.sessionFile
    ).toBeUndefined();
  });

  it('adopts a phone-generated root id instead of minting a new one', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const phoneSessionId = '55555555-5555-4555-8555-555555555555';
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
      randomUuid: () => 'should-not-mint',
    });
    const project = registry.createProject({ requestId: 'p', path: projectPath });
    expect(project.accepted).toBe(true);
    if (!project.accepted) return;
    const created = registry.createConversation({
      requestId: 'c',
      projectId: project.value.projectId,
      projectVersion: project.value.version,
      conversationId: phoneSessionId,
    });
    expect(created).toEqual({
      accepted: true,
      value: {
        conversationId: phoneSessionId,
        projectId: project.value.projectId,
        kind: 'root',
        lifecycle: 'draft',
        version: 1,
      },
    });
    expect(registry.conversation(phoneSessionId)?.conversationId).toBe(phoneSessionId);
  });

  it('adopts the same live root id idempotently and refuses ended or foreign roots', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const otherPath = path.join(root, 'other');
    mkdirSync(otherPath);
    const phoneSessionId = '66666666-6666-4666-8666-666666666666';
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
    });
    const project = registry.createProject({ requestId: 'p', path: projectPath });
    const other = registry.createProject({ requestId: 'o', path: otherPath });
    expect(project.accepted && other.accepted).toBe(true);
    if (!project.accepted || !other.accepted) return;
    const first = registry.createConversation({
      requestId: 'c1',
      projectId: project.value.projectId,
      projectVersion: project.value.version,
      conversationId: phoneSessionId,
    });
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    expect(
      registry.createConversation({
        requestId: 'c2',
        projectId: project.value.projectId,
        projectVersion: project.value.version,
        conversationId: phoneSessionId,
      })
    ).toEqual(first);
    expect(
      registry.createConversation({
        requestId: 'c3',
        projectId: other.value.projectId,
        projectVersion: other.value.version,
        conversationId: phoneSessionId,
      })
    ).toEqual({ accepted: false, error: 'Conversation authority is stale or unavailable.' });
    const ended = registry.endConversation({
      requestId: 'e',
      conversationId: phoneSessionId,
      version: first.value.version,
    });
    expect(ended.accepted).toBe(true);
    expect(
      registry.createConversation({
        requestId: 'c4',
        projectId: project.value.projectId,
        projectVersion: project.value.version,
        conversationId: phoneSessionId,
      })
    ).toEqual({ accepted: false, error: 'Conversation authority is stale or unavailable.' });
  });

  it('ssh 项目：跳过本地 FS 校验、持久化 connectionId、按连接+路径去重', () => {
    const root = temporary();
    const registryFile = path.join(root, 'registry.json');
    const connA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const connB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const registry = new SourceAuthorityRegistry({
      registryFile,
      resolveSshConnection: (id) => {
        if (id === connA) return { host: 'dev-box', user: 'user', name: 'prod' };
        if (id === connB) return { host: 'other-box', user: 'user', name: 'staging' };
        return null;
      },
    });
    const created = registry.createProject({
      requestId: 'p1',
      path: '/srv/app/',
      kind: 'ssh',
      sshConnectionId: connA,
    });
    expect(created.accepted).toBe(true);
    if (!created.accepted) return;
    expect(created.value.kind).toBe('ssh');
    expect(created.value.sshHost).toBe('user@dev-box');
    expect(created.value.sshConnectionName).toBe('prod');
    expect(created.value.sshConnectionId).toBe(connA);
    expect(created.value.canonicalPath).toBe('/srv/app');
    expect(registry.sshConnectionInUse(connA)).toBe(true);

    const dup = registry.createProject({
      requestId: 'p2',
      path: '/srv/app',
      kind: 'ssh',
      sshConnectionId: connA,
    });
    expect(dup).toEqual({ accepted: true, value: created.value });
    const otherHost = registry.createProject({
      requestId: 'p3',
      path: '/srv/app',
      kind: 'ssh',
      sshConnectionId: connB,
    });
    expect(otherHost.accepted).toBe(true);
    if (!otherHost.accepted) return;
    expect(otherHost.value.projectId).not.toBe(created.value.projectId);

    expect(
      registry.createProject({
        requestId: 'p4',
        path: 'srv/app',
        kind: 'ssh',
        sshConnectionId: connA,
      }).accepted
    ).toBe(false);
    expect(
      registry.createProject({
        requestId: 'p4b',
        path: '/srv/app',
        kind: 'ssh',
        sshConnectionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      })
    ).toEqual({ accepted: false, error: 'SSH 连接不存在。' });

    const reloaded = new SourceAuthorityRegistry({ registryFile });
    const project = reloaded.project(created.value.projectId);
    expect(project?.kind).toBe('ssh');
    expect(project?.sshHost).toBe('user@dev-box');
    expect(project?.sshConnectionId).toBe(connA);

    expect(registry.createProject({ requestId: 'p5', path: '/srv/app' }).accepted).toBe(false);
  });

  it('reuses the existing local project when the same directory is added again', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
    });
    const created = registry.createProject({ requestId: 'p1', path: projectPath });
    expect(created.accepted).toBe(true);
    if (!created.accepted) return;
    const again = registry.createProject({
      requestId: 'p2',
      path: `${projectPath}${path.sep}`,
    });
    expect(again).toEqual(created);
    expect(
      registry.projection().projects.filter((project) => project.state === 'active')
    ).toHaveLength(1);
  });

  it('merges persisted local duplicates onto the earliest project and remaps conversations', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const keeperId = '11111111-1111-4111-8111-111111111111';
    const duplicateId = '22222222-2222-4222-8222-222222222222';
    const keeperConversation = '33333333-3333-4333-8333-333333333333';
    const duplicateConversation = '44444444-4444-4444-8444-444444444444';
    const registryFile = path.join(root, 'registry.json');
    writeFileSync(
      registryFile,
      JSON.stringify({
        migrationVersion: 1,
        projects: [
          {
            projectId: keeperId,
            canonicalPath: projectPath,
            state: 'active',
            version: 1,
          },
          {
            projectId: duplicateId,
            canonicalPath: `${projectPath}${path.sep}`,
            state: 'active',
            version: 1,
          },
        ],
        conversations: [
          {
            conversationId: keeperConversation,
            projectId: keeperId,
            kind: 'root',
            lifecycle: 'draft',
            version: 1,
          },
          {
            conversationId: duplicateConversation,
            projectId: duplicateId,
            kind: 'root',
            lifecycle: 'draft',
            version: 1,
          },
        ],
      })
    );
    const registry = new SourceAuthorityRegistry({ registryFile });
    expect(registry.project(keeperId)?.state).toBe('active');
    expect(registry.project(duplicateId)?.state).toBe('removed');
    expect(registry.conversation(keeperConversation)?.projectId).toBe(keeperId);
    expect(registry.conversation(duplicateConversation)?.projectId).toBe(keeperId);
    expect(
      registry.projection().projects.filter((project) => project.state === 'active')
    ).toHaveLength(1);
    const reloaded = new SourceAuthorityRegistry({ registryFile });
    expect(reloaded.conversation(duplicateConversation)?.projectId).toBe(keeperId);
    expect(reloaded.project(duplicateId)?.state).toBe('removed');
  });

  it('Windows 本地项目按盘符大小写与分隔符归一身份，路径组件大小写仍区分', () => {
    const root = temporary();
    const registryFile = path.join(root, 'registry.json');
    const ids = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '55555555-5555-4555-8555-555555555555',
    ];
    const conversationId = '33333333-3333-4333-8333-333333333333';
    // 目录离线（realpath 失败）时身份只能来自字面路径；realpath 本身也原样保留盘符大小写
    const paths = ['C:\\offline\\project', 'c:/offline//project/', 'C:\\offline\\Project'];
    writeFileSync(
      registryFile,
      JSON.stringify({
        migrationVersion: 1,
        projects: paths.map((canonicalPath, i) => ({
          projectId: ids[i],
          canonicalPath,
          state: 'active',
          version: 1,
        })),
        conversations: [
          { conversationId, projectId: ids[1], kind: 'root', lifecycle: 'draft', version: 1 },
        ],
      })
    );
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const registry = new SourceAuthorityRegistry({ registryFile });
      expect(registry.project(ids[0])?.state).toBe('active');
      expect(registry.project(ids[1])?.state).toBe('removed');
      expect(registry.project(ids[2])?.state).toBe('active');
      expect(registry.conversation(conversationId)?.projectId).toBe(ids[0]);
      expect(registry.project(ids[1])?.mergedInto).toBe(ids[0]);
      expect(registry.mergedProjects()).toEqual([
        { projectId: ids[1], keeper: expect.objectContaining({ projectId: ids[0] }) },
      ]);
      // 重启再读：结果不变，合并记录还在（worktree 迁移据此重算）
      const before = readFileSync(registryFile, 'utf8');
      const reloaded = new SourceAuthorityRegistry({ registryFile });
      expect(readFileSync(registryFile, 'utf8')).toBe(before);
      expect(reloaded.conversation(conversationId)?.projectId).toBe(ids[0]);
      expect(reloaded.mergedProjects().map((merged) => merged.projectId)).toEqual([ids[1]]);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each(['darwin', 'linux'])(
    '%s 上大小写不同的本地路径仍是两个项目（大小写敏感文件系统上是不同目录）',
    (platformName) => {
      const root = temporary();
      const registryFile = path.join(root, 'registry.json');
      const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
      const paths = ['/offline/Project', '/offline/project'];
      writeFileSync(
        registryFile,
        JSON.stringify({
          migrationVersion: 1,
          projects: paths.map((canonicalPath, i) => ({
            projectId: ids[i],
            canonicalPath,
            state: 'active',
            version: 1,
          })),
          conversations: [],
        })
      );
      const before = readFileSync(registryFile, 'utf8');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platformName });
      try {
        const registry = new SourceAuthorityRegistry({ registryFile });
        expect(registry.projection().projects.map((project) => project.state)).toEqual([
          'active',
          'active',
        ]);
        expect(registry.mergedProjects()).toEqual([]);
        expect(readFileSync(registryFile, 'utf8')).toBe(before);
      } finally {
        if (platform) Object.defineProperty(process, 'platform', platform);
      }
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'Windows 再次添加盘符大小写不同的同一目录复用项目',
    () => {
      const root = temporary();
      const projectPath = path.join(root, 'project');
      mkdirSync(projectPath);
      const registry = new SourceAuthorityRegistry({
        registryFile: path.join(root, 'registry.json'),
      });
      const created = registry.createProject({ requestId: 'p1', path: projectPath });
      expect(created.accepted).toBe(true);
      for (const drive of [projectPath[0].toLowerCase(), projectPath[0].toUpperCase()]) {
        const again = registry.createProject({
          requestId: 'p2',
          path: `${drive}${projectPath.slice(1)}`.replaceAll('\\', '/'),
        });
        expect(again).toEqual(created);
      }
      expect(registry.projection().projects).toHaveLength(1);
    }
  );

  it('treats a symlink and its realpath as the same local project', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    const linkPath = path.join(root, 'alias');
    mkdirSync(projectPath);
    symlinkSync(projectPath, linkPath);
    const registryFile = path.join(root, 'registry.json');
    writeFileSync(
      registryFile,
      JSON.stringify({
        migrationVersion: 1,
        projects: [
          {
            projectId: '11111111-1111-4111-8111-111111111111',
            canonicalPath: linkPath,
            state: 'active',
            version: 1,
          },
        ],
        conversations: [],
      })
    );
    const registry = new SourceAuthorityRegistry({ registryFile });
    const again = registry.createProject({ requestId: 'p', path: projectPath });
    expect(again.accepted).toBe(true);
    if (!again.accepted) return;
    expect(again.value.projectId).toBe('11111111-1111-4111-8111-111111111111');
    expect(again.value.canonicalPath).toBe(projectPath);
  });

  it('merges duplicate legacy settings projects onto the earliest path identity', () => {
    const root = temporary();
    const projectPath = path.join(root, 'project');
    mkdirSync(projectPath);
    const keeperId = '11111111-1111-4111-8111-111111111111';
    const duplicateId = '22222222-2222-4222-8222-222222222222';
    const conversationId = '33333333-3333-4333-8333-333333333333';
    const registry = new SourceAuthorityRegistry({
      registryFile: path.join(root, 'registry.json'),
      legacySettings: () => ({
        'enso-settings': {
          state: {
            projects: [
              { id: keeperId, path: projectPath },
              { id: duplicateId, path: `${projectPath}${path.sep}` },
            ],
          },
        },
        'enso-conversations': {
          state: {
            conversations: {
              [conversationId]: { projectId: duplicateId },
            },
          },
        },
      }),
    });
    expect(registry.project(keeperId)?.state).toBe('active');
    expect(registry.project(duplicateId)).toBeUndefined();
    expect(registry.conversation(conversationId)?.projectId).toBe(keeperId);
    expect(
      registry.projection().projects.filter((project) => project.state === 'active')
    ).toHaveLength(1);
  });

  it('merges persisted ssh duplicates on the same connection and path', () => {
    const root = temporary();
    const connA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const keeperId = '11111111-1111-4111-8111-111111111111';
    const duplicateId = '22222222-2222-4222-8222-222222222222';
    const registryFile = path.join(root, 'registry.json');
    writeFileSync(
      registryFile,
      JSON.stringify({
        migrationVersion: 1,
        projects: [
          {
            projectId: keeperId,
            canonicalPath: '/srv/app/',
            kind: 'ssh',
            sshHost: 'user@dev-box',
            sshConnectionId: connA,
            state: 'active',
            version: 1,
          },
          {
            projectId: duplicateId,
            canonicalPath: '/srv/app',
            kind: 'ssh',
            sshHost: 'user@dev-box',
            sshConnectionId: connA,
            state: 'active',
            version: 1,
          },
        ],
        conversations: [],
      })
    );
    const registry = new SourceAuthorityRegistry({
      registryFile,
      resolveSshConnection: (id) =>
        id === connA ? { host: 'dev-box', user: 'user', name: 'prod' } : null,
    });
    expect(registry.project(keeperId)?.canonicalPath).toBe('/srv/app');
    expect(registry.project(duplicateId)?.state).toBe('removed');
    const again = registry.createProject({
      requestId: 'p',
      path: '/srv/app',
      kind: 'ssh',
      sshConnectionId: connA,
    });
    expect(again.accepted).toBe(true);
    if (!again.accepted) return;
    expect(again.value.projectId).toBe(keeperId);
  });
});

describe('normalizeRemoteProjectPath', () => {
  it('规范化远端绝对路径，拒绝相对/空/带 .. 的路径', () => {
    expect(normalizeRemoteProjectPath('/srv/app')).toBe('/srv/app');
    expect(normalizeRemoteProjectPath('/srv/app/')).toBe('/srv/app');
    expect(normalizeRemoteProjectPath('/srv//app///')).toBe('/srv/app');
    expect(normalizeRemoteProjectPath('/')).toBe('/');
    expect(normalizeRemoteProjectPath('relative/path')).toBeNull();
    expect(normalizeRemoteProjectPath('')).toBeNull();
    expect(normalizeRemoteProjectPath('~/app')).toBeNull();
    expect(normalizeRemoteProjectPath('/srv/../etc')).toBeNull();
    expect(normalizeRemoteProjectPath('/srv/./app')).toBeNull();
  });
});

describe('SourceAuthorityRegistry.moveConversation', () => {
  const setup = () => {
    const root = temporary();
    const pathA = path.join(root, 'a');
    const pathB = path.join(root, 'b');
    mkdirSync(pathA);
    mkdirSync(pathB);
    const registryFile = path.join(root, 'registry.json');
    const registry = new SourceAuthorityRegistry({ registryFile });
    const projectA = registry.createProject({ requestId: 'a', path: pathA });
    const projectB = registry.createProject({ requestId: 'b', path: pathB });
    if (!projectA.accepted || !projectB.accepted) throw new Error('setup projects');
    const conversation = registry.createConversation({
      requestId: 'c',
      projectId: projectA.value.projectId,
      projectVersion: projectA.value.version,
    });
    if (!conversation.accepted) throw new Error('setup conversation');
    return {
      registryFile,
      registry,
      projectA: projectA.value,
      projectB: projectB.value,
      conversation: conversation.value,
    };
  };

  it('moves a conversation to another active project and persists', () => {
    const { registry, registryFile, projectB, conversation } = setup();
    const moved = registry.moveConversation(conversation.conversationId, projectB.projectId);
    expect(moved.accepted).toBe(true);
    if (!moved.accepted) return;
    expect(moved.value.projectId).toBe(projectB.projectId);
    expect(moved.value.version).toBe(conversation.version + 1);
    expect(
      new SourceAuthorityRegistry({ registryFile }).conversation(conversation.conversationId)
        ?.projectId
    ).toBe(projectB.projectId);
  });

  it('rejects a missing target project', () => {
    const { registry, conversation } = setup();
    expect(
      registry.moveConversation(conversation.conversationId, '99999999-9999-4999-8999-999999999999')
    ).toEqual({ accepted: false, error: 'target-unavailable' });
    expect(registry.conversation(conversation.conversationId)?.projectId).toBe(
      conversation.projectId
    );
  });

  it('rejects a scratch target', () => {
    const { registry, conversation } = setup();
    const scratch = registry.ensureScratchProject(path.join(temporary(), 'scratch'));
    if (!scratch) throw new Error('setup scratch');
    expect(registry.moveConversation(conversation.conversationId, scratch.projectId)).toEqual({
      accepted: false,
      error: 'target-scratch',
    });
    expect(registry.conversation(conversation.conversationId)?.projectId).toBe(
      conversation.projectId
    );
  });

  it('rejects a running conversation', () => {
    const { registry, projectB, conversation } = setup();
    expect(
      registry.moveConversation(conversation.conversationId, projectB.projectId, { running: true })
    ).toEqual({ accepted: false, error: 'running' });
    expect(registry.conversation(conversation.conversationId)?.projectId).toBe(
      conversation.projectId
    );
  });

  it('is idempotent when source and target are the same', () => {
    const { registry, projectA, conversation } = setup();
    const moved = registry.moveConversation(conversation.conversationId, projectA.projectId);
    expect(moved.accepted).toBe(true);
    if (!moved.accepted) return;
    expect(moved.value.projectId).toBe(projectA.projectId);
    expect(moved.value.version).toBe(conversation.version);
  });

  it('rejects an unknown conversation', () => {
    const { registry, projectB } = setup();
    expect(
      registry.moveConversation('99999999-9999-4999-8999-999999999999', projectB.projectId)
    ).toEqual({ accepted: false, error: 'not-found' });
  });

  it('rejects moving a conversation out of the secretary project', () => {
    const { registry, projectB } = setup();
    const secretary = registry.ensureSecretaryProject(path.join(temporary(), 'secretary'));
    if (!secretary) throw new Error('setup secretary');
    const created = registry.createConversation({
      requestId: 's',
      projectId: secretary.projectId,
      projectVersion: secretary.version,
    });
    if (!created.accepted) throw new Error('setup secretary conversation');
    expect(registry.moveConversation(created.value.conversationId, projectB.projectId)).toEqual({
      accepted: false,
      error: 'source-secretary',
    });
    expect(registry.conversation(created.value.conversationId)?.projectId).toBe(
      secretary.projectId
    );
  });

  it('still moves between ordinary projects in both directions', () => {
    const { registry, projectA, projectB, conversation } = setup();
    const there = registry.moveConversation(conversation.conversationId, projectB.projectId);
    const back = registry.moveConversation(conversation.conversationId, projectA.projectId);
    expect(there.accepted && there.value.projectId).toBe(projectB.projectId);
    expect(back.accepted && back.value.projectId).toBe(projectA.projectId);
  });

  it('rejects a conversation whose worktree is in use', () => {
    const { registry, projectB, conversation } = setup();
    expect(
      registry.moveConversation(conversation.conversationId, projectB.projectId, {
        worktreeBusy: true,
      })
    ).toEqual({ accepted: false, error: 'worktree-busy' });
    expect(registry.conversation(conversation.conversationId)?.projectId).toBe(
      conversation.projectId
    );
  });
});

describe('SourceAuthorityRegistry 隐身会话', () => {
  const setup = () => {
    const root = temporary();
    const registryFile = path.join(root, 'registry.json');
    let changes = 0;
    const registry = new SourceAuthorityRegistry({ registryFile, onChanged: () => changes++ });
    const project = registry.ensureScratchProject(path.join(root, 'scratch'));
    if (!project) throw new Error('setup project');
    const create = (memoryHidden?: boolean) => {
      const created = registry.createConversation({
        requestId: 'c',
        projectId: project.projectId,
        projectVersion: project.version,
        ...(memoryHidden === undefined ? {} : { memoryHidden }),
      });
      if (!created.accepted) throw new Error('setup conversation');
      return created.value;
    };
    return { root, registryFile, registry, project, create, changes: () => changes };
  };

  it('创建时带 memoryHidden 落盘、重载后仍为 true，投影带出；不带或带 false 都读作可见', () => {
    const { registry, registryFile, create } = setup();
    const hidden = create(true);
    const plain = create();
    const explicitFalse = create(false);
    expect(hidden.memoryHidden).toBe(true);
    expect(plain).not.toHaveProperty('memoryHidden');
    expect(explicitFalse).not.toHaveProperty('memoryHidden');
    const projected = (id: string) =>
      registry.rendererProjection().conversations.find((c) => c.conversationId === id);
    expect(projected(hidden.conversationId)?.memoryHidden).toBe(true);
    expect(projected(plain.conversationId)).not.toHaveProperty('memoryHidden');

    const reloaded = new SourceAuthorityRegistry({ registryFile });
    expect(reloaded.conversation(hidden.conversationId)?.memoryHidden).toBe(true);
    expect(reloaded.conversation(plain.conversationId)).not.toHaveProperty('memoryHidden');
    expect(reloaded.memoryHiddenSessionKeys()).toEqual(new Set([hidden.conversationId]));
  });

  it('旧版 registry 文件没有该字段：读作可见，不进隐身键集合', () => {
    const root = temporary();
    const registryFile = path.join(root, 'registry.json');
    const projectId = '11111111-1111-4111-8111-111111111111';
    const conversationId = '22222222-2222-4222-8222-222222222222';
    writeFileSync(
      registryFile,
      JSON.stringify({
        migrationVersion: 1,
        projects: [{ projectId, canonicalPath: root, state: 'active', version: 1 }],
        conversations: [
          {
            conversationId,
            projectId,
            kind: 'root',
            lifecycle: 'ready',
            version: 3,
            sessionFile: path.join(root, 'old.jsonl'),
          },
        ],
      })
    );
    const registry = new SourceAuthorityRegistry({ registryFile });
    expect(registry.conversation(conversationId)?.version).toBe(3);
    expect(registry.conversation(conversationId)).not.toHaveProperty('memoryHidden');
    expect(registry.memoryHiddenSessionKeys().size).toBe(0);
  });

  it('切换隐身升 version 并落盘；同值请求幂等不升 version 不广播；过期 version 拒绝', () => {
    const { registry, registryFile, create, changes } = setup();
    const conversation = create();

    const hidden = registry.setConversationMemoryHidden(
      conversation.conversationId,
      conversation.version,
      true
    );
    expect(hidden).toMatchObject({
      accepted: true,
      value: { memoryHidden: true, version: conversation.version + 1 },
    });
    expect(
      new SourceAuthorityRegistry({ registryFile }).conversation(conversation.conversationId)
        ?.memoryHidden
    ).toBe(true);

    const before = { changes: changes(), revision: registry.revision };
    const again = registry.setConversationMemoryHidden(
      conversation.conversationId,
      conversation.version + 1,
      true
    );
    expect(again).toMatchObject({
      accepted: true,
      value: { memoryHidden: true, version: conversation.version + 1 },
    });
    expect({ changes: changes(), revision: registry.revision }).toEqual(before);

    expect(
      registry.setConversationMemoryHidden(conversation.conversationId, conversation.version, false)
    ).toEqual({ accepted: false, error: 'Conversation authority is stale or unavailable.' });
    expect(registry.conversation(conversation.conversationId)?.memoryHidden).toBe(true);

    const shown = registry.setConversationMemoryHidden(
      conversation.conversationId,
      conversation.version + 1,
      false
    );
    expect(shown.accepted && shown.value.version).toBe(conversation.version + 2);
    expect(shown.accepted && shown.value).not.toHaveProperty('memoryHidden');
    expect(
      new SourceAuthorityRegistry({ registryFile }).conversation(conversation.conversationId)
    ).not.toHaveProperty('memoryHidden');
  });

  it('不存在的会话与 bot 会话拒绝切换', () => {
    const root = temporary();
    const registry = new SourceAuthorityRegistry({ registryFile: path.join(root, 'r.json') });
    const home = registry.ensureBotHomeProject(path.join(root, 'home'));
    if (!home) throw new Error('setup home');
    const bot = registry.createBotConversation(home.projectId, {
      botId: '33333333-3333-4333-8333-333333333333',
      chatId: null,
    });
    if (!bot) throw new Error('setup bot');
    const rejected = { accepted: false, error: 'Conversation authority is stale or unavailable.' };
    expect(registry.setConversationMemoryHidden(bot.conversationId, bot.version, true)).toEqual(
      rejected
    );
    expect(
      registry.setConversationMemoryHidden('99999999-9999-4999-8999-999999999999', 1, true)
    ).toEqual(rejected);
    expect(registry.memoryHiddenSessionKeys().size).toBe(0);
  });

  it('隐身键集合含会话 id、当前 sessionFile 与全部旧代 jsonl；可见会话不在其中', () => {
    const { root, registry, create } = setup();
    const hidden = create(true);
    const visible = create();
    const model = { providerId: 'p', modelId: 'm' };
    const gen1 = path.join(root, 'gen1.jsonl');
    const gen2 = path.join(root, 'gen2.jsonl');
    const gen3 = path.join(root, 'gen3.jsonl');
    registry.markReady(hidden.conversationId, gen1, model);
    registry.rotateSessionFile(hidden.conversationId, gen2);
    registry.rotateSessionFile(hidden.conversationId, gen3);
    registry.markReady(visible.conversationId, path.join(root, 'visible.jsonl'), model);

    expect(registry.memoryHiddenSessionKeys()).toEqual(
      new Set([hidden.conversationId, gen3, gen1, gen2])
    );
  });

  it('分叉复制父会话正文，父会话隐身时分叉一起隐身；显式取消仍然生效', () => {
    const { registry, create } = setup();
    const source = create(true);
    const forked = registry.createConversation({
      requestId: 'fork',
      projectId: source.projectId,
      projectVersion: registry.project(source.projectId)!.version,
      forkedFrom: { conversationId: source.conversationId, entryId: 'entry-1' },
    });
    if (!forked.accepted) throw new Error(forked.error);
    expect(forked.value.memoryHidden).toBe(true);
    expect(registry.memoryHiddenSessionKeys().has(forked.value.conversationId)).toBe(true);

    const shown = registry.setConversationMemoryHidden(
      forked.value.conversationId,
      forked.value.version,
      false
    );
    expect(shown.accepted && shown.value).not.toHaveProperty('memoryHidden');
  });

  it('可见会话的分叉保持可见', () => {
    const { registry, create } = setup();
    const source = create();
    const forked = registry.createConversation({
      requestId: 'fork',
      projectId: source.projectId,
      projectVersion: registry.project(source.projectId)!.version,
      forkedFrom: { conversationId: source.conversationId, entryId: 'entry-1' },
    });
    if (!forked.accepted) throw new Error(forked.error);
    expect(forked.value).not.toHaveProperty('memoryHidden');
  });
});
