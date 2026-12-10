import { describe, expect, it } from 'vitest';
import {
  computeSharedPrefixBytes,
  diffPromptRequests,
  formatPromptPrefixDiffSummary,
  PromptPrefixDiffTracker,
  snapshotPromptRequest,
} from './promptPrefixDiff';

function makeAnthropicPayload(overrides: Record<string, unknown> = {}) {
  return {
    model: 'claude-sonnet-4-20250514',
    system: [
      { type: 'text', text: 'You are a careful coding assistant.' },
      { type: 'text', text: 'Workspace rules: keep edits minimal.' },
    ],
    tools: [
      { name: 'read', input_schema: { type: 'object' } },
      { name: 'edit', input_schema: { type: 'object' } },
      { name: 'bash', input_schema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: 'Inspect src/app.ts' },
      { role: 'assistant', content: 'Reading src/app.ts now.' },
    ],
    ...overrides,
  };
}

function assertChangeInvariants(report: ReturnType<typeof diffPromptRequests>) {
  const { unchanged, added, removed, modified, reordered } = report.changes;
  expect(unchanged + reordered + modified + removed).toBe(report.prevSegmentCount);
  expect(unchanged + reordered + modified + added).toBe(report.nextSegmentCount);
}

describe('promptPrefixDiff', () => {
  it('完全相同请求判定为 identical 且共享前缀字节 100%', () => {
    const req = makeAnthropicPayload();
    const report = diffPromptRequests(req, makeAnthropicPayload());

    expect(report.status).toBe('identical');
    expect(report.prefixHit).toBe(true);
    expect(report.sharedPrefixBytes).toBe(report.prevBytes);
    expect(report.sharedPrefixRatio).toBe(1);
    expect(report.byteDelta).toBe(0);
    expect(report.firstDivergence).toBeNull();
    expect(report.changes).toEqual({
      unchanged: report.prevSegmentCount,
      added: 0,
      removed: 0,
      modified: 0,
      reordered: 0,
    });
    assertChangeInvariants(report);
  });

  it('尾部追加消息时判定为 prefix_hit，无分歧段且仅统计 added', () => {
    const prev = makeAnthropicPayload();
    const next = makeAnthropicPayload({
      messages: [
        ...prev.messages,
        { role: 'user', content: 'Now add unit tests.' },
        { role: 'assistant', content: 'Writing tests.' },
      ],
    });

    const report = diffPromptRequests(prev, next);

    expect(report.status).toBe('prefix_hit');
    expect(report.prefixHit).toBe(true);
    expect(report.firstDivergence).toBeNull();
    expect(report.sharedPrefixSegments).toBe(report.prevSegmentCount);
    expect(report.sharedPrefixRatio).toBeGreaterThan(0.95);
    expect(report.byteDelta).toBeGreaterThan(0);
    expect(report.changes).toEqual({
      unchanged: report.prevSegmentCount,
      added: 2,
      removed: 0,
      modified: 0,
      reordered: 0,
    });
    assertChangeInvariants(report);
  });

  it('system 段局部改动时精确定位首个分歧段为 system/modified', () => {
    const prev = makeAnthropicPayload();
    const next = makeAnthropicPayload({
      system: [
        prev.system[0],
        { type: 'text', text: 'Workspace rules: dynamic timestamp 2026-12-10T13:00:00Z' },
      ],
    });

    const report = diffPromptRequests(prev, next);

    expect(report.status).toBe('partial_miss');
    expect(report.prefixHit).toBe(false);
    expect(report.sharedPrefixSegments).toBe(2); // meta:model + system[0]
    expect(report.firstDivergence).toMatchObject({
      index: 2,
      section: 'system',
      reason: 'modified',
      prevLabel: 'system[1]',
      nextLabel: 'system[1]',
    });
    expect(report.changes.modified).toBe(1);
    expect(report.changes.added).toBe(0);
    expect(report.changes.removed).toBe(0);
    expect(report.changes.reordered).toBe(0);
    assertChangeInvariants(report);
  });

  it('tools 顺序重排时识别为 reordered 并准确计数', () => {
    const prev = makeAnthropicPayload();
    const next = makeAnthropicPayload({
      tools: [prev.tools[1], prev.tools[0], prev.tools[2]],
    });

    const report = diffPromptRequests(prev, next);

    expect(report.status).toBe('partial_miss');
    expect(report.prefixHit).toBe(false);
    expect(report.firstDivergence).toMatchObject({
      index: 3,
      section: 'tools',
      reason: 'reordered',
      prevLabel: 'tool:read',
      nextLabel: 'tool:edit',
    });
    expect(report.changes.reordered).toBe(1);
    expect(report.changes.added).toBe(0);
    expect(report.changes.removed).toBe(0);
    expect(report.changes.modified).toBe(0);
    assertChangeInvariants(report);
  });

  it('中间插入工具与删除工具分别识别为 inserted 与 removed', () => {
    const prev = makeAnthropicPayload();
    const inserted = makeAnthropicPayload({
      tools: [
        prev.tools[0],
        { name: 'grep', input_schema: { type: 'object' } },
        prev.tools[1],
        prev.tools[2],
      ],
    });

    const insertReport = diffPromptRequests(prev, inserted);
    expect(insertReport.status).toBe('partial_miss');
    expect(insertReport.firstDivergence).toMatchObject({
      index: 4,
      section: 'tools',
      reason: 'inserted',
      prevLabel: 'tool:edit',
      nextLabel: 'tool:grep',
    });
    expect(insertReport.changes.added).toBe(1);
    expect(insertReport.changes.removed).toBe(0);
    expect(insertReport.changes.reordered).toBe(0);
    assertChangeInvariants(insertReport);

    const removed = makeAnthropicPayload({
      tools: [prev.tools[0], prev.tools[2]],
    });
    const removeReport = diffPromptRequests(prev, removed);
    expect(removeReport.status).toBe('partial_miss');
    expect(removeReport.firstDivergence).toMatchObject({
      index: 4,
      section: 'tools',
      reason: 'removed',
      prevLabel: 'tool:edit',
      nextLabel: 'tool:bash',
    });
    expect(removeReport.changes.removed).toBe(1);
    expect(removeReport.changes.added).toBe(0);
    expect(removeReport.changes.reordered).toBe(0);
    assertChangeInvariants(removeReport);
  });

  it('首段（model）变化时判定为 full_miss', () => {
    const prev = makeAnthropicPayload({ model: 'claude-sonnet-4' });
    const next = makeAnthropicPayload({ model: 'claude-opus-4' });

    const report = diffPromptRequests(prev, next);

    expect(report.status).toBe('full_miss');
    expect(report.prefixHit).toBe(false);
    expect(report.sharedPrefixSegments).toBe(0);
    expect(report.firstDivergence).toMatchObject({
      index: 0,
      section: 'meta',
      reason: 'modified',
      prevLabel: 'meta:model',
      nextLabel: 'meta:model',
    });
    assertChangeInvariants(report);
  });

  it('支持 OpenAI Responses API 载荷结构（instructions + input + tools）', () => {
    const prev = {
      model: 'gpt-5',
      instructions: 'Be concise.',
      tools: [{ type: 'function', function: { name: 'search' } }],
      input: [{ role: 'user', content: 'hello' }],
    };
    const next = {
      ...prev,
      input: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
      ],
    };

    const report = diffPromptRequests(prev, next);
    expect(report.status).toBe('prefix_hit');
    expect(report.prefixHit).toBe(true);
    expect(report.changes.added).toBe(1);
    assertChangeInvariants(report);
  });

  it('诊断快照、报告与格式化摘要绝不包含任何请求明文', () => {
    const secretSystem = 'SECRET_SYSTEM_PROMPT_TOKEN_987654321';
    const secretUser = 'TOP_SECRET_USER_PASSWORD_XYZ';
    const prev = makeAnthropicPayload({
      system: secretSystem,
      messages: [{ role: 'user', content: secretUser }],
    });
    const next = makeAnthropicPayload({
      system: `${secretSystem}_CHANGED`,
      messages: [{ role: 'user', content: `${secretUser}_2` }],
    });

    const snap = snapshotPromptRequest(prev);
    const report = diffPromptRequests(prev, next);
    const summary = formatPromptPrefixDiffSummary(report);

    const serializedAll = JSON.stringify({ snap, report, summary });
    expect(serializedAll).not.toContain(secretSystem);
    expect(serializedAll).not.toContain(secretUser);
    expect(serializedAll).not.toContain('TOP_SECRET');
    expect(serializedAll).not.toContain('SECRET_SYSTEM');
    expect(summary).toContain('[prompt-prefix-diff]');
    expect(summary).toContain('status=partial_miss');
  });

  it('PromptPrefixDiffTracker 旁路跟踪相邻请求并支持无原始字节模式与 reset', () => {
    const tracker = new PromptPrefixDiffTracker({ retainRawBytesInMemory: false });
    const req1 = makeAnthropicPayload();
    const req2 = makeAnthropicPayload({
      messages: [...req1.messages, { role: 'user', content: 'follow-up' }],
    });

    expect(tracker.observe(req1)).toBeNull();
    expect(tracker.getLastSnapshot()?.totalBytes).toBeGreaterThan(0);

    const report = tracker.observe(req2);
    expect(report).not.toBeNull();
    expect(report!.status).toBe('prefix_hit');
    expect(report!.sharedPrefixBytes).toBeGreaterThan(0);
    expect(report!.changes.added).toBe(1);

    tracker.reset();
    expect(tracker.getLastSnapshot()).toBeNull();
    expect(tracker.observe(req2)).toBeNull();
  });

  it('按 UTF-8 字节精确计算多字节字符共享前缀并容忍不可序列化对象', () => {
    const a = Buffer.from('你好世界A', 'utf8');
    const b = Buffer.from('你好世界B', 'utf8');
    expect(computeSharedPrefixBytes(a, b)).toBe(Buffer.from('你好世界', 'utf8').length);

    const cyclic: Record<string, unknown> = { model: 'm' };
    cyclic.self = cyclic;
    const report = diffPromptRequests(cyclic, cyclic);
    expect(report.status).toBe('identical');
  });
});
