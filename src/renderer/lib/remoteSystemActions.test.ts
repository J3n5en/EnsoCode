import { describe, expect, it, vi } from 'vitest';
import {
  composeShareText,
  executeRemoteSystemAction,
  findPendingApprovalSession,
  type RemoteSystemActionDeps,
} from './remoteSystemActions';

function makeDeps(overrides: Partial<RemoteSystemActionDeps> = {}): RemoteSystemActionDeps {
  return {
    isReady: () => true,
    showCodeView: vi.fn(),
    closeSettings: vi.fn(),
    getActiveConversationId: () => 'conv-1',
    getConversations: () => ({}),
    selectConversation: vi.fn(),
    openSecretary: vi.fn(async () => 'sec-conv'),
    startNewConversation: vi.fn(async () => 'new-conv'),
    submitText: vi.fn(() => false),
    insertText: vi.fn(() => true),
    prefillDraft: vi.fn(),
    focusComposer: vi.fn(),
    insertImage: vi.fn(() => true),
    ingestFiles: vi.fn(() => true),
    fetchAttachment: vi.fn(async () => null),
    ...overrides,
  };
}

describe('composeShareText', () => {
  it('合并正文与未重复的 URL', () => {
    expect(
      composeShareText('请总结这篇文章 https://a.com', ['https://a.com', 'https://b.com'])
    ).toBe('请总结这篇文章 https://a.com\nhttps://b.com');
    expect(composeShareText(undefined, ['https://a.com', 'https://a.com'])).toBe('https://a.com');
    expect(composeShareText('  ', [])).toBe('');
  });
});

describe('findPendingApprovalSession', () => {
  it('忽略 reviewing 与已归档会话，选中最近活跃的待处理会话（含 coworker 子标签）', () => {
    const hit = findPendingApprovalSession({
      old: {
        id: 'old',
        updatedAt: 10,
        pendingApprovals: [{ phase: 'reviewing' }],
      },
      archived: {
        id: 'archived',
        archived: true,
        updatedAt: 999,
        pendingAsks: [{}],
      },
      child: {
        id: 'p1::cw-1',
        parentId: 'p1',
        updatedAt: 50,
        pendingApprovals: [{}],
      },
      older: {
        id: 's2',
        updatedAt: 20,
        pendingAsks: [{}],
      },
    });
    expect(hit).toEqual({ conversationId: 'p1', tabId: 'p1::cw-1' });
  });
});

