import type { SpawnModelConfig } from '@shared/types/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSessionRecapContext,
  createSessionRecapService,
  evaluateSessionRecapGate,
  extractSessionRecap,
  SESSION_RECAP_CACHE_LIMIT,
  SESSION_RECAP_IDLE_THRESHOLD_MS,
  type SessionRecapActivityItem,
  type SessionRecapServiceDeps,
} from './sessionRecap';

const BASE_TIME = Date.parse('2026-06-15T10:00:00.000Z');

const sampleCandidate = (modelId = 'fast-recap'): SpawnModelConfig =>
  ({
    settingsProviderId: 'title-p',
    modelId,
  }) as SpawnModelConfig;

function makeDeps(overrides: Partial<SessionRecapServiceDeps> = {}) {
  const complete = vi.fn(async () => 'Finished patching the retry queue and tests are green.');
  const resolveCandidates = vi.fn(async () => [sampleCandidate()]);
  const deps: SessionRecapServiceDeps = {
    settingsState: () => ({
      titleSummaryModel: { providerId: 'title-p', modelId: 'fast-recap' },
    }),
    resolveCandidates,
    complete,
    now: () => BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS,
    ...overrides,
  };
  return { deps, complete, resolveCandidates };
}

describe('evaluateSessionRecapGate（5 分钟静默与近期活动门控）', () => {
  const activeHistory: SessionRecapActivityItem[] = [
    { role: 'user', text: 'Fix the failing cache eviction test' },
    { role: 'toolResult', toolName: 'bash', text: '3 tests passed', isError: false },
    { role: 'assistant', text: 'Updated LRU eviction and verified tests pass.' },
  ];

  it('静默不足 5 分钟时拒绝触发', () => {
    const gate = evaluateSessionRecapGate({
      lastActivityAt: BASE_TIME,
      nowMs: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS - 1,
      recentActivity: activeHistory,
    });
    expect(gate).toMatchObject({
      eligible: false,
      code: 'not-idle',
      idleMs: SESSION_RECAP_IDLE_THRESHOLD_MS - 1,
    });
  });

  it('静默正好 5 分钟且有近期助手回复或工具调用时放行', () => {
    expect(
      evaluateSessionRecapGate({
        lastActivityAt: BASE_TIME,
        nowMs: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS,
        recentActivity: activeHistory,
      })
    ).toEqual({ eligible: true, idleMs: SESSION_RECAP_IDLE_THRESHOLD_MS });

    // 只有工具结果也算有效近期活动
    expect(
      evaluateSessionRecapGate({
        lastActivityAt: new Date(BASE_TIME).toISOString(),
        nowMs: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 60_000,
        recentActivity: [{ role: 'toolResult', toolName: 'read_file', isError: false }],
      })
    ).toEqual({ eligible: true, idleMs: SESSION_RECAP_IDLE_THRESHOLD_MS + 60_000 });
  });

  it('仅有用户消息或空历史时跳过，不生成摘要', () => {
    expect(
      evaluateSessionRecapGate({
        lastActivityAt: BASE_TIME,
        nowMs: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 10_000,
        recentActivity: [{ role: 'user', text: 'Hello there' }],
      })
    ).toMatchObject({ eligible: false, code: 'no-recent-activity' });

    expect(
      evaluateSessionRecapGate({
        lastActivityAt: BASE_TIME,
        nowMs: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 10_000,
        recentActivity: [],
      })
    ).toMatchObject({ eligible: false, code: 'no-recent-activity' });
  });
});

describe('extractSessionRecap 与 buildSessionRecapContext', () => {
  it('剥离 think 块、前缀与引号，只保留第一句且不误切文件名/版本号，并脱敏密钥', () => {
    expect(
      extractSessionRecap(
        '<think>internal</think>\n"Recap: Updated sessionRecap.ts for v2.5 idle gating. Next we should check CSS."'
      )
    ).toBe('Updated sessionRecap.ts for v2.5 idle gating.');

    expect(extractSessionRecap('摘要：已完成支付重试逻辑修复。接下来可以补回归测试。')).toBe(
      '已完成支付重试逻辑修复。'
    );

    const redacted = extractSessionRecap('Configured token=sk-secretToken123456 for staging.');
    expect(redacted).not.toContain('sk-secretToken123456');
    expect(redacted).toContain('[REDACTED]');
  });

  it('上下文构建会对敏感凭据脱敏', () => {
    const ctx = buildSessionRecapContext({
      title: 'Auth debug',
      recentActivity: [
        { role: 'user', text: 'Use password=topsecret123 to test' },
        { role: 'assistant', text: 'Verified login with Bearer abcdefgh12345678' },
      ],
    });
    expect(ctx).not.toContain('topsecret123');
    expect(ctx).not.toContain('abcdefgh12345678');
    expect(ctx).toContain('[REDACTED]');
  });
});

