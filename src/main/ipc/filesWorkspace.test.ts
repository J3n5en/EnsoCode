import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, request: unknown) => Promise<unknown>>(),
  project: {
    projectId: 'project',
    kind: 'local',
    state: 'active',
    canonicalPath: '',
    sshHost: 'host',
  },
  conversation: { projectId: 'project', lifecycle: 'active' } as {
    projectId: string;
    lifecycle: string;
    conversationId?: string;
    bot?: { botId: string; chatId: string | null };
  },
  exec: vi.fn(),
  writeText: vi.fn(),
  showItemInFolder: vi.fn(),
  openPath: vi.fn(),
  busy: vi.fn(() => false),
  readSettings: vi.fn((): Record<string, unknown> | null => null),
  search: vi.fn(
    async (..._args: unknown[]): Promise<unknown> => ({ ok: true, mode: 'names', hits: [] })
  ),
  confirmReveal: vi.fn(async () => false),
  sessionMessages: vi.fn(async (): Promise<unknown[]> => []),
  projects: [] as { projectId: string; canonicalPath: string; state: string; kind?: string }[],
  worktrees: [] as { conversationId: string; projectId: string; path: string }[],
}));
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof import('node:path') }>();
  return { ...actual, default: { ...actual.default } };
});
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  clipboard: { writeText: mocks.writeText },
  shell: { showItemInFolder: mocks.showItemInFolder, openPath: mocks.openPath },
  ipcMain: { handle: (key: string, fn: never) => mocks.handlers.set(key, fn) },
}));
vi.mock('./worktree', () => ({
  sessionWorktreeBusy: mocks.busy,
  getWorktreeRegistry: () => ({ list: () => mocks.worktrees }),
}));
vi.mock('./settings', async () => {
  const { normalizeContextMenuOpen, normalizeFileOpenRules } = await import('@shared/fileOpening');
  return {
    readContextMenuOpen: () => {
      const settings = mocks.readSettings();
      const store = settings?.['enso-settings'] as
        | { state?: { contextMenuOpen?: unknown } }
        | undefined;
      return normalizeContextMenuOpen(store?.state?.contextMenuOpen);
    },
    readFileOpenRules: () => {
      const settings = mocks.readSettings();
      const store = settings?.['enso-settings'] as
        | { state?: { fileOpenRules?: unknown } }
        | undefined;
      return normalizeFileOpenRules(store?.state?.fileOpenRules);
    },
    readFilesShowHiddenEntries: () => {
      const settings = mocks.readSettings();
      const store = settings?.['enso-settings'] as
        | { state?: { filesShowHiddenEntries?: unknown } }
        | undefined;
      return store?.state?.filesShowHiddenEntries === true;
    },
    readSshTimeoutSeconds: () => 30,
    readLocale: () => 'en',
  };
});
vi.mock('./agent', () => ({
  getSourceAuthorityRegistry: () => ({
    conversation: () => mocks.conversation,
    project: () => mocks.project,
    rendererProjection: () => ({ projects: mocks.projects, conversations: [] }),
  }),
}));
vi.mock('../services/browserFileRoot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/browserFileRoot')>();
  return {
    ...actual,
    resolveLocalCwdForBrowser: () =>
      actual.pickBrowserFileRoot({
        conversation: mocks.conversation,
        project: mocks.project,
        worktree: mocks.worktrees.find(
          (worktree) => worktree.conversationId === mocks.conversation.conversationId
        ),
      }),
  };
});
vi.mock('../services/sshConnectionStore', () => ({
  getSshConnectionStore: () => ({ getSecret: () => undefined }),
}));
vi.mock('../../agent/ssh/executor', () => ({ createSshExecutor: () => ({ exec: mocks.exec }) }));
vi.mock('../services/desktopHooks', () => ({
  fileDesktop: () => ({
    openPdf: () => {},
    openWorkspacePdf: async () => {},
    confirmRevealExternal: mocks.confirmReveal,
  }),
}));
vi.mock('../services/bots/sessionMessages', () => ({
  readBotSessionMessages: mocks.sessionMessages,
}));
vi.mock('../services/workspaceFileSearch', () => ({
  searchWorkspaceFiles: mocks.search,
}));

import { registerFilesWorkspaceHandlers } from './filesWorkspace';

let root = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'files-ipc-')));
  mocks.project = {
    projectId: 'project',
    kind: 'local',
    state: 'active',
    canonicalPath: root,
    sshHost: 'host',
  };
  mocks.conversation = { projectId: 'project', lifecycle: 'active' };
  mocks.exec.mockReset();
  mocks.busy.mockReturnValue(false);
  mocks.readSettings.mockReset().mockReturnValue(null);
  mocks.writeText.mockReset();
  mocks.showItemInFolder.mockReset();
  mocks.openPath.mockReset().mockResolvedValue('');
  mocks.confirmReveal.mockReset().mockResolvedValue(false);
  mocks.sessionMessages.mockReset().mockResolvedValue([]);
  mocks.search.mockReset();
  mocks.search.mockResolvedValue({ ok: true, mode: 'names', hits: [] });
  mocks.projects = [];
  mocks.worktrees = [];
  registerFilesWorkspaceHandlers();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const invoke = (channel: string, request = {}) =>
  mocks.handlers.get(channel)?.(
    { sender: { id: 1 } },
    {
      conversationId: 'conversation',
      projectId: 'project',
      rel: 'file',
      itemId: 'reveal',
      ...request,
    }
  );
