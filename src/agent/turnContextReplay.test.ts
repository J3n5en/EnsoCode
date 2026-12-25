import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import {
  createTurnContextReplayExtension,
  formatCurrentTimeBlock,
  formatLocalIsoTimestamp,
  TURN_CONTEXT_REPLAY_ENTRY,
  TURN_CONTEXT_SNAPSHOT_DELTA_KEY,
  TurnContextReplayChannel,
  type TurnContextReplayRecord,
} from './turnContextReplay';

function harness(extension: InlineExtension) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const factory = typeof extension === 'function' ? extension : extension.factory;
  factory({
    on: (name: string, fn: (...args: unknown[]) => unknown) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
  } as unknown as Parameters<typeof factory>[0]);

  return {
    emitInput(source: string) {
      for (const fn of handlers.get('input') ?? []) fn({ type: 'input', source });
    },
    emitBeforeAgentStart(event: Record<string, unknown>) {
      for (const fn of handlers.get('before_agent_start') ?? []) fn(event, {});
    },
    emitContext(messages: unknown[]) {
      let current = messages;
      for (const fn of handlers.get('context') ?? []) {
        const res = fn({ type: 'context', messages: current }, {}) as
          | { messages?: unknown[] }
          | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
  };
}

function userText(msg: unknown): string {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: 'text'; text: string } => p?.type === 'text')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

describe('formatLocalIsoTimestamp & formatCurrentTimeBlock (Memory A1)', () => {
  it('formats deterministic local ISO timestamp with offset and IANA timezone', () => {
    const fixed = new Date('2026-12-25T09:36:14.000Z');
    expect(formatLocalIsoTimestamp(fixed, 'Asia/Shanghai')).toBe(
      '2026-12-25T17:36:14+08:00 (Asia/Shanghai)'
    );
    expect(formatLocalIsoTimestamp(fixed, 'UTC')).toBe('2026-12-25T09:36:14+00:00 (UTC)');

    const block = formatCurrentTimeBlock(fixed, 'Asia/Shanghai');
    expect(block).toBe(
      '<turn_context>\nCurrent local time: 2026-12-25T17:36:14+08:00 (Asia/Shanghai)\n</turn_context>'
    );
  });
});

