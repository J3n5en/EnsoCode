import { afterEach, describe, expect, it, vi } from 'vitest';
import { agySessionFor, closeAllAgySessions, evictAgySessionIfMatch } from './registry';
import type { AgySession } from './session';

function makeStubSession(initialPhase: 'session-ready' | 'prompting' | 'failed' = 'session-ready') {
  let currentPhase = initialPhase;
  let closeCalls = 0;
  const session: AgySession = {
    phase: () =>
      currentPhase === 'failed'
        ? { phase: 'failed', message: 'boom' }
        : ({
            phase: currentPhase,
            sessionId: 's-1',
            version: '1.5.22',
            canAppendSystemPrompt: true,
            configOptions: [],
            modes: [],
          } as ReturnType<AgySession['phase']>),
    sessionId: () => 's-1',
    resumed: false,
    ensoTools: [],
    turn: vi.fn(),
    steer: () => false,
    close: async () => {
      closeCalls += 1;
    },
  };
  return {
    session,
    setPhase: (next: 'session-ready' | 'prompting' | 'failed') => {
      currentPhase = next;
    },
    closeCalls: () => closeCalls,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  await closeAllAgySessions();
});

describe('agy session registry resilience and idle eviction', () => {
  it('reopens automatically when a cached session enters failed phase or is evicted on process exit', async () => {
    const first = makeStubSession('session-ready');
    const second = makeStubSession('session-ready');
    let opens = 0;
    const open = async () => {
      opens += 1;
      return opens === 1 ? first.session : second.session;
    };

    const s1 = await agySessionFor('enso-a', 'k1', open);
    expect(s1).toBe(first.session);
    expect(opens).toBe(1);

    // 会话运行期出错变为 failed：再次取用时不再返回死会话，而是先关旧再开新
    first.setPhase('failed');
    const s2 = await agySessionFor('enso-a', 'k1', open);
    expect(s2).toBe(second.session);
    expect(opens).toBe(2);
    expect(first.closeCalls()).toBe(1);

    // 子进程意外退出触发 evictAgySessionIfMatch：只摘除匹配的实例
    evictAgySessionIfMatch('enso-a', first.session);
    expect(await agySessionFor('enso-a', 'k1', async () => first.session)).toBe(second.session);

    evictAgySessionIfMatch('enso-a', second.session);
    const third = makeStubSession('session-ready');
    expect(await agySessionFor('enso-a', 'k1', async () => third.session)).toBe(third.session);
  });

  it('evicts idle sessions after TTL, but never kills an actively prompting turn', async () => {
    vi.useFakeTimers();
    const active = makeStubSession('prompting');
    await agySessionFor('enso-idle', 'k1', async () => active.session, 1_000);

    // 正在流式回合中：超过 TTL 也不杀
    await vi.advanceTimersByTimeAsync(1_500);
    expect(active.closeCalls()).toBe(0);

    // 回合结束回到 session-ready：再过一个 TTL 自动回收进程
    active.setPhase('session-ready');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(active.closeCalls()).toBe(1);

    // 回收后下次发言自动重新 open
    const reopened = makeStubSession('session-ready');
    const next = await agySessionFor('enso-idle', 'k1', async () => reopened.session, 1_000);
    expect(next).toBe(reopened.session);
  });
});
