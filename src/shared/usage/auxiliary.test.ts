import { describe, expect, it } from 'vitest';
import { aggregateUsage } from './aggregate';
import {
  extractAuxiliaryUsageRecord,
  formatAuxiliaryUsageLine,
  inferAuxiliaryPurpose,
  parseAuxiliaryUsageLine,
} from './auxiliary';
import type { PricingTable } from './pricing';

describe('auxiliary usage helpers', () => {
  it('按 requestId / systemPrompt / probe 准确推断用途标签', () => {
    expect(inferAuxiliaryPurpose({ purpose: 'btw', requestId: 'other' })).toBe('btw');
    expect(inferAuxiliaryPurpose({ probe: true })).toBe('probe');
    expect(inferAuxiliaryPurpose({ requestId: 'title-1' })).toBe('title-summary');
    expect(inferAuxiliaryPurpose({ systemPrompt: 'Generate a concise session title' })).toBe(
      'title-summary'
    );
    expect(inferAuxiliaryPurpose({ requestId: 'dream-1' })).toBe('memory-distill');
    expect(inferAuxiliaryPurpose({ systemPrompt: '提取长期记忆要点' })).toBe('memory-distill');
    expect(inferAuxiliaryPurpose({ requestId: 'btw-1' })).toBe('btw');
    expect(inferAuxiliaryPurpose({ requestId: 'commit-1' })).toBe('commit-message');
    expect(inferAuxiliaryPurpose({ requestId: 'intent-1' })).toBe('intent-prediction');
    expect(inferAuxiliaryPurpose({ requestId: 'year-1' })).toBe('year-in-review');
    expect(inferAuxiliaryPurpose({ requestId: 'misc-1' })).toBe('text-completion');
  });

  it('规范化非零辅助用量并过滤全零消耗', () => {
    const rec = extractAuxiliaryUsageRecord({
      id: 'aux:req-1',
      ts: 1_700_000_000_000,
      model: 'gpt-4o-mini',
      provider: 'openai',
      purpose: 'memory-distill',
      usage: { input: 500, output: 120, cacheRead: 100, cacheWrite: 0, reasoning: 20 },
    });
    expect(rec).toEqual({
      id: 'aux:req-1',
      ts: 1_700_000_000_000,
      model: 'gpt-4o-mini',
      provider: 'openai',
      project: '',
      sessionId: '',
      input: 500,
      output: 120,
      cacheRead: 100,
      cacheWrite: 0,
      reasoning: 20,
      purpose: 'memory-distill',
    });

    expect(
      extractAuxiliaryUsageRecord({
        id: 'aux:zero',
        model: 'gpt-4o-mini',
        purpose: 'probe',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    ).toBeNull();
  });

  it('jsonl 序列化与反序列化往返一致并容错坏行', () => {
    const rec = extractAuxiliaryUsageRecord({
      id: 'title:c1:1',
      ts: 1_700_000_001_000,
      model: 'claude-haiku-4',
      provider: 'anthropic',
      purpose: 'title-summary',
      sessionId: 'c1',
      usage: { input: 300, output: 20 },
    })!;
    const line = formatAuxiliaryUsageLine(rec);
    expect(parseAuxiliaryUsageLine(line)).toEqual(rec);
    expect(parseAuxiliaryUsageLine('not-json')).toBeNull();
    expect(parseAuxiliaryUsageLine('{}')).toBeNull();
  });

  it('aggregateUsage 将辅助用量计入总 token 与费用并输出 byPurpose，同时不虚增 session 数', () => {
    const now = new Date(2026, 8, 3, 15, 0, 0, 0).getTime();
    const pricing: PricingTable = {
      'gpt-4o-mini': { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
    };
    const sessionRecord = {
      id: 'msg-1',
      ts: now - 1_000,
      model: 'gpt-4o-mini',
      provider: 'openai',
      project: 'demo',
      sessionId: 's1',
      input: 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    };
    const auxTitle = extractAuxiliaryUsageRecord({
      id: 'title:s1:1',
      ts: now - 500,
      model: 'gpt-4o-mini',
      provider: 'openai',
      purpose: 'title-summary',
      sessionId: 's1',
      usage: { input: 500_000, output: 0 },
    })!;
    const auxMemory = extractAuxiliaryUsageRecord({
      id: 'aux:dream-1',
      ts: now - 200,
      model: 'gpt-4o-mini',
      provider: 'openai',
      purpose: 'memory-distill',
      usage: { input: 0, output: 500_000 },
    })!;

    const summary = aggregateUsage([sessionRecord, auxTitle, auxMemory], [], pricing, {
      days: 1,
      now,
    });
    expect(summary.totals.tokens).toBe(2_000_000);
    expect(summary.totals.cost).toBeCloseTo(2.5);
    expect(summary.totals.sessions).toBe(1);
    expect(summary.byPurpose).toEqual([
      expect.objectContaining({ purpose: 'session', tokens: 1_000_000, messages: 1 }),
      expect.objectContaining({ purpose: 'title-summary', tokens: 500_000, messages: 1 }),
      expect.objectContaining({ purpose: 'memory-distill', tokens: 500_000, messages: 1 }),
    ]);
  });
  it('标题、意图预测等后台调用只计 token 与费用，不算会话数与消息数', () => {
    const now = new Date(2026, 8, 3, 15, 0, 0, 0).getTime();
    const aux = (id: string, sessionId: string) =>
      extractAuxiliaryUsageRecord({
        id,
        ts: now - 500,
        model: 'gpt-4o-mini',
        purpose: 'title-summary',
        sessionId,
        usage: { input: 100, output: 10 },
      })!;
    const { totals, byProject } = aggregateUsage(
      [aux('a', 'old-session'), aux('b', '')],
      [],
      {},
      {
        days: 1,
        now,
      }
    );
    expect(totals).toMatchObject({ tokens: 220, sessions: 0, messages: 0 });
    expect(byProject[0].sessions).toBe(0);
  });
});
