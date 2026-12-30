import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  completeText: vi.fn(),
  abortCompleteText: vi.fn(() => ({ ok: true })),
  spawnSession: vi.fn((..._args: unknown[]) => ({ ok: true })),
  abortSession: vi.fn(() => ({ ok: true })),
  releaseParentSession: vi.fn(async () => ({ ok: true })),
  isAgentWorkerReady: vi.fn(() => true),
  resolveModelSelection: vi.fn(),
  readSettings: vi.fn((): unknown => ({
    'enso-settings': { state: { defaultModel: { providerId: 'p', modelId: 'm' } } },
  })),
  credentials: vi.fn(async () => new Set<string>()),
  isMainWebContents: vi.fn(() => true),
  authorityConversation: vi.fn(),
  workspace: vi.fn(),
  resolveBtwResumeFile: vi.fn(),
  prepareParent: vi.fn(),
  linkBtw: vi.fn(),
  unlinkBtw: vi.fn(),
  currentIdentity: vi.fn(),
  sessionFile: vi.fn(),
  cleanup: vi.fn(),
  openPluginSession: vi.fn(async () => undefined),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
  },
  app: { getPath: () => '/tmp' },
}));

vi.mock('../services/renderers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/renderers')>()),
  isMainRenderer: mocks.isMainWebContents,
}));
vi.mock('./settings', () => ({ readSettings: mocks.readSettings }));
vi.mock('../services/oauthProviders', () => ({
  readStoredOauthCredentialKeys: mocks.credentials,
}));
vi.mock('../services/agentHost', () => ({
  abortCompleteText: mocks.abortCompleteText,
  abortSession: mocks.abortSession,
  completeText: mocks.completeText,
  isAgentWorkerReady: mocks.isAgentWorkerReady,
  releaseParentSession: mocks.releaseParentSession,
  resolveModelSelection: mocks.resolveModelSelection,
  spawnSession: mocks.spawnSession,
}));
vi.mock('../services/sessionFileCleanup', () => ({
  removeConversationSessionFiles: mocks.cleanup,
}));
vi.mock('./agent', () => ({
  getSourceAuthorityRegistry: () => ({ conversation: mocks.authorityConversation }),
  openPluginSession: mocks.openPluginSession,
  resolveBtwResumeFile: mocks.resolveBtwResumeFile,
  resolveConversationWorkspace: mocks.workspace,
}));
vi.mock('./sessionIndex', () => ({
  agentSessionIndex: {
    prepareParent: mocks.prepareParent,
    linkBtw: mocks.linkBtw,
    unlinkBtw: mocks.unlinkBtw,
    currentIdentity: mocks.currentIdentity,
    sessionFile: mocks.sessionFile,
  },
}));

import { registerBtwHandlers } from './btw';

const event = { sender: { id: 1 } };

function handle(channel: string): (...args: unknown[]) => unknown {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`missing ${channel}`);
  return fn;
}

