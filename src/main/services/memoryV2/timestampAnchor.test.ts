import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Complete, TranscriptMessage } from '../memory/distill';
import { buildAgenticSystemPrompt } from './agenticDream';
import {
  buildStage1CompactTranscript,
  DREAM_STAGE1_SYSTEM_PROMPT,
  DREAM_STAGE2_SYSTEM_PROMPT,
  markSessionPendingDream,
  runDreamCycle,
  runDreamStage1,
} from './dream';
import { MemoryV2Store } from './store';

const tmpDirs: string[] = [];

function createTempStore(): MemoryV2Store {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-mem-ts-'));
  tmpDirs.push(dir);
  return new MemoryV2Store(dir);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Memory v2 源消息时间戳锚定', () => {
  it('Stage 1 / Stage 2 / Agentic Dream 系统提示词均要求将相对时间锚定为绝对日期', () => {
    for (const prompt of [
      DREAM_STAGE1_SYSTEM_PROMPT,
      DREAM_STAGE2_SYSTEM_PROMPT,
      buildAgenticSystemPrompt(false),
    ]) {
      expect(prompt).toContain('tomorrow');
      expect(prompt).toContain('next week');
      expect(prompt).toContain('yesterday');
      expect(prompt).toContain('YYYY-MM-DD');
    }
  });

  it('buildStage1CompactTranscript 保留每条消息的 ISO 时间戳并经剥离注入块后不丢失', () => {
    const messages: TranscriptMessage[] = [
      {
        role: 'user',
        entryId: 'e1',
        timestamp: '2026-05-10T14:30:00.000Z',
        text: '<long_term_memory>old</long_term_memory>\nRemember: release freeze starts tomorrow and beta cuts next week.',
      },
      {
        role: 'assistant',
        entryId: 'e2',
        timestamp: '2026-05-10T14:31:00+08:00',
        text: 'Confirmed, noting the freeze after yesterday’s hotfix.',
      },
    ];

    const compact = buildStage1CompactTranscript(messages);
    expect(compact).toContain(
      '[2026-05-10T14:30:00.000Z] User: Remember: release freeze starts tomorrow and beta cuts next week.'
    );
    expect(compact).toContain(
      '[2026-05-10T14:31:00+08:00] Assistant: Confirmed, noting the freeze after yesterday’s hotfix.'
    );
  });

  it('runDreamStage1 与 runDreamCycle 将源消息 ISO 时间戳完整传入 distiller prompt', async () => {
    const store = createTempStore();
    try {
      const messages: TranscriptMessage[] = [
        {
          role: 'user',
          entryId: 'm1',
          timestamp: '2026-05-10T09:00:00.000Z',
          text: 'Remember our database migration happens tomorrow and postmortem is next week.',
        },
        {
          role: 'assistant',
          entryId: 'm2',
          timestamp: '2026-05-10T09:01:00.000Z',
          text: 'Recorded the schedule.',
        },
      ];

      markSessionPendingDream(store, {
        sessionId: 'sess-ts-1',
        spaceId: 'global',
        sessionFile: '/virtual/sess-ts-1.jsonl',
        lastEntryId: 'm2',
      });

      const stage1Calls: { systemPrompt: string; userText: string }[] = [];
      const complete: Complete = vi.fn(async (systemPrompt, userText) => {
        if (systemPrompt === DREAM_STAGE1_SYSTEM_PROMPT) {
          stage1Calls.push({ systemPrompt, userText });
          return JSON.stringify({
            noop: false,
            rollout_summary: 'Database migration scheduled for 2026-05-11.',
            raw_memory:
              '- Database migration is scheduled for 2026-05-11; postmortem in week of 2026-05-18.',
          });
        }
        return JSON.stringify({ summary: 'No changes needed', operations: [] });
      });

      await runDreamStage1(
        store,
        {
          sessionId: 'sess-ts-1',
          spaceId: 'global',
          messages,
          lastEntryId: 'm2',
        },
        complete
      );

      expect(stage1Calls).toHaveLength(1);
      expect(stage1Calls[0].systemPrompt).toContain('YYYY-MM-DD');
      expect(stage1Calls[0].userText).toContain('[2026-05-10T09:00:00.000Z] User:');
      expect(stage1Calls[0].userText).toContain('[2026-05-10T09:01:00.000Z] Assistant:');

      // 端到端 runDreamCycle 路径同样透传时间戳
      markSessionPendingDream(store, {
        sessionId: 'sess-ts-2',
        spaceId: 'global',
        sessionFile: '/virtual/sess-ts-2.jsonl',
        lastEntryId: 'm2',
      });
      await runDreamCycle(store, async () => messages, complete);
      expect(stage1Calls).toHaveLength(2);
      expect(stage1Calls[1].userText).toContain('[2026-05-10T09:00:00.000Z] User:');
    } finally {
      store.close();
    }
  });
});