describe('createSessionRecapService（纯内存缓存与零 transcript 落盘）', () => {
  it('未满 5 分钟或无近期助手/工具活动时不调用模型，且标记 displayOnly / persistedToTranscript=false', async () => {
    const { deps, complete } = makeDeps({ now: () => BASE_TIME + 4 * 60_000 });
    const service = createSessionRecapService(deps);

    const notIdle = await service.generate({
      sessionId: 's-1',
      lastActivityAt: BASE_TIME,
      recentActivity: [{ role: 'assistant', text: 'Built the widget.' }],
    });
    expect(notIdle).toMatchObject({
      ok: false,
      code: 'not-idle',
      displayOnly: true,
      persistedToTranscript: false,
    });
    expect(complete).not.toHaveBeenCalled();

    const noActivity = await service.generate({
      sessionId: 's-1',
      lastActivityAt: BASE_TIME,
      nowMs: BASE_TIME + 10 * 60_000,
      recentActivity: [{ role: 'user', text: 'Only user message' }],
    });
    expect(noActivity).toMatchObject({
      ok: false,
      code: 'no-recent-activity',
      displayOnly: true,
      persistedToTranscript: false,
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('达标时生成单句摘要并仅缓存在内存，绝不修改输入历史或写入 transcript', async () => {
    const { deps, complete } = makeDeps();
    const service = createSessionRecapService(deps);
    const activity: SessionRecapActivityItem[] = [
      { role: 'user', text: 'Add idle recap banner' },
      { role: 'toolResult', toolName: 'edit_file', text: 'Updated service', isError: false },
      { role: 'assistant', text: 'Implemented idle gating and unit tests.' },
    ];
    const snapshotBefore = JSON.stringify(activity);

    const first = await service.generate({
      sessionId: 's-1',
      lastActivityAt: BASE_TIME,
      recentActivity: activity,
      language: 'en',
    });
    expect(first).toEqual({
      ok: true,
      recap: 'Finished patching the retry queue and tests are green.',
      cached: false,
      displayOnly: true,
      persistedToTranscript: false,
      idleMs: SESSION_RECAP_IDLE_THRESHOLD_MS,
      generatedAt: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS,
    });
    expect(complete).toHaveBeenCalledTimes(1);
    // 输入消息数组原封不动，无任何注入或落盘副作用
    expect(JSON.stringify(activity)).toBe(snapshotBefore);

    // 同一上下文二次重开直接命中纯内存缓存
    const second = await service.generate({
      sessionId: 's-1',
      lastActivityAt: BASE_TIME,
      recentActivity: activity,
      language: 'en',
    });
    expect(second).toMatchObject({
      ok: true,
      recap: 'Finished patching the retry queue and tests are green.',
      cached: true,
      displayOnly: true,
      persistedToTranscript: false,
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(service.getCached('s-1')).toMatchObject({
      recap: 'Finished patching the retry queue and tests are green.',
      displayOnly: true,
      persistedToTranscript: false,
    });

    // invalidate 后清空内存缓存
    expect(service.invalidate('s-1')).toBe(true);
    expect(service.getCached('s-1')).toBeNull();
  });

  it('内存缓存遵守 LRU 上限，超出时淘汰最旧会话', async () => {
    const { deps, complete } = makeDeps();
    const service = createSessionRecapService(deps);

    for (let i = 0; i <= SESSION_RECAP_CACHE_LIMIT; i += 1) {
      await service.generate({
        sessionId: `s-${i}`,
        lastActivityAt: BASE_TIME,
        recentActivity: [{ role: 'assistant', text: `Completed step ${i}` }],
      });
    }
    expect(complete).toHaveBeenCalledTimes(SESSION_RECAP_CACHE_LIMIT + 1);
    expect(service.getCached('s-0')).toBeNull();
    expect(service.getCached(`s-${SESSION_RECAP_CACHE_LIMIT}`)).not.toBeNull();
  });
});
