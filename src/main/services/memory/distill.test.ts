import { describe, expect, it } from 'vitest';
import {
  buildTranscript,
  MEMORY_TEMPORAL_ANCHORING_GUIDANCE,
  normalizeMessageTimestamp,
} from './distill';

describe('normalizeMessageTimestamp', () => {
  it('保留带时区偏移的合法 ISO 时间戳，归一化日期串与正毫秒 epoch', () => {
    expect(normalizeMessageTimestamp('2026-05-10T09:30:00+08:00')).toBe(
      '2026-05-10T09:30:00+08:00'
    );
    expect(normalizeMessageTimestamp('2026-05-10T01:30:00.000Z')).toBe('2026-05-10T01:30:00.000Z');
    expect(normalizeMessageTimestamp(Date.parse('2026-05-10T01:30:00.000Z'))).toBe(
      '2026-05-10T01:30:00.000Z'
    );
  });

  it('非法或空时间戳返回 undefined', () => {
    expect(normalizeMessageTimestamp('')).toBeUndefined();
    expect(normalizeMessageTimestamp('not-a-date')).toBeUndefined();
    expect(normalizeMessageTimestamp(0)).toBeUndefined();
    expect(normalizeMessageTimestamp(-100)).toBeUndefined();
    expect(normalizeMessageTimestamp(Number.NaN)).toBeUndefined();
    expect(normalizeMessageTimestamp(null)).toBeUndefined();
  });
});

describe('buildTranscript 时间戳透传', () => {
  it('携带 timestamp 时给每条源消息加上 ISO 时间戳前缀，缺失时保持原格式', () => {
    const out = buildTranscript([
      {
        role: 'user',
        text: 'We ship tomorrow and review next week.',
        timestamp: '2026-05-10T14:30:00.000Z',
      },
      {
        role: 'assistant',
        text: 'Noted.',
      },
    ]);
    expect(out).toBe(
      '[2026-05-10T14:30:00.000Z] User: We ship tomorrow and review next week.\n\nAssistant: Noted.'
    );
  });

  it('提供面向 distiller prompt 的相对时间锚定指导语', () => {
    expect(MEMORY_TEMPORAL_ANCHORING_GUIDANCE).toContain('tomorrow');
    expect(MEMORY_TEMPORAL_ANCHORING_GUIDANCE).toContain('next week');
    expect(MEMORY_TEMPORAL_ANCHORING_GUIDANCE).toContain('yesterday');
    expect(MEMORY_TEMPORAL_ANCHORING_GUIDANCE).toContain('YYYY-MM-DD');
  });
});