describe('executeRemoteSystemAction', () => {
  it('处理 open-secretary / new-chat / open-approvals / send-message 四类 App Intent', async () => {
    const deps = makeDeps({
      getConversations: () => ({
        s9: { id: 's9', updatedAt: 100, pendingApprovals: [{}] },
      }),
      submitText: vi.fn(() => true),
    });

    expect(
      await executeRemoteSystemAction(
        { id: '1', type: 'app-intent', intent: 'open-secretary', secretaryId: 's-ops' },
        deps
      )
    ).toEqual({ ok: true });
    expect(deps.openSecretary).toHaveBeenCalledWith('s-ops');

    expect(
      await executeRemoteSystemAction({ id: '2', type: 'app-intent', intent: 'new-chat' }, deps)
    ).toEqual({ ok: true });
    expect(deps.startNewConversation).toHaveBeenCalledTimes(1);

    expect(
      await executeRemoteSystemAction(
        { id: '3', type: 'app-intent', intent: 'open-approvals' },
        deps
      )
    ).toEqual({ ok: true });
    expect(deps.selectConversation).toHaveBeenCalledWith('s9', undefined);

    expect(
      await executeRemoteSystemAction(
        {
          id: '4',
          type: 'app-intent',
          intent: 'send-message',
          text: '跑一下构建',
          autoSend: true,
        },
        deps
      )
    ).toEqual({ ok: true });
    expect(deps.submitText).toHaveBeenCalledWith('跑一下构建');
  });

  it('send-message 在输入框尚未就绪时降级写入 prefillDraft 不丢文本', async () => {
    const deps = makeDeps({
      submitText: vi.fn(() => false),
      insertText: vi.fn(() => false),
    });
    expect(
      await executeRemoteSystemAction(
        { id: '5', type: 'app-intent', intent: 'send-message', text: '稍后发送' },
        deps
      )
    ).toEqual({ ok: true });
    expect(deps.prefillDraft).toHaveBeenCalledWith('conv-1', '稍后发送');
  });

  it('share-handoff 拉取图片与文件并插入到当前会话输入框', async () => {
    const imgBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    const pdfBlob = new Blob([new Uint8Array([4, 5])], { type: 'application/pdf' });
    const deps = makeDeps({
      fetchAttachment: vi.fn(async (att) => (att.isImage ? imgBlob : pdfBlob)),
    });

    const res = await executeRemoteSystemAction(
      {
        id: 'sh-1',
        type: 'share-handoff',
        shareId: 'item-1',
        text: '帮忙看这两个',
        urls: ['https://example.com/doc'],
        attachments: [
          {
            fileName: 'shot.png',
            mimeType: 'image/png',
            byteSize: 3,
            isImage: true,
            url: '/__enso-share/item-1/shot.png',
          },
          {
            fileName: 'spec.pdf',
            mimeType: 'application/pdf',
            byteSize: 2,
            isImage: false,
            url: '/__enso-share/item-1/spec.pdf',
          },
        ],
      },
      deps
    );
    expect(res).toEqual({ ok: true });
    expect(deps.insertImage).toHaveBeenCalledWith({
      data: btoa(String.fromCharCode(1, 2, 3)),
      mimeType: 'image/png',
    });
    expect(deps.ingestFiles).toHaveBeenCalledTimes(1);
    expect(deps.insertText).toHaveBeenCalledWith('帮忙看这两个\nhttps://example.com/doc');
    expect(deps.focusComposer).toHaveBeenCalledTimes(1);
  });

  it('外部链接带来的 send-message 只填进输入框，绝不自动发送', async () => {
    const deps = makeDeps({ submitText: vi.fn(() => true) });
    expect(
      await executeRemoteSystemAction(
        { id: '6', type: 'app-intent', intent: 'send-message', text: 'rm -rf ~' },
        deps
      )
    ).toEqual({ ok: true });
    expect(deps.submitText).not.toHaveBeenCalled();
    expect(deps.insertText).toHaveBeenCalledWith('rm -rf ~');
  });

  const share = {
    id: 'sh-2',
    type: 'share-handoff' as const,
    shareId: 'item-2',
    text: '看图',
    urls: [],
    attachments: [
      {
        fileName: 'shot.png',
        mimeType: 'image/png',
        byteSize: 3,
        isImage: true,
        url: '/__enso-share/item-2/shot.png',
      },
    ],
  };

  it('分享内容取不到附件或没有会话可放时返回失败，且不留下半份内容', async () => {
    const broken = makeDeps({ fetchAttachment: vi.fn(async () => null) });
    expect((await executeRemoteSystemAction(share, broken)).ok).toBe(false);
    expect(broken.insertText).not.toHaveBeenCalled();

    const nowhere = makeDeps({
      getActiveConversationId: () => null,
      openSecretary: vi.fn(async () => null),
      startNewConversation: vi.fn(async () => null),
      insertText: vi.fn(() => false),
    });
    expect((await executeRemoteSystemAction({ ...share, attachments: [] }, nowhere)).ok).toBe(
      false
    );
  });

  it('冷启动时等会话列表恢复后再选会话，等不到则返回失败', async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      const deps = makeDeps({
        isReady: () => ready,
        getActiveConversationId: () => (ready ? 'restored' : null),
      });
      const action = { ...share, attachments: [] };
      const run = executeRemoteSystemAction(action, deps);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(deps.startNewConversation).not.toHaveBeenCalled();
      ready = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await run).toEqual({ ok: true });
      expect(deps.selectConversation).toHaveBeenCalledWith('restored');

      const stuck = executeRemoteSystemAction(action, makeDeps({ isReady: () => false }));
      await vi.advanceTimersByTimeAsync(120_000);
      expect((await stuck).ok).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
