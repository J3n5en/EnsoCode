import { describe, expect, it } from 'vitest';
import { validTurnOverrideIds } from './turnOverrideCleanup';

describe('validTurnOverrideIds', () => {
  it('收集 user entryId、无 entryId 的下标 key 与 plugin 轮次 key', () => {
    const ids = validTurnOverrideIds({
      historyBaseIndex: 10,
      messages: [
        { role: 'user', entryId: 'entry-a' },
        { role: 'assistant' },
        { role: 'user' },
        { role: 'custom', pluginSource: { pluginId: 'p', pluginName: 'P' } },
        { role: 'toolResult' },
        { role: 'user', entryId: 'entry-b', optimistic: true },
      ],
    });
    expect([...ids].sort()).toEqual(['12', '13', 'entry-a'].sort());
  });

  it('忽略乐观回显，避免未送达气泡占住有效轮次身份', () => {
    const ids = validTurnOverrideIds({
      messages: [
        { role: 'user', entryId: 'entry-a' },
        { role: 'user', entryId: 'entry-optimistic', optimistic: true },
      ],
    });
    expect([...ids]).toEqual(['entry-a']);
  });
});
