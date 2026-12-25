import { decodeRemoteValue } from '@enso/pair';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import {
  createRemoteSystemActionQueue,
  executeNotificationAction,
  parseNativeSystemAction,
} from './systemActions';

describe('parseNativeSystemAction', () => {
  it('校验审批允许/拒绝动作必须携带精确 actionId 且 kind 为 approval', () => {
    expect(
      parseNativeSystemAction({
        id: 'act-1',
        type: 'notification-action',
        action: 'allow',
        sessionId: 's-1',
        kind: 'approval',
        actionId: 'apr-99',
      })
    ).toEqual({
      id: 'act-1',
      type: 'notification-action',
      action: 'allow',
      sessionId: 's-1',
      kind: 'approval',
      actionId: 'apr-99',
    });

    expect(
      parseNativeSystemAction({
        id: 'act-2',
        type: 'notification-action',
        action: 'allow',
        sessionId: 's-1',
        kind: 'approval',
      })
    ).toBeNull();

    expect(
      parseNativeSystemAction({
        id: 'act-3',
        type: 'notification-action',
        action: 'deny',
        sessionId: 's-1',
        kind: 'ask',
        actionId: 'ask-1',
      })
    ).toBeNull();
  });

  it('校验 ask 与 turn_end 快捷回复动作', () => {
    expect(
      parseNativeSystemAction({
        id: 'act-4',
        type: 'notification-action',
        action: 'reply',
        sessionId: 's-1',
        kind: 'ask',
        actionId: 'ask-7',
        text: '选方案 A',
      })
    ).toMatchObject({ action: 'reply', kind: 'ask', actionId: 'ask-7', text: '选方案 A' });

    expect(
      parseNativeSystemAction({
        id: 'act-5',
        type: 'notification-action',
        action: 'reply',
        sessionId: 's-1',
        kind: 'ask',
        text: '缺少 actionId',
      })
    ).toBeNull();

    expect(
      parseNativeSystemAction({
        id: 'act-6',
        type: 'notification-action',
        action: 'reply',
        sessionId: 's-1',
        kind: 'turn_end',
        text: '继续下一步',
      })
    ).toMatchObject({ action: 'reply', kind: 'turn_end', text: '继续下一步' });
  });

  it('只有系统快捷指令标明 autoSend 的消息才带自动发送标记', () => {
    const base = { id: 'int-3', type: 'app-intent', intent: 'send-message', text: 'hi' };
    expect(parseNativeSystemAction({ ...base, autoSend: true })).toMatchObject({ autoSend: true });
    for (const autoSend of [undefined, false, 'true', 1]) {
      expect(parseNativeSystemAction({ ...base, autoSend })).not.toHaveProperty('autoSend');
    }
  });

  it('校验 app-intent 与 share-handoff 负载并拒绝路径穿越附件 URL', () => {
    expect(
      parseNativeSystemAction({
        id: 'int-1',
        type: 'app-intent',
        intent: 'send-message',
        text: '帮我查日志',
      })
    ).toEqual({
      id: 'int-1',
      type: 'app-intent',
      intent: 'send-message',
      text: '帮我查日志',
    });
    expect(
      parseNativeSystemAction({ id: 'int-2', type: 'app-intent', intent: 'send-message' })
    ).toBeNull();

    expect(
      parseNativeSystemAction({
        id: 'sh-1',
        type: 'share-handoff',
        shareId: 'item_1',
        text: '看图',
        urls: ['https://example.com'],
        attachments: [
          {
            fileName: 'shot.png',
            mimeType: 'image/png',
            byteSize: 128,
            isImage: true,
            url: '/__enso-share/item_1/shot.png',
          },
          {
            fileName: 'bad.png',
            mimeType: 'image/png',
            byteSize: 12,
            isImage: true,
            url: '/__enso-share/../etc/passwd',
          },
        ],
      })
    ).toEqual({
      id: 'sh-1',
      type: 'share-handoff',
      shareId: 'item_1',
      text: '看图',
      urls: ['https://example.com'],
      attachments: [
        {
          fileName: 'shot.png',
          mimeType: 'image/png',
          byteSize: 128,
          isImage: true,
          url: '/__enso-share/item_1/shot.png',
        },
      ],
    });
  });
});