it('文件链接右键只采信 Main 配置，身份、远程与边界校验先于本机打开', async () => {
  const abs = path.join(root, 'readme.md');
  writeFileSync(abs, 'fixture');
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: 'readme.md' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  const configured = {
    'enso-settings': {
      state: { contextMenuOpen: [{ id: 'reveal', target: 'reveal', enabled: true }] },
    },
  };
  mocks.readSettings.mockReturnValue(configured);
  expect(
    await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, {
      rel: 'readme.md',
      target: 'application',
      applicationPath: '/bad/editor',
    })
  ).toEqual({ ok: true });
  expect(mocks.showItemInFolder).toHaveBeenCalledWith(abs);
  mocks.showItemInFolder.mockClear();
  expect(
    await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: 'readme.md', itemId: 'unknown' })
  ).toEqual({ ok: false, error: 'unavailable' });
  mocks.readSettings.mockReturnValue({
    'enso-settings': {
      state: { contextMenuOpen: [{ id: 'reveal', target: 'reveal', enabled: false }] },
    },
  });
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: 'readme.md' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  mocks.readSettings.mockReturnValue(configured);
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: '../escape.md' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
  mocks.project.kind = 'ssh';
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT)).toEqual({
    ok: false,
    error: 'unsupported',
  });
  mocks.project.kind = 'local';
  mocks.conversation.projectId = 'other';
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT)).toEqual({
    ok: false,
    error: 'unavailable',
  });
  expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it.each([
  ['readme.md', 'markdown'],
  ['source.ts', 'text'],
  ['picture.png', 'image'],
])('按默认类型返回内部查看器 %s', async (rel, viewer) => {
  writeFileSync(path.join(root, rel), 'fixture');
  expect(await invoke('files:open', { rel })).toEqual({
    ok: true,
    target: 'internal',
    viewer,
    rel,
  });
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('新打开通道只采信 Main 设置，不采信 renderer 的动作和应用路径', async () => {
  writeFileSync(path.join(root, 'readme.md'), 'fixture');
  mocks.readSettings.mockReturnValue({
    'enso-settings': { state: { fileOpenRules: [{ extension: 'md', target: 'reveal' }] } },
  });
  expect(
    await invoke('files:open', {
      rel: 'readme.md',
      target: 'application',
      applicationPath: '/malicious/editor',
    })
  ).toEqual({ ok: true, target: 'handled' });
  expect(mocks.showItemInFolder).toHaveBeenCalledWith(path.join(root, 'readme.md'));
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('文件链接的位置参数只接受正整数，合法行列不影响目标打开', async () => {
  const abs = path.join(root, 'readme.md');
  writeFileSync(abs, 'fixture');
  mocks.readSettings.mockReturnValue({
    'enso-settings': {
      state: { contextMenuOpen: [{ id: 'reveal', target: 'reveal', enabled: true }] },
    },
  });
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: 'readme.md', line: 0 })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  expect(await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: 'readme.md', line: '12' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  expect(
    await invoke(IPC_CHANNELS.FILES_OPEN_CONTEXT, { rel: 'readme.md', line: 12, column: 5 })
  ).toEqual({ ok: true });
});
it.each(['../outside.md', '/absolute.md', 'C:\\absolute.md', 'nested\\bad.md', 'bad\0.md'])(
  '新打开通道拒绝恶意路径 %s',
  async (rel) => {
    expect(await invoke('files:open', { rel })).toEqual({ ok: false, error: 'invalid-path' });
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
  }
);
it('新打开通道拒绝缺失目标与越界软链接', async () => {
  expect(await invoke('files:open', { rel: 'missing.md' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  symlinkSync(os.tmpdir(), path.join(root, 'escape'), 'junction');
  expect(await invoke('files:open', { rel: 'escape/outside.md' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('新打开通道拒绝错误身份、迁移中工作区和非字符串 rel', async () => {
  writeFileSync(path.join(root, 'file'), 'fixture');
  mocks.conversation.projectId = 'other';
  expect(await invoke('files:open')).toEqual({ ok: false, error: 'unavailable' });
  mocks.conversation.projectId = 'project';
  mocks.busy.mockReturnValue(true);
  expect(await invoke('files:open')).toEqual({ ok: false, error: 'unavailable' });
  mocks.busy.mockReturnValue(false);
  expect(await invoke('files:open', { rel: 12 })).toEqual({ ok: false, error: 'unavailable' });
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('新打开通道 SSH 明确不支持且不执行本机打开', async () => {
  mocks.project.kind = 'ssh';
  expect(await invoke('files:open', { rel: 'readme.md' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  expect(mocks.exec).not.toHaveBeenCalled();
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('新打开通道报告目录定位错误', async () => {
  mkdirSync(path.join(root, 'dir'));
  mocks.openPath.mockResolvedValue('Explorer failed');
  expect(await invoke('files:open', { rel: 'dir' })).toEqual({
    ok: false,
    error: 'Explorer failed',
  });
});
it.each([
  IPC_CHANNELS.FILES_WRITE,
  IPC_CHANNELS.FILES_CREATE,
  IPC_CHANNELS.FILES_MKDIR,
  IPC_CHANNELS.FILES_RENAME,
  IPC_CHANNELS.FILES_REMOVE,
])('blocks local mutation %s while the shared workspace is switching', async (channel) => {
  writeFileSync(path.join(root, 'file'), 'original');
  mocks.busy.mockReturnValue(true);
  expect(await invoke(channel, { content: 'changed', name: 'new' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  expect(readFileSync(path.join(root, 'file'), 'utf8')).toBe('original');
  expect(existsSync(path.join(root, 'new'))).toBe(false);
});
it('拒绝不匹配的会话项目且不写剪贴板', async () => {
  mocks.conversation.projectId = 'other';
  expect(await invoke(IPC_CHANNELS.FILES_COPY_PATH, { mode: 'relative' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  expect(mocks.writeText).not.toHaveBeenCalled();
});
it('本地 listDir 开关关闭保持原过滤，开启后放开点目录与默认忽略目录但跳过 .git', async () => {
  for (const dir of ['.claude', '.git', 'node_modules', 'dist', 'src']) {
    mkdirSync(path.join(root, dir));
  }
  writeFileSync(path.join(root, '.env'), 'secret');
  writeFileSync(path.join(root, 'README.md'), 'readme');

  expect(await invoke(IPC_CHANNELS.FILES_LIST_DIR, { rel: '' })).toEqual({
    ok: true,
    entries: [
      { name: 'src', kind: 'dir' },
      { name: '.env', kind: 'file' },
      { name: 'README.md', kind: 'file' },
    ],
  });

  mocks.readSettings.mockReturnValue({
    'enso-settings': { state: { filesShowHiddenEntries: true } },
  });
  expect(await invoke(IPC_CHANNELS.FILES_LIST_DIR, { rel: '' })).toEqual({
    ok: true,
    entries: [
      { name: '.claude', kind: 'dir' },
      { name: 'dist', kind: 'dir' },
      { name: 'node_modules', kind: 'dir' },
      { name: 'src', kind: 'dir' },
      { name: '.env', kind: 'file' },
      { name: 'README.md', kind: 'file' },
    ],
  });
});
it('SSH listDir 开关关闭隐藏点前缀与默认忽略目录，开启后只跳过 .git', async () => {
  mocks.project.kind = 'ssh';
  const listing = '.claude/\n.env\n.git/\nnode_modules/\ndist/\nsrc/\nREADME.md\n';
  mocks.exec.mockImplementation(async (args: string[]) =>
    args[0] === 'ls'
      ? { code: 0, stdout: listing, stderr: '' }
      : { code: 0, stdout: '', stderr: '' }
  );

  const off = await invoke(IPC_CHANNELS.FILES_LIST_DIR, { rel: '' });
  expect(off).toMatchObject({ ok: true });
  expect(off && (off as { entries: unknown[] }).entries).toEqual(
    expect.arrayContaining([
      { name: 'src', kind: 'dir' },
      { name: 'README.md', kind: 'file' },
    ])
  );
  expect(off && (off as { entries: unknown[] }).entries).toHaveLength(2);

  mocks.readSettings.mockReturnValue({
    'enso-settings': { state: { filesShowHiddenEntries: true } },
  });
  const on = await invoke(IPC_CHANNELS.FILES_LIST_DIR, { rel: '' });
  expect(on).toMatchObject({ ok: true });
  expect(on && (on as { entries: unknown[] }).entries).toEqual(
    expect.arrayContaining([
      { name: '.claude', kind: 'dir' },
      { name: 'dist', kind: 'dir' },
      { name: 'node_modules', kind: 'dir' },
      { name: 'src', kind: 'dir' },
      { name: '.env', kind: 'file' },
      { name: 'README.md', kind: 'file' },
    ])
  );
  expect(on && (on as { entries: unknown[] }).entries).toHaveLength(6);
});
it('工作区搜索把隐藏条目开关传给 rg 调用', async () => {
  mocks.readSettings.mockReturnValue({
    'enso-settings': { state: { filesShowHiddenEntries: true } },
  });
  await invoke(IPC_CHANNELS.FILES_SEARCH_WORKSPACE, { query: 'foo', mode: 'names' });
  expect(mocks.search).toHaveBeenCalledWith(
    root,
    expect.objectContaining({ query: 'foo', mode: 'names' }),
    undefined,
    expect.anything(),
    { showHiddenEntries: true }
  );
});
it('已结束 SSH 会话拒绝访问', async () => {
  mocks.conversation.lifecycle = 'ended';
  remote();
  expect(await invoke(IPC_CHANNELS.FILES_ABS)).toEqual({ ok: false, error: 'unavailable' });
  expect(mocks.exec).not.toHaveBeenCalled();
});
it('失效 SSH 项目不能回退本地', async () => {
  mocks.project.kind = 'ssh';
  mocks.project.sshHost = '';
  expect(await invoke(IPC_CHANNELS.FILES_ABS)).toEqual({ ok: false, error: 'unavailable' });
});
it.each(['.', './', 'nested/../'])('拒绝根目录重命名 %s', async (rel) => {
  expect(await invoke(IPC_CHANNELS.FILES_RENAME, { rel, name: 'renamed' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
});
it('拒绝工作区内部绝对路径', async () => {
  expect(await invoke(IPC_CHANNELS.FILES_ABS, { rel: path.join(root, 'file') })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
});
it('本地文件链接定位并选中文件，不执行 exe', async () => {
  const exe = path.join(root, 'EnsoCode-Setup-0.1.32.exe');
  writeFileSync(exe, 'not an executable in test');
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: 'EnsoCode-Setup-0.1.32.exe' })).toEqual({
    ok: true,
  });
  expect(mocks.showItemInFolder).toHaveBeenCalledWith(exe);
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('本地目录链接打开目录', async () => {
  const dir = path.join(root, '中文 空格');
  mkdirSync(dir);
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: '中文 空格' })).toEqual({ ok: true });
  expect(mocks.openPath).toHaveBeenCalledWith(dir);
  expect(mocks.showItemInFolder).not.toHaveBeenCalled();
});
// 审计 J1：克隆来的仓库带 tools/Helper.app，文件树「在访达中显示」走目录分支 openPath，macOS 会直接启动应用包
it('应用包目录只定位，不交给 openPath 启动', async () => {
  const bundle = path.join(root, 'tools', 'Helper.app');
  mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: 'tools/Helper.app' })).toEqual({
    ok: true,
  });
  expect(mocks.showItemInFolder).toHaveBeenCalledWith(bundle);
  expect(mocks.openPath).not.toHaveBeenCalled();
});
// 审计 J1：rel 看不出应用包（软链接、尾斜杠）时，要按真实路径判定
it('指向应用包的软链接与带尾斜杠的路径按真实路径判定，同样只定位', async () => {
  const bundle = path.join(root, 'tools', 'Helper.app');
  mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
  symlinkSync(bundle, path.join(root, 'tools', 'Helper'));
  for (const rel of ['tools/Helper', 'tools/Helper.app/']) {
    expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel })).toEqual({ ok: true });
  }
  expect(mocks.showItemInFolder.mock.calls).toEqual([[bundle], [bundle]]);
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('本地文件链接目标不存在时明确失败', async () => {
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: 'missing.md' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('本地文件链接越出工作区时拒绝', async () => {
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: '../outside.md' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
  expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('秘书与 Bot 工作区可打开、定位本地文件链接，越界路径仍拒绝', async () => {
  mkdirSync(path.join(root, 'notes'));
  writeFileSync(path.join(root, 'notes/a.md'), 'notes');
  const cases = [
    { kind: 'secretary', conversation: { projectId: 'project', lifecycle: 'active' } },
    {
      kind: 'bot-home',
      conversation: {
        projectId: 'project',
        lifecycle: 'active',
        bot: { botId: '33333333-3333-4333-8333-333333333333', chatId: null },
      },
    },
  ];
  for (const item of cases) {
    mocks.project.kind = item.kind;
    mocks.conversation = item.conversation;
    expect(await invoke(IPC_CHANNELS.FILES_OPEN, { rel: 'notes/a.md' })).toEqual({
      ok: true,
      target: 'internal',
      viewer: 'markdown',
      rel: 'notes/a.md',
    });
    expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: 'notes/a.md' })).toEqual({ ok: true });
    expect(
      await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, { links: [{ rel: 'notes/a.md' }] })
    ).toEqual({
      ok: true,
      items: [{ scope: 'workspace', rel: 'notes/a.md', kind: 'file' }],
    });
    expect(await invoke(IPC_CHANNELS.FILES_OPEN, { rel: '../outside.md' })).toEqual({
      ok: false,
      error: 'invalid-path',
    });
  }
  expect(mocks.showItemInFolder).toHaveBeenCalledWith(path.join(root, 'notes/a.md'));
});
it('Bot 工作区拒绝非法绑定，SSH 与未知非本地项目仍拒绝', async () => {
  writeFileSync(path.join(root, 'a.md'), '');
  mocks.project.kind = 'bot-home';
  mocks.conversation = {
    projectId: 'project',
    lifecycle: 'active',
    bot: { botId: 'not-a-bot', chatId: null },
  };
  expect(await invoke(IPC_CHANNELS.FILES_OPEN, { rel: 'a.md' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  mocks.project.kind = 'ssh';
  expect(await invoke(IPC_CHANNELS.FILES_OPEN, { rel: 'a.md' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  expect(await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, { links: [{ rel: 'a.md' }] })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  mocks.project.kind = 'unknown';
  expect(await invoke(IPC_CHANNELS.FILES_OPEN, { rel: 'a.md' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
});
it('目录打开失败时返回系统错误', async () => {
  mkdirSync(path.join(root, 'broken-open'));
  mocks.openPath.mockResolvedValue('Explorer failed');
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: 'broken-open' })).toEqual({
    ok: false,
    error: 'Explorer failed',
  });
});
it('SSH 工作区不误开本机路径', async () => {
  remote();
  expect(await invoke(IPC_CHANNELS.FILES_REVEAL, { rel: 'remote/file.md' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  expect(mocks.openPath).not.toHaveBeenCalled();
});
it('拒绝软链接指向工作区外的新建路径', async () => {
  symlinkSync(os.tmpdir(), path.join(root, 'escape'));
  expect(await invoke(IPC_CHANNELS.FILES_CREATE, { rel: 'escape', name: 'never-create' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
});
it('相对路径复制也必须验证路径', async () => {
  expect(
    await invoke(IPC_CHANNELS.FILES_COPY_PATH, { mode: 'relative', rel: '../escape' })
  ).toEqual({ ok: false, error: 'invalid-path' });
});
function remote() {
  mocks.project.kind = 'ssh';
  mocks.exec.mockImplementation(async (args: string[]) => {
    const result = spawnSync(args[0], args.slice(1), {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
      timeout: 10_000,
    });
    return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  });
}
it('SSH 创建同名文件报告冲突且不覆盖', { timeout: 20_000 }, async () => {
  remote();
  writeFileSync(path.join(root, 'file'), 'keep');
  expect(await invoke(IPC_CHANNELS.FILES_CREATE, { rel: '', name: 'file' })).toEqual({
    ok: false,
    error: 'exists',
  });
  expect(readFileSync(path.join(root, 'file'), 'utf8')).toBe('keep');
});
it('Windows 客户端也拒绝删除 SSH 根目录', async () => {
  remote();
  const remoteRoot = root;
  const original = path.resolve;
  const spy = vi
    .spyOn(path, 'resolve')
    .mockImplementation((...parts) =>
      parts.length === 1 && parts[0] === remoteRoot
        ? path.win32.resolve(...parts)
        : original(...parts)
    );
  mocks.exec.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  try {
    expect(await invoke(IPC_CHANNELS.FILES_REMOVE, { rel: '.' })).toEqual({
      ok: false,
      error: 'invalid-path',
    });
    expect(mocks.exec.mock.calls.some(([args]) => args[0] === 'rm')).toBe(false);
  } finally {
    spy.mockRestore();
  }
});
it('SSH 在本机 shell 支持成功重命名', { timeout: 20_000 }, async () => {
  remote();
  writeFileSync(path.join(root, 'file'), 'keep');
  expect(await invoke(IPC_CHANNELS.FILES_RENAME, { name: 'renamed' })).toEqual({
    ok: true,
    rel: 'renamed',
  });
  expect(readFileSync(path.join(root, 'renamed'), 'utf8')).toBe('keep');
  expect(existsSync(path.join(root, 'file'))).toBe(false);
});
it('SSH 重命名不将源移动到已有目录内', { timeout: 20_000 }, async () => {
  remote();
  writeFileSync(path.join(root, 'file'), 'keep');
  mkdirSync(path.join(root, 'taken'));
  expect(await invoke(IPC_CHANNELS.FILES_RENAME, { name: 'taken' })).toEqual({
    ok: false,
    error: 'exists',
  });
  expect(existsSync(path.join(root, 'file'))).toBe(true);
  expect(existsSync(path.join(root, 'taken/file'))).toBe(false);
});
it('SSH 拒绝软链接逃逸', { timeout: 20_000 }, async () => {
  remote();
  symlinkSync(os.tmpdir(), path.join(root, 'escape'));
  expect(await invoke(IPC_CHANNELS.FILES_ABS, { rel: 'escape' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
});
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

it('Markdown 预览读图片：本地位图返回 data URL', async () => {
  writeFileSync(path.join(root, 'a.png'), PNG_MAGIC);
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: 'a.png' })).toEqual({
    ok: true,
    dataUrl: `data:image/png;base64,${PNG_MAGIC.toString('base64')}`,
  });
});
it('Markdown 预览读图片：内容魔数与扩展名不符时拒绝（改后缀伪装）', async () => {
  writeFileSync(path.join(root, 'fake.png'), '<svg onload="alert(1)"></svg>');
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: 'fake.png' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
});
it('Markdown 预览读图片：svg 支持（只通过 <img> 标签渲染，浏览器按图片上下文禁脚本）', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
  writeFileSync(path.join(root, 'a.svg'), svg);
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: 'a.svg' })).toEqual({
    ok: true,
    dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  });
});
it('Markdown 预览读图片：未知扩展名不支持', async () => {
  writeFileSync(path.join(root, 'a.txt'), 'plain text');
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: 'a.txt' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
});
it('Markdown 预览读图片：越权路径拒绝', async () => {
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: '../escape.png' })).toEqual({
    ok: false,
    error: 'invalid-path',
  });
});
it('Markdown 预览读图片：SSH 走 base64 命令解析', { timeout: 20_000 }, async () => {
  remote();
  writeFileSync(path.join(root, 'a.jpg'), JPEG_MAGIC);
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: 'a.jpg' })).toEqual({
    ok: true,
    dataUrl: `data:image/jpeg;base64,${JPEG_MAGIC.toString('base64')}`,
  });
});
it('Markdown 预览读图片：SSH 内容魔数与声明 mime 不符时拒绝', { timeout: 20_000 }, async () => {
  remote();
  writeFileSync(path.join(root, 'fake.jpg'), '<svg onload="alert(1)"></svg>');
  expect(await invoke(IPC_CHANNELS.FILES_READ_IMAGE, { rel: 'fake.jpg' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
});
it('剪贴板异常返回结果', async () => {
  writeFileSync(path.join(root, 'file'), '');
  mocks.writeText.mockImplementation(() => {
    throw new Error('clipboard');
  });
  expect(await invoke(IPC_CHANNELS.FILES_COPY_PATH, { mode: 'relative' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
});
it('聊天链接批量判定：先认会话 cwd，再按已注册项目根/ worktree 归属，SSH 与错会话一律判断不了', async () => {
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/a.ts'), '');
  expect(
    await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, {
      links: [{ rel: 'src/a.ts' }, { rel: 'src' }, { rel: 'x.ts' }, { rel: '../y' }],
    })
  ).toEqual({
    ok: true,
    items: [
      { scope: 'workspace', rel: 'src/a.ts', kind: 'file' },
      { scope: 'workspace', rel: 'src', kind: 'dir' },
      null,
      null,
    ],
  });
  expect(await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, { links: 'src/a.ts' })).toEqual({
    ok: false,
    error: 'unavailable',
  });
  remote();
  expect(await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, { links: [{ rel: 'src/a.ts' }] })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  mocks.project.kind = 'local';
  mocks.conversation.projectId = 'other';
  expect(await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, { links: [{ rel: 'src/a.ts' }] })).toEqual({
    ok: false,
    error: 'unavailable',
  });
});

it('聊天链接批量判定：跨项目相对路径按已注册项目根归属，绝对路径含 worktree，歧义不猜', async () => {
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/a.ts'), '');
  const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'files-ipc-other-')));
  const worktree = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'files-ipc-wt-')));
  try {
    mkdirSync(path.join(other, 'src/renderer'), { recursive: true });
    writeFileSync(path.join(other, 'src/renderer/App.tsx'), '');
    mkdirSync(path.join(worktree, 'src'), { recursive: true });
    writeFileSync(path.join(worktree, 'src/a.ts'), '');
    mocks.projects = [
      { projectId: 'project', canonicalPath: root, state: 'active', kind: 'local' },
      {
        projectId: 'other',
        canonicalPath: other,
        state: 'active',
        kind: 'local',
      },
    ];
    mocks.worktrees = [{ conversationId: 'wt-conversation', projectId: 'other', path: worktree }];
    expect(
      await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, {
        links: [
          { rel: 'src/a.ts' },
          { rel: 'src/renderer/App.tsx' },
          { abs: path.join(worktree, 'src/a.ts') },
          { abs: '/etc/hosts' },
        ],
      })
    ).toEqual({
      ok: true,
      items: [
        { scope: 'workspace', rel: 'src/a.ts', kind: 'file' },
        { scope: 'project', projectId: 'other', rel: 'src/renderer/App.tsx', kind: 'file' },
        {
          scope: 'project',
          projectId: 'other',
          worktreeConversationId: 'wt-conversation',
          rel: 'src/a.ts',
          kind: 'file',
        },
        null,
      ],
    });
  } finally {
    rmSync(other, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
});

it('聊天链接批量判定：多个项目都有同一相对路径时判为歧义，不猜', async () => {
  const first = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'files-ipc-p1-')));
  const second = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'files-ipc-p2-')));
  try {
    for (const dir of [first, second]) {
      mkdirSync(path.join(dir, 'src'), { recursive: true });
      writeFileSync(path.join(dir, 'src/dup.ts'), '');
    }
    mocks.projects = [
      { projectId: 'p1', canonicalPath: first, state: 'active', kind: 'local' },
      { projectId: 'p2', canonicalPath: second, state: 'active', kind: 'local' },
    ];
    expect(
      await invoke(IPC_CHANNELS.FILES_RESOLVE_LINKS, { links: [{ rel: 'src/dup.ts' }] })
    ).toEqual({ ok: true, items: [{ scope: 'ambiguous', projectIds: ['p1', 'p2'] }] });
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});
it('工作区搜索拒绝不匹配的会话且不跑 rg', async () => {
  mocks.conversation.projectId = 'other';
  expect(
    await invoke(IPC_CHANNELS.FILES_SEARCH_WORKSPACE, { query: 'chat', mode: 'names' })
  ).toEqual({ ok: false, error: 'unavailable' });
  expect(mocks.search).not.toHaveBeenCalled();
});
it('SSH 工作区搜索不跑本地 rg', async () => {
  remote();
  expect(
    await invoke(IPC_CHANNELS.FILES_SEARCH_WORKSPACE, { query: 'chat', mode: 'names' })
  ).toEqual({ ok: false, error: 'unsupported' });
  expect(mocks.search).not.toHaveBeenCalled();
});
it('本地搜索 cwd 来自会话而不是请求路径', async () => {
  await invoke(IPC_CHANNELS.FILES_SEARCH_WORKSPACE, {
    query: 'chat',
    mode: 'names',
    cwd: '/etc',
    rootPath: '/etc',
  });
  expect(mocks.search).toHaveBeenCalledWith(
    root,
    expect.objectContaining({
      conversationId: 'conversation',
      projectId: 'project',
      query: 'chat',
      mode: 'names',
    }),
    undefined,
    expect.any(AbortSignal),
    { showHiddenEntries: false }
  );
});
// 审计 F6：同一会话每次按键（150ms 防抖）都发新搜索，Main 要取消上一个 rg；别的会话、别的窗口互不影响
it('同一窗口同一会话的新搜索取消上一个，其他会话与窗口的搜索不受影响', async () => {
  const finishAll: Array<() => void> = [];
  mocks.search.mockImplementation(
    (_cwd, _request, _run, signal) =>
      new Promise((resolve) => {
        finishAll.push(() => resolve({ ok: true, mode: 'content', hits: [], truncated: false }));
        (signal as AbortSignal | undefined)?.addEventListener('abort', () =>
          resolve({ ok: false, error: 'cancelled' })
        );
      })
  );
  const search = (sender: number, request: Record<string, unknown>) =>
    mocks.handlers.get(IPC_CHANNELS.FILES_SEARCH_WORKSPACE)?.(
      { sender: { id: sender } },
      { conversationId: 'conversation', projectId: 'project', mode: 'content', ...request }
    );
  const settled = (promise: Promise<unknown> | undefined) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('pending'), 50))]);
  const first = search(1, { query: 'a' });
  const otherConversation = search(1, { conversationId: 'other', query: 'a' });
  const otherWindow = search(2, { query: 'a' });
  const latest = search(1, { query: 'ab' });
  expect(await settled(first)).toEqual({ ok: false, error: 'cancelled' });
  expect(await settled(otherConversation)).toBe('pending');
  expect(await settled(otherWindow)).toBe('pending');
  expect(await settled(latest)).toBe('pending');
  for (const finish of finishAll) finish();
  await Promise.all([otherConversation, otherWindow, latest]);
});

describe('工作区外文件只定位（#157）', () => {
  let outsideDir = '';
  beforeEach(() => {
    outsideDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'files-outside-')));
  });
  afterEach(() => rmSync(outsideDir, { recursive: true, force: true }));
  const revealExternal = (file: unknown) =>
    mocks.handlers.get(IPC_CHANNELS.FILES_REVEAL_EXTERNAL)?.(
      { sender: { id: 7 } },
      { conversationId: 'conversation', projectId: 'project', path: file }
    );

  it('本会话写入工具写过的文件直接定位，不弹确认、不打开', async () => {
    const file = path.join(outsideDir, 'report.md');
    writeFileSync(file, 'x');
    mocks.sessionMessages.mockResolvedValue([
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'w', name: 'write', arguments: { path: file } }],
      },
      { role: 'toolResult', toolName: 'write', toolCallId: 'w', content: [] },
    ]);
    expect(await revealExternal(file)).toEqual({ ok: true });
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(file);
    expect(mocks.confirmReveal).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it('未被本会话写过：Main 先弹确认框显示真实路径，取消则不定位', async () => {
    const file = path.join(outsideDir, 'unknown.md');
    writeFileSync(file, 'x');
    expect(await revealExternal(file)).toEqual({ ok: false, error: 'cancelled' });
    expect(mocks.confirmReveal).toHaveBeenCalledWith(7, file, expect.any(String));
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    mocks.confirmReveal.mockResolvedValue(true);
    expect(await revealExternal(file)).toEqual({ ok: true });
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(file);
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it('会话记录读取失败按未写过处理', async () => {
    const file = path.join(outsideDir, 'x.md');
    writeFileSync(file, 'x');
    mocks.sessionMessages.mockRejectedValue(new Error('broken'));
    expect(await revealExternal(file)).toEqual({ ok: false, error: 'cancelled' });
    expect(mocks.confirmReveal).toHaveBeenCalled();
  });

  it('不存在、目录、相对路径：invalid-path，不弹确认、不定位', async () => {
    for (const input of [path.join(outsideDir, 'missing.md'), outsideDir, 'x.md', 1]) {
      expect(await revealExternal(input)).toEqual({ ok: false, error: 'invalid-path' });
    }
    expect(mocks.confirmReveal).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it('身份不符或 SSH 项目不定位本机路径', async () => {
    const file = path.join(outsideDir, 'x.md');
    writeFileSync(file, 'x');
    mocks.conversation = { projectId: 'other', lifecycle: 'active' };
    expect(await revealExternal(file)).toEqual({ ok: false, error: 'unavailable' });
    mocks.conversation = { projectId: 'project', lifecycle: 'active' };
    mocks.project = { ...mocks.project, kind: 'ssh' };
    expect(await revealExternal(file)).toEqual({ ok: false, error: 'unsupported' });
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });
  it('秘书与 Bot 工作区的工作区外文件仍先确认再定位', async () => {
    const file = path.join(outsideDir, 'report.md');
    writeFileSync(file, 'x');
    mocks.conversation = {
      projectId: 'project',
      lifecycle: 'active',
      bot: { botId: '33333333-3333-4333-8333-333333333333', chatId: null },
    };
    for (const kind of ['secretary', 'bot-home']) {
      mocks.project.kind = kind;
      mocks.confirmReveal.mockResolvedValueOnce(false);
      expect(await revealExternal(file)).toEqual({ ok: false, error: 'cancelled' });
    }
    expect(mocks.confirmReveal).toHaveBeenCalledTimes(2);
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
  });
});

describe('SSH 文件监听', () => {
  function watchSender(id: number) {
    const sender = {
      id,
      destroyed: false,
      once: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => sender.destroyed,
    };
    return sender;
  }
  const watch = (channel: string, sender: ReturnType<typeof watchSender>) =>
    mocks.handlers.get(channel)?.(
      { sender },
      { conversationId: 'conversation', projectId: 'project', rel: 'file' }
    );
  const cksumCalls = () => mocks.exec.mock.calls.filter(([args]) => args[0] === 'cksum');
  /** 远端路径校验（bash realpath 脚本）挂起，由测试决定何时放行；cksum 照常返回 */
  function holdPathCheck(): () => void {
    let pass = () => {};
    mocks.exec.mockImplementation((args: string[]) =>
      args[0] === 'bash'
        ? new Promise((resolve) => {
            pass = () => resolve({ code: 0, stdout: '', stderr: '' });
          })
        : Promise.resolve({ code: 0, stdout: '1 2 file\n', stderr: '' })
    );
    return () => pass();
  }

  beforeEach(() => {
    mocks.project.kind = 'ssh';
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 审计 J4：exec 超时或 ssh 起不来会 reject；轮询没兜底就成了未处理 rejection，无界面服务端（Node ≥22）默认直接退出
  it('轮询时 ssh 失败不产生未处理的 rejection', async () => {
    const rejections: unknown[] = [];
    const record = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', record);
    const sender = watchSender(201);
    mocks.exec.mockImplementation(async (args: string[]) => {
      if (args[0] === 'cksum') throw new Error('ssh command timed out after 10000ms');
      return { code: 0, stdout: '', stderr: '' };
    });
    try {
      expect(await watch(IPC_CHANNELS.FILES_WATCH_START, sender)).toEqual({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(cksumCalls()).toHaveLength(1);
      expect(rejections).toEqual([]);
    } finally {
      await watch(IPC_CHANNELS.FILES_WATCH_STOP, sender);
      process.off('unhandledRejection', record);
    }
  });

  // 审计 J4：远端卡住时一轮要等 10s 才超时，轮询每 2s 一轮，没有在途标记会叠出一串 ssh 进程
  it('上一轮还没回来时不叠加新的 ssh 轮询', async () => {
    vi.useFakeTimers();
    const sender = watchSender(202);
    mocks.exec.mockImplementation((args: string[]) =>
      args[0] === 'cksum'
        ? new Promise(() => {})
        : Promise.resolve({ code: 0, stdout: '', stderr: '' })
    );
    try {
      expect(await watch(IPC_CHANNELS.FILES_WATCH_START, sender)).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(cksumCalls()).toHaveLength(1);
    } finally {
      await watch(IPC_CHANNELS.FILES_WATCH_STOP, sender);
    }
  });

  // 审计 J4：路径校验是一次 ssh 往返，期间关掉标签时 stop 先到、释放的是空，之后建立的轮询再也没人释放
  it('路径校验期间到达的 stop 作废这次监听，不留下轮询', async () => {
    vi.useFakeTimers();
    const sender = watchSender(203);
    const passCheck = holdPathCheck();
    try {
      const started = watch(IPC_CHANNELS.FILES_WATCH_START, sender);
      expect(await watch(IPC_CHANNELS.FILES_WATCH_STOP, sender)).toEqual({ ok: true });
      passCheck();
      await started;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(cksumCalls()).toEqual([]);
    } finally {
      await watch(IPC_CHANNELS.FILES_WATCH_STOP, sender);
    }
  });

  // 同一隐患的另一条路：路径校验期间窗口销毁，destroyed 钩子只清得到已建立的监听
  it('路径校验期间窗口销毁，不再建立轮询', async () => {
    vi.useFakeTimers();
    const sender = watchSender(204);
    const passCheck = holdPathCheck();
    try {
      const started = watch(IPC_CHANNELS.FILES_WATCH_START, sender);
      sender.destroyed = true;
      passCheck();
      await started;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(cksumCalls()).toEqual([]);
    } finally {
      await watch(IPC_CHANNELS.FILES_WATCH_STOP, sender);
    }
  });

  it('路径校验通过后照常轮询，内容变化时推送 change，stop 后停止', async () => {
    vi.useFakeTimers();
    const sender = watchSender(205);
    let sum = '1 2 file\n';
    mocks.exec.mockImplementation(async (args: string[]) =>
      args[0] === 'cksum'
        ? { code: 0, stdout: sum, stderr: '' }
        : { code: 0, stdout: '', stderr: '' }
    );
    expect(await watch(IPC_CHANNELS.FILES_WATCH_START, sender)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    sum = '3 4 file\n';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.FILES_WATCH_EVENT, {
      conversationId: 'conversation',
      rel: 'file',
      type: 'change',
    });
    expect(await watch(IPC_CHANNELS.FILES_WATCH_STOP, sender)).toEqual({ ok: true });
    const calls = cksumCalls().length;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(cksumCalls()).toHaveLength(calls);
  });
});

describe('本地文件树监听与 ignored 标注', () => {
  function watchSender(id: number) {
    const sender = {
      id,
      destroyed: false,
      once: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => sender.destroyed,
    };
    return sender;
  }
  const tree = (
    channel: string,
    sender: ReturnType<typeof watchSender>,
    request: Record<string, unknown> = {}
  ) =>
    mocks.handlers.get(channel)?.(
      { sender },
      { conversationId: 'conversation', projectId: 'project', ...request }
    );
  const waitFor = async (fn: () => boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fn()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return fn();
  };

  it('目录变动后推送一次 change 事件，重复事件合并；stop 后不再推送', async () => {
    const sender = watchSender(301);
    try {
      expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: [''] })).toEqual({
        ok: true,
      });
      writeFileSync(path.join(root, 'a.txt'), 'a');
      writeFileSync(path.join(root, 'b.txt'), 'b');
      expect(await waitFor(() => sender.send.mock.calls.length > 0)).toBe(true);
      expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.FILES_TREE_WATCH_EVENT, {
        conversationId: 'conversation',
        type: 'change',
      });
      expect(sender.send).toHaveBeenCalledTimes(1);
      expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_STOP, sender)).toEqual({ ok: true });
      sender.send.mockClear();
      writeFileSync(path.join(root, 'c.txt'), 'c');
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(sender.send).not.toHaveBeenCalled();
    } finally {
      await tree(IPC_CHANNELS.FILES_TREE_WATCH_STOP, sender);
    }
  });

  it('拒绝越界目录和过多目录，SSH 项目不支持', async () => {
    const sender = watchSender(302);
    expect(
      await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: ['../outside'] })
    ).toEqual({ ok: false, error: 'invalid-path' });
    expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: 'root' })).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(
      await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, {
        dirs: Array.from({ length: 257 }, (_, i) => `d${i}`),
      })
    ).toEqual({ ok: false, error: 'unavailable' });
    mocks.project.kind = 'ssh';
    expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: [''] })).toEqual({
      ok: false,
      error: 'unsupported',
    });
    // SSH 项目即使未配置 sshHost/凭据，也应返回 unsupported 而不是 unavailable
    mocks.project.sshHost = '';
    expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: [''] })).toEqual({
      ok: false,
      error: 'unsupported',
    });
  });

  it('工作区迁移中拒绝启动树监听；cwd 切换到新目录时即使相对 dirs 相同也会切换 watcher', async () => {
    const sender = watchSender(303);
    const nextRoot = mkdtempSync(path.join(os.tmpdir(), 'enso-files-next-'));
    try {
      mocks.busy.mockReturnValueOnce(true);
      expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: [''] })).toEqual({
        ok: false,
        error: 'unavailable',
      });

      expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: [''] })).toEqual({
        ok: true,
      });
      mocks.project.canonicalPath = nextRoot;
      expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: [''] })).toEqual({
        ok: true,
      });
      sender.send.mockClear();
      writeFileSync(path.join(nextRoot, 'moved.txt'), 'ok');
      expect(await waitFor(() => sender.send.mock.calls.length > 0)).toBe(true);
      expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.FILES_TREE_WATCH_EVENT, {
        conversationId: 'conversation',
        type: 'change',
      });
    } finally {
      await tree(IPC_CHANNELS.FILES_TREE_WATCH_STOP, sender);
      rmSync(nextRoot, { recursive: true, force: true });
    }
  });

  it('窗口销毁时自动停止并释放文件树监听', async () => {
    let onDestroyed: (() => void) | undefined;
    const sender = {
      id: 304,
      destroyed: false,
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'destroyed') onDestroyed = listener;
      }),
      send: vi.fn(),
      isDestroyed: () => sender.destroyed,
    };
    expect(await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, { dirs: ['', '.'] })).toEqual({
      ok: true,
    });
    sender.destroyed = true;
    onDestroyed?.();
    sender.send.mockClear();
    writeFileSync(path.join(root, 'after-destroy.txt'), 'x');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('listDir 给被 .gitignore 忽略的条目加 ignored 标记，非仓库保持原样', async () => {
    writeFileSync(path.join(root, 'file'), 'x');
    const plain = await invoke(IPC_CHANNELS.FILES_LIST_DIR, { rel: '' });
    expect(plain).toEqual({
      ok: true,
      entries: [{ name: 'file', kind: 'file' }],
    });

    spawnSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\nignored-dir/\n');
    writeFileSync(path.join(root, 'ignored.txt'), '');
    mkdirSync(path.join(root, 'ignored-dir'));
    mkdirSync(path.join(root, 'kept-dir'));
    const listed = await invoke(IPC_CHANNELS.FILES_LIST_DIR, { rel: '' });
    expect(listed).toMatchObject({
      ok: true,
      entries: expect.arrayContaining([
        expect.objectContaining({ name: 'ignored.txt', kind: 'file', ignored: true }),
        expect.objectContaining({ name: 'ignored-dir', kind: 'dir', ignored: true }),
        expect.objectContaining({ name: 'kept-dir', kind: 'dir' }),
        expect.objectContaining({ name: '.gitignore', kind: 'file' }),
      ]),
    });
    const entries = (listed as { ok: true; entries: { name: string }[] }).entries;
    expect(entries.find((entry) => entry.name === 'kept-dir')).not.toHaveProperty('ignored');
    expect(entries.find((entry) => entry.name === '.gitignore')).not.toHaveProperty('ignored');
  });

  it('隐藏条目开关关闭时不监听已展开的隐藏/忽略目录，开启后允许 node_modules 变动触发刷新', async () => {
    const sender = watchSender(305);
    mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(path.join(root, '.claude'), { recursive: true });
    try {
      mocks.readSettings.mockReturnValue({
        'enso-settings': { state: { filesShowHiddenEntries: true } },
      });
      expect(
        await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, {
          dirs: ['', 'node_modules', '.claude'],
        })
      ).toEqual({ ok: true });
      sender.send.mockClear();
      writeFileSync(path.join(root, 'node_modules', 'added.txt'), 'a');
      expect(await waitFor(() => sender.send.mock.calls.length > 0)).toBe(true);

      // 切回关闭：即使 renderer 仍记住展开过的隐藏/忽略目录，Main 也要停掉对它们的监听
      mocks.readSettings.mockReturnValue({
        'enso-settings': { state: { filesShowHiddenEntries: false } },
      });
      expect(
        await tree(IPC_CHANNELS.FILES_TREE_WATCH_START, sender, {
          dirs: ['', 'node_modules', '.claude'],
        })
      ).toEqual({ ok: true });
      sender.send.mockClear();
      writeFileSync(path.join(root, 'node_modules', 'pkg', 'quiet.txt'), 'q');
      writeFileSync(path.join(root, '.claude', 'quiet.txt'), 'q');
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(sender.send).not.toHaveBeenCalled();

      // 根目录的普通文件变化仍正常触发
      writeFileSync(path.join(root, 'visible.txt'), 'v');
      expect(await waitFor(() => sender.send.mock.calls.length > 0)).toBe(true);
    } finally {
      await tree(IPC_CHANNELS.FILES_TREE_WATCH_STOP, sender);
    }
  });
});