describe('TurnContextReplayChannel: KV-cache stability, deduplication & compaction', () => {
  it('replays historical user turns byte-for-byte across tool loops and subsequent turns without mutating originals or system prompt', () => {
    let clock = new Date('2026-12-25T09:00:00.000Z');
    const persisted: TurnContextReplayRecord[] = [];
    const { extension } = createTurnContextReplayExtension({
      now: () => clock,
      timeZone: 'Asia/Shanghai',
      onPersist: (rec) => persisted.push(rec),
    });
    const h = harness(extension);

    // Turn 1: real human message
    const sysOpts = {
      appendSystemPrompt: 'FROZEN_SYSTEM',
      sections: { preset_tail: 'FROZEN_TAIL' },
    };
    h.emitInput('interactive');
    h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'First question',
      systemPrompt: 'FROZEN_SYSTEM',
      systemPromptOptions: sysOpts,
    });
    // System prompt options must remain completely untouched
    expect(sysOpts).toEqual({
      appendSystemPrompt: 'FROZEN_SYSTEM',
      sections: { preset_tail: 'FROZEN_TAIL' },
    });

    const u1 = {
      role: 'user',
      content: [{ type: 'text', text: 'First question' }],
      timestamp: 1000,
    };
    const turn1Call1 = h.emitContext([u1]);
    const u1RenderedCall1 = userText(turn1Call1[0]);
    expect(u1RenderedCall1).toContain('First question');
    expect(u1RenderedCall1).toContain('2026-12-25T17:00:00+08:00 (Asia/Shanghai)');
    // Original message object is never mutated in place
    expect(userText(u1)).toBe('First question');

    // Tool loop inside Turn 1, 45 seconds later: U1 MUST stay byte-for-byte identical
    clock = new Date('2026-12-25T09:00:45.000Z');
    const a1Tool = { role: 'assistant', content: [{ type: 'text', text: 'calling tool' }] };
    const tr1 = { role: 'toolResult', content: [{ type: 'text', text: 'tool out' }] };
    const turn1Call2 = h.emitContext([u1, a1Tool, tr1]);
    expect(userText(turn1Call2[0])).toBe(u1RenderedCall1);

    // Turn 2, 10 minutes later: U1 replays Turn 1's exact bytes; U2 gets Turn 2's timestamp
    clock = new Date('2026-12-25T09:10:00.000Z');
    h.emitInput('interactive');
    h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Second question',
      systemPrompt: 'FROZEN_SYSTEM',
      systemPromptOptions: sysOpts,
    });
    const a1Final = { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] };
    const u2 = {
      role: 'user',
      content: [{ type: 'text', text: 'Second question' }],
      timestamp: 2000,
    };
    const turn2 = h.emitContext([u1, a1Final, u2]);
    expect(userText(turn2[0])).toBe(u1RenderedCall1);
    expect(userText(turn2[2])).toContain('Second question');
    expect(userText(turn2[2])).toContain('2026-12-25T17:10:00+08:00 (Asia/Shanghai)');
    expect(persisted).toHaveLength(2);

    // Session resume: a brand-new channel hydrated from persisted custom entries replays Turn 1 & Turn 2 byte-for-byte
    const resumed = new TurnContextReplayChannel({
      now: () => new Date('2026-12-26T00:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
    });
    resumed.hydrate(
      persisted.map((data) => ({ type: 'custom', customType: TURN_CONTEXT_REPLAY_ENTRY, data }))
    );
    const replayed = resumed.applyContextMessages([
      { role: 'user', content: [{ type: 'text', text: 'First question' }], timestamp: 1000 },
      a1Final,
      { role: 'user', content: [{ type: 'text', text: 'Second question' }], timestamp: 2000 },
    ]);
    expect(userText(replayed[0])).toBe(u1RenderedCall1);
    expect(userText(replayed[2])).toBe(userText(turn2[2]));
  });

  it('deduplicates once blocks across surviving turns and automatically re-injects after compaction drops the earlier turn', () => {
    let tick = 0;
    const channel = new TurnContextReplayChannel({
      now: () => new Date(Date.UTC(2026, 11, 25, 9, tick++, 0)),
      timeZone: 'UTC',
    });
    const delta =
      '<memory_snapshot_delta>\nAdded:\n- `decisions/new.md` (proj:p1): New\n</memory_snapshot_delta>';
    channel.setOnceBlock(TURN_CONTEXT_SNAPSHOT_DELTA_KEY, delta);

    // Turn 1: delta is injected
    channel.stageHumanTurn();
    const u1 = { role: 'user', content: 'Turn 1', timestamp: 100 };
    const ctx1 = channel.applyContextMessages([u1]);
    expect(userText(ctx1[0])).toContain(delta);

    // Turn 2 (U1 still surviving): delta is deduplicated and NOT injected again on U2
    channel.stageHumanTurn();
    const a1 = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] };
    const u2 = { role: 'user', content: 'Turn 2', timestamp: 200 };
    const ctx2 = channel.applyContextMessages([u1, a1, u2]);
    expect(userText(ctx2[0])).toContain(delta);
    expect(userText(ctx2[2])).not.toContain(delta);

    // Compaction drops U1 & A1; only compactionSummary + U2 remain before Turn 3
    channel.stageHumanTurn();
    const summary = { role: 'compactionSummary', summary: 'Earlier turns compacted' };
    const a2 = { role: 'assistant', content: [{ type: 'text', text: 'ok 2' }] };
    const u3 = { role: 'user', content: 'Turn 3', timestamp: 300 };
    const ctx3 = channel.applyContextMessages([summary, u2, a2, u3]);
    expect(userText(ctx3[1])).not.toContain(delta); // U2 stays byte-stable without delta
    expect(userText(ctx3[3])).toContain(delta); // U3 automatically re-injects delta!
  });

  it('ignores non-human extension and custom turns while preserving replay for prior human turns', () => {
    const onPersist = vi.fn();
    const { extension } = createTurnContextReplayExtension({
      now: () => new Date('2026-12-25T10:00:00.000Z'),
      timeZone: 'UTC',
      onPersist,
    });
    const h = harness(extension);

    // Extension-sourced user input should NOT stage current time
    h.emitInput('extension');
    h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Auto nudge',
      systemPrompt: 'SYS',
      systemPromptOptions: {},
    });
    const extMsg = { role: 'user', content: 'Auto nudge', timestamp: 1 };
    const outExt = h.emitContext([extMsg]);
    expect(userText(outExt[0])).toBe('Auto nudge');
    expect(onPersist).not.toHaveBeenCalled();

    // Custom message trigger should NOT stage current time
    h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'custom',
      message: { role: 'custom', customType: 'reminder', content: 'ping' },
      systemPrompt: 'SYS',
      systemPromptOptions: {},
    });
    expect(onPersist).not.toHaveBeenCalled();
  });

  it('上一轮在发请求前中断时，暂存的时间不会带进之后的轮次', () => {
    let now = new Date('2026-12-25T10:00:00.000Z');
    const { extension } = createTurnContextReplayExtension({ now: () => now, timeZone: 'UTC' });
    const h = harness(extension);
    const start = (source: string) => {
      h.emitInput(source);
      h.emitBeforeAgentStart({
        type: 'before_agent_start',
        messageType: 'user',
        prompt: 'x',
        systemPromptOptions: {},
      });
    };

    start('interactive'); // 用户立刻按了停止，没有 context 事件
    now = new Date('2026-12-26T18:30:00.000Z');
    start('interactive');
    const text = userText(h.emitContext([{ role: 'user', content: 'later', timestamp: 2 }])[0]);
    expect(text).toContain('2026-12-26T18:30:00');
    expect(text).not.toContain('2026-12-25');

    start('interactive'); // 又一次中断，随后是插件触发的轮次
    start('extension');
    expect(
      userText(h.emitContext([{ role: 'user', content: 'auto nudge', timestamp: 3 }])[0])
    ).toBe('auto nudge');
  });
});