describe('executeNotificationAction', () => {
  it('审批动作调用 AGENT_APPROVAL_RESPOND 并带精确 actionId', async () => {
    const nudge = vi.fn();
    const invoke = vi.fn(async () => JSON.stringify({ ok: true }));
    const res = await executeNotificationAction(
      {
        id: 'a1',
        type: 'notification-action',
        action: 'allow',
        sessionId: 'sess-1',
        kind: 'approval',
        actionId: 'apr-123',
      },
      { nudge, waitForInvoker: async () => invoke }
    );
    expect(res).toEqual({ ok: true });
    expect(nudge).toHaveBeenCalledWith('notification-action');
    expect(invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.AGENT_APPROVAL_RESPOND,
      JSON.stringify(['sess-1', 'apr-123', 'allow']),
      expect.anything()
    );
  });

  it('ask 回复调用 AGENT_ASK_RESPOND，turn_end 回复调用 AGENT_PROMPT 并保留 undefined images 与 deliveryId', async () => {
    const invoke = vi.fn(async () => JSON.stringify({ ok: true }));
    const askRes = await executeNotificationAction(
      {
        id: 'a2',
        type: 'notification-action',
        action: 'reply',
        sessionId: 'sess-2',
        kind: 'ask',
        actionId: 'ask-9',
        text: '同意',
      },
      { nudge: () => {}, waitForInvoker: async () => invoke }
    );
    expect(askRes).toEqual({ ok: true });
    expect(invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.AGENT_ASK_RESPOND,
      JSON.stringify(['sess-2', 'ask-9', '同意']),
      expect.anything()
    );

    const turnRes = await executeNotificationAction(
      {
        id: 'a3',
        type: 'notification-action',
        action: 'reply',
        sessionId: 'sess-3',
        kind: 'turn_end',
        text: '再跑一遍测试',
      },
      {
        nudge: () => {},
        waitForInvoker: async () => invoke,
        createDeliveryId: () => 'deliv-1',
      }
    );
    expect(turnRes).toEqual({ ok: true });
    const [ch, rawPayload] = (invoke.mock.calls[1] ?? []) as unknown[];
    expect(ch).toBe(IPC_CHANNELS.AGENT_PROMPT);
    expect(decodeRemoteValue(JSON.parse(rawPayload as string))).toEqual([
      'sess-3',
      '再跑一遍测试',
      undefined,
      'deliv-1',
    ]);
  });

  it('宿主返回过期/拒绝错误或隧道不可用时返回 ok:false', async () => {
    const stale = await executeNotificationAction(
      {
        id: 'a4',
        type: 'notification-action',
        action: 'deny',
        sessionId: 'sess-1',
        kind: 'approval',
        actionId: 'stale-apr',
      },
      {
        nudge: () => {},
        waitForInvoker: async () => async () =>
          JSON.stringify({ ok: false, error: 'approval already resolved' }),
      }
    );
    expect(stale).toEqual({ ok: false, error: 'approval already resolved' });

    const offline = await executeNotificationAction(
      {
        id: 'a5',
        type: 'notification-action',
        action: 'allow',
        sessionId: 'sess-1',
        kind: 'approval',
        actionId: 'apr-1',
      },
      { nudge: () => {}, waitForInvoker: async () => null }
    );
    expect(offline).toEqual({ ok: false, error: 'tunnel-unavailable' });
  });

  it('超时即取消还没送达的请求；点按钮太久以前的动作不再执行', async () => {
    vi.useFakeTimers();
    try {
      const allow = {
        id: 'a6',
        type: 'notification-action',
        action: 'allow',
        sessionId: 'sess-1',
        kind: 'approval',
        actionId: 'apr-1',
        createdAt: Date.now(),
      };
      const parsed = parseNativeSystemAction(allow);
      if (parsed?.type !== 'notification-action') throw new Error('unreachable');

      let cancelled = false;
      const run = executeNotificationAction(parsed, {
        nudge: () => {},
        waitForInvoker: async () => (_channel, _payload, opts) => {
          opts?.signal?.addEventListener('abort', () => {
            cancelled = true;
          });
          return new Promise<string>(() => {});
        },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await run).toMatchObject({ ok: false });
      expect(cancelled).toBe(true);

      // 原生侧早已告诉用户失败（15 秒前点的），页面刚起来才收到：不能再放行
      const invoke = vi.fn(async () => JSON.stringify({ ok: true }));
      const late = await executeNotificationAction(parsed, {
        nudge: () => {},
        waitForInvoker: async () => invoke,
      });
      expect(late.ok).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createRemoteSystemActionQueue', () => {
  it('冷启动先缓冲，iframe 订阅后按序刷出且 ack 幂等', () => {
    const acks: Array<[string, boolean, string | undefined]> = [];
    const queue = createRemoteSystemActionQueue((id, ok, err) => acks.push([id, ok, err]), 2);

    queue.enqueue({ id: '1', type: 'app-intent', intent: 'new-chat' });
    queue.enqueue({ id: '2', type: 'app-intent', intent: 'open-approvals' });
    queue.enqueue({ id: '3', type: 'app-intent', intent: 'open-secretary' });
    expect(acks).toEqual([['1', false, 'evicted']]);
    expect(queue.pendingCount()).toBe(2);

    const received: string[] = [];
    const off = queue.subscribe((json) => received.push(json));
    expect(received.map((s) => JSON.parse(s).id)).toEqual(['2', '3']);
    expect(queue.pendingCount()).toBe(0);

    queue.ack('2', true);
    queue.ack('2', false, 'dup');
    expect(acks).toEqual([
      ['1', false, 'evicted'],
      ['2', true, undefined],
    ]);
    off();
  });
});
