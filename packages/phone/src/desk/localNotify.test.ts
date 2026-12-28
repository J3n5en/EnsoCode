import { describe, expect, it, vi } from 'vitest';
import type { NativeLocalNotificationPayload } from '../nativeBridge';
import { createLocalNotifyDispatcher } from './localNotify';

function setup(opts?: { enabled?: boolean; hidden?: boolean; viewed?: string | null }) {
  let enabled = opts?.enabled ?? true;
  let hidden = opts?.hidden ?? true;
  let viewed: string | null = opts?.viewed ?? 's1';
  const posted: NativeLocalNotificationPayload[] = [];
  const cleared: (string | undefined)[] = [];
  const dispatcher = createLocalNotifyDispatcher({
    isEnabled: () => enabled,
    isHidden: () => hidden,
    viewedSessionId: () => viewed,
    describeSession: (id) =>
      id === 's1'
        ? { title: '部署服务', projectName: 'infra' }
        : id === 's2'
          ? { title: null, projectName: 'mobile' }
          : null,
    post: vi.fn((payload) => posted.push(payload)),
    clear: vi.fn((sid) => cleared.push(sid)),
  });
  return {
    dispatcher,
    posted,
    cleared,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    setHidden: (v: boolean) => {
      hidden = v;
    },
    setViewed: (v: string | null) => {
      viewed = v;
    },
  };
}

describe('createLocalNotifyDispatcher', () => {
  it('posts approval, ask, and turn-end notifications when backgrounded and deduplicates by requestId', () => {
    const { dispatcher, posted, cleared } = setup({ hidden: true });

    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([
          {
            type: 'approval-request',
            identity: { sessionId: 's1' },
            request: { requestId: 'req-1', tool: 'bash', command: 'rm -rf dist' },
          },
        ])
      )
    ).toBe(true);

    // Duplicate requestId is ignored
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([
          {
            type: 'approval-request',
            identity: { sessionId: 's1' },
            request: { requestId: 'req-1', tool: 'bash', command: 'rm -rf dist' },
          },
        ])
      )
    ).toBe(false);

    expect(posted[0]).toEqual({
      id: 'approval:req-1',
      sessionId: 's1',
      kind: 'approval',
      title: '部署服务 · 等待审批',
      body: 'bash: rm -rf dist',
      actionId: 'req-1',
      actionSummary: 'rm -rf dist',
    });

    // Resolved clears session notifications
    dispatcher.handleAgentEventPayload(
      JSON.stringify([
        { type: 'approval-resolved', identity: { sessionId: 's1' }, requestId: 'req-1' },
      ])
    );
    expect(cleared).toEqual(['s1']);

    // Ask request
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([
          {
            type: 'ask-request',
            identity: { sessionId: 's2' },
            ask: { requestId: 'ask-1', question: '确认发布到生产环境吗？' },
          },
        ])
      )
    ).toBe(true);
    expect(posted[1]).toMatchObject({
      id: 'ask:ask-1',
      sessionId: 's2',
      kind: 'ask',
      title: 'mobile · 等待回复',
      body: '确认发布到生产环境吗？',
      actionId: 'ask-1',
    });

    // Turn completed & failed
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([{ type: 'turn-completed', identity: { sessionId: 's1' } }])
      )
    ).toBe(true);
    expect(posted[2]).toEqual({
      id: 'turn-end:s1',
      sessionId: 's1',
      kind: 'turn-end',
      title: '部署服务',
      body: '回合已完成',
    });

    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([{ type: 'turn-failed', identity: { sessionId: 's3' }, error: '上游超时' }])
      )
    ).toBe(true);
    expect(posted[3]).toEqual({
      id: 'turn-end:s3',
      sessionId: 's3',
      kind: 'turn-end',
      title: '执行失败',
      body: '上游超时',
    });
  });

  it('suppresses foreground noise for the active session, still alerts for another session, and ignores child subagents', () => {
    const { dispatcher, posted, setHidden } = setup({ hidden: false, viewed: 's1' });

    // Foreground turn-end is suppressed
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([{ type: 'turn-completed', identity: { sessionId: 's1' } }])
      )
    ).toBe(false);
    // Foreground approval on currently viewed session is suppressed
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([
          {
            type: 'approval-request',
            identity: { sessionId: 's1' },
            request: { requestId: 'r-same', tool: 'edit' },
          },
        ])
      )
    ).toBe(false);
    // Foreground approval on a different session still posts
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([
          {
            type: 'approval-request',
            identity: { sessionId: 's2' },
            request: { requestId: 'r-other', tool: 'bash' },
          },
        ])
      )
    ).toBe(true);
    expect(posted).toHaveLength(1);

    // Child subagent events are ignored even when backgrounded
    setHidden(true);
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([
          {
            type: 'approval-request',
            identity: { sessionId: 'child-1', parentSessionId: 's1' },
            request: { requestId: 'r-child', tool: 'bash' },
          },
        ])
      )
    ).toBe(false);
    expect(posted).toHaveLength(1);
  });

  it('does nothing when disabled', () => {
    const { dispatcher, posted, cleared } = setup({ enabled: false, hidden: true });
    expect(
      dispatcher.handleAgentEventPayload(
        JSON.stringify([{ type: 'turn-completed', identity: { sessionId: 's1' } }])
      )
    ).toBe(false);
    dispatcher.clearSession('s1');
    dispatcher.clearAll();
    expect(posted).toEqual([]);
    expect(cleared).toEqual([]);
  });
});