describe('btw IPC', () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.completeText.mockReset();
    mocks.abortCompleteText.mockReset().mockReturnValue({ ok: true });
    mocks.isAgentWorkerReady.mockReturnValue(true);
    mocks.isMainWebContents.mockReturnValue(true);
    mocks.credentials.mockResolvedValue(new Set());
    mocks.resolveModelSelection.mockReturnValue({
      ok: true,
      selection: { config: { modelId: 'm' } },
    });
    mocks.spawnSession.mockReset().mockReturnValue({ ok: true });
    mocks.abortSession.mockReset().mockReturnValue({ ok: true });
    mocks.releaseParentSession.mockReset().mockResolvedValue({ ok: true });
    mocks.authorityConversation.mockReset().mockReturnValue(undefined);
    mocks.workspace
      .mockReset()
      .mockReturnValue({ cwd: '/repo', projectId: 'p', sessionFile: '/tmp/parent-1.jsonl' });
    mocks.resolveBtwResumeFile.mockReset().mockReturnValue(undefined);
    mocks.prepareParent.mockReset();
    mocks.linkBtw.mockReset();
    mocks.unlinkBtw.mockReset();
    mocks.currentIdentity.mockReset().mockReturnValue(undefined);
    mocks.sessionFile.mockReset();
    mocks.cleanup.mockReset();
    registerBtwHandlers();
  });

  it('拒绝脏请求和非主窗口', async () => {
    await expect(handle(IPC_CHANNELS.BTW_PROMPT)(event, { requestId: '' })).resolves.toEqual({
      ok: false,
      error: 'invalid request',
    });
    mocks.isMainWebContents.mockReturnValue(false);
    await expect(
      handle(IPC_CHANNELS.BTW_PROMPT)(event, {
        requestId: 'r1',
        conversationId: 'c1',
        systemPrompt: 's',
        userText: 'hi',
      })
    ).resolves.toEqual({ ok: false, error: 'not authorized' });
  });

  it('worker 未就绪时不发补全', async () => {
    mocks.isAgentWorkerReady.mockReturnValue(false);
    await expect(
      handle(IPC_CHANNELS.BTW_PROMPT)(event, {
        requestId: 'r1',
        conversationId: 'c1',
        systemPrompt: 's',
        userText: 'hi',
      })
    ).resolves.toEqual({ ok: false, error: 'Agent worker is not running.' });
    expect(mocks.completeText).not.toHaveBeenCalled();
  });

  it('把会话模型交给 completeText，中止走 abortCompleteText', async () => {
    mocks.completeText.mockResolvedValueOnce('aside answer');
    await expect(
      handle(IPC_CHANNELS.BTW_PROMPT)(event, {
        requestId: 'r1',
        conversationId: 'c1',
        systemPrompt: 's',
        userText: 'hi',
        sessionModel: { providerId: 'p', modelId: 'm' },
        reasoningEnabled: true,
        thinkingLevel: 'high',
      })
    ).resolves.toEqual({ ok: true, text: 'aside answer' });
    expect(mocks.completeText).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'r1',
        userText: 'hi',
        stream: true,
        reasoning: 'high',
      })
    );

    mocks.completeText.mockRejectedValueOnce(new Error('aborted'));
    await expect(
      handle(IPC_CHANNELS.BTW_PROMPT)(event, {
        requestId: 'r2',
        conversationId: 'c1',
        systemPrompt: 's',
        userText: 'hi',
      })
    ).resolves.toEqual({ ok: false, error: 'aborted', aborted: true });

    expect(handle(IPC_CHANNELS.BTW_ABORT)(event, { requestId: 'r1' })).toEqual({ ok: true });
    expect(mocks.abortCompleteText).toHaveBeenCalledWith('r1');
  });

  it('spawn 继承父工作区、分叉父会话并保持完整工具集以命中缓存', async () => {
    await expect(
      handle(IPC_CHANNELS.BTW_SPAWN)(event, {
        sessionId: 'btw-1',
        parentConversationId: 'parent-1',
        providerId: 'p',
        modelId: 'm',
        rolePrompt: 'You are aside',
        reasoningEnabled: true,
        thinkingLevel: 'low',
        presetId: 'coding',
        loadLocalSkills: false,
      })
    ).resolves.toEqual({ ok: true });
    expect(mocks.prepareParent).toHaveBeenCalled();
    expect(mocks.linkBtw).toHaveBeenCalledWith('btw-1', 'parent-1');
    // 旁支会话打开前问插件 session_open，带上所属主会话
    expect(mocks.openPluginSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'btw-1' }),
      expect.objectContaining({ sessionId: 'btw-1', cwd: '/repo' }),
      'parent-1'
    );
    const spawnCall = mocks.spawnSession.mock.calls[0];
    expect(spawnCall?.[0]).toEqual(expect.objectContaining({ sessionId: 'btw-1' }));
    expect(spawnCall?.[1]).toEqual(
      expect.objectContaining({
        sessionId: 'btw-1',
        providerId: 'p',
        modelId: 'm',
        cwd: '/repo',
        reasoningEnabled: true,
        thinkingLevel: 'low',
        approvalMode: 'full',
        presetId: 'coding',
        loadLocalSkills: false,
      })
    );
    expect(spawnCall?.[5]).toEqual(
      expect.objectContaining({
        rolePrompt: 'You are aside',
        longCacheEligible: false,
        forkFrom: 'parent-1',
        forkFromSessionFile: '/tmp/parent-1.jsonl',
      })
    );
    expect(spawnCall?.[5]).not.toHaveProperty('extraDisabledTools');
    expect(spawnCall?.[5]).not.toHaveProperty('omitDispatchTools');
  });

  it('spawn 支持 resumeFile 恢复持久化支线，恢复时不重复 forkFrom', async () => {
    mocks.resolveBtwResumeFile.mockReturnValue('/tmp/btw-1.jsonl');
    await expect(
      handle(IPC_CHANNELS.BTW_SPAWN)(event, {
        sessionId: 'btw-1',
        parentConversationId: 'parent-1',
        providerId: 'p',
        modelId: 'm',
        rolePrompt: '',
        resumeFile: '/tmp/btw-1.jsonl',
      })
    ).resolves.toEqual({ ok: true });
    const spawnCall = mocks.spawnSession.mock.calls[0];
    expect(spawnCall?.[0]).toEqual(expect.objectContaining({ sessionId: 'btw-1' }));
    expect(spawnCall?.[1]).toEqual(expect.objectContaining({ resumeFile: '/tmp/btw-1.jsonl' }));
    expect(spawnCall?.[5]).toEqual({ longCacheEligible: false });
  });

  it('spawn 拒绝占用中的会话 id 和缺失父会话', async () => {
    mocks.authorityConversation.mockReturnValue({ kind: 'root' });
    await expect(
      handle(IPC_CHANNELS.BTW_SPAWN)(event, {
        sessionId: 'btw-1',
        parentConversationId: 'parent-1',
        providerId: 'p',
        modelId: 'm',
        rolePrompt: 'You are aside',
      })
    ).resolves.toEqual({ ok: false, error: 'session id in use' });
    mocks.authorityConversation.mockReturnValue(undefined);
    mocks.workspace.mockReturnValue(null);
    await expect(
      handle(IPC_CHANNELS.BTW_SPAWN)(event, {
        sessionId: 'btw-1',
        parentConversationId: 'parent-1',
        providerId: 'p',
        modelId: 'm',
        rolePrompt: 'You are aside',
      })
    ).resolves.toEqual({ ok: false, error: 'parent conversation unavailable' });
    expect(mocks.spawnSession).not.toHaveBeenCalled();
  });

  it('dispose 释放 worker 并删 jsonl', async () => {
    mocks.currentIdentity.mockReturnValue({ sessionId: 'btw-1', generation: 'g1' });
    mocks.sessionFile.mockReturnValue('/tmp/agent/sessions/enso-btw-1.jsonl');
    await expect(handle(IPC_CHANNELS.BTW_DISPOSE)(event, { sessionId: 'btw-1' })).resolves.toEqual({
      ok: true,
    });
    expect(mocks.abortSession).toHaveBeenCalledWith({ sessionId: 'btw-1', generation: 'g1' });
    expect(mocks.releaseParentSession).toHaveBeenCalledWith({
      sessionId: 'btw-1',
      generation: 'g1',
    });
    expect(mocks.unlinkBtw).toHaveBeenCalledWith('btw-1');
    expect(mocks.cleanup).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'btw-1',
        sessionFile: '/tmp/agent/sessions/enso-btw-1.jsonl',
      })
    );
  });

  it('dispose 清理冷态已持久化支线的 jsonl 文件（重启后未启动场景）', async () => {
    mocks.currentIdentity.mockReturnValue(undefined);
    mocks.readSettings.mockReturnValue({
      'enso-conversations': {
        state: {
          conversations: {
            'btw-cold': {
              id: 'btw-cold',
              btwParentId: 'parent-1',
              sessionFile: '/tmp/agent/sessions/2026-12-30_pi-uuid.jsonl',
            },
          },
        },
      },
    });
    mocks.resolveBtwResumeFile.mockReturnValue('/tmp/agent/sessions/2026-12-30_pi-uuid.jsonl');
    await expect(
      handle(IPC_CHANNELS.BTW_DISPOSE)(event, { sessionId: 'btw-cold' })
    ).resolves.toEqual({ ok: true });
    expect(mocks.resolveBtwResumeFile).toHaveBeenCalledWith(
      'btw-cold',
      '/tmp/agent/sessions/2026-12-30_pi-uuid.jsonl'
    );
    expect(mocks.cleanup).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'btw-cold',
        sessionFile: '/tmp/agent/sessions/2026-12-30_pi-uuid.jsonl',
      })
    );
  });

  it('dispose 拒绝清理被其他会话占用的 sessionFile', async () => {
    mocks.currentIdentity.mockReturnValue(undefined);
    mocks.readSettings.mockReturnValue({
      'enso-conversations': {
        state: {
          conversations: {
            'other-btw': {
              id: 'other-btw',
              btwParentId: 'parent-1',
              sessionFile: '/tmp/agent/sessions/shared.jsonl',
            },
          },
        },
      },
    });
    mocks.resolveBtwResumeFile.mockReturnValue('/tmp/agent/sessions/shared.jsonl');
    await expect(
      handle(IPC_CHANNELS.BTW_DISPOSE)(event, {
        sessionId: 'btw-cold',
        sessionFile: '/tmp/agent/sessions/shared.jsonl',
      })
    ).resolves.toEqual({ ok: true });
    expect(mocks.cleanup).toHaveBeenCalledWith(
      expect.not.objectContaining({
        sessionFile: '/tmp/agent/sessions/shared.jsonl',
      })
    );
  });
});
