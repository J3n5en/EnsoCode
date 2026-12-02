/** 测试用合成回合：内容全部虚构，不含任何真实对话 */
import type { InboundEvent, InboundTurn, Step, ToolCall } from '../secretaryAudit/types';

let seq = 0;

export function fakeEvent(kind: string, overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    tag: 'session-updates',
    kind,
    session: 'sess-a',
    head: `${kind} head`,
    body: `${kind} body`,
    pluginId: null,
    hostVerified: false,
    ...overrides,
  };
}

export function fakeCall(name: string, args: unknown, resultText: string, atMs = 0): ToolCall {
  seq += 1;
  return { id: `call${seq}`, name, args, resultText, isError: false, atMs, requestKey: null };
}

export function toolStep(call: ToolCall): Step {
  return { type: 'tool', call };
}

export function fakeTurn(overrides: Partial<InboundTurn> = {}): InboundTurn {
  seq += 1;
  const entryId = overrides.entryId ?? `e${seq}`;
  const member = overrides.member ?? 'default';
  const conversationId = overrides.conversationId ?? 'conv-1';
  const tsMs = overrides.tsMs ?? 1_000_000 + seq * 60_000;
  return {
    key: `${member}:${conversationId}:${entryId}`,
    member,
    conversationId,
    generation: 0,
    sessionFile: 'gen0.jsonl',
    entryId,
    tsMs,
    endMs: tsMs + 1000,
    durationMs: 1000,
    origin: 'system',
    role: null,
    pluginId: null,
    rawText: '<session-updates>\n- 会话 A：goal-complete\n</session-updates>',
    events: [fakeEvent('goal-complete')],
    steps: [],
    finalText: '',
    reaction: 'silence',
    silence: true,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 1 },
    model: null,
    forkDuplicate: false,
    ...overrides,
  };
}
