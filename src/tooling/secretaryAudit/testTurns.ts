/** 测试用的合成回合构造器：内容全部虚构，不含任何真实对话。 */
import type { InboundEvent, InboundTurn, Step, ToolCall } from './types';

let counter = 0;

export function ev(kind: string, overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    tag: 'session-updates',
    kind,
    session: 'sess-a',
    head: `示例会话 · ${kind}`,
    body: '',
    pluginId: null,
    hostVerified: false,
    ...overrides,
  };
}

export function tool(name: string, overrides: Partial<ToolCall> = {}): Step {
  counter += 1;
  return {
    type: 'tool',
    call: {
      id: `call-${counter}`,
      name,
      args: {},
      resultText: 'ok',
      isError: false,
      atMs: 0,
      requestKey: null,
      ...overrides,
    },
  };
}

export function text(value: string): Step {
  return { type: 'text', text: value, atMs: 0 };
}

export interface TurnSpec extends Partial<InboundTurn> {
  /** 分钟，换算成 tsMs */
  at?: number;
}

export function turn(spec: TurnSpec = {}): InboundTurn {
  counter += 1;
  const { at, ...rest } = spec;
  const tsMs = at !== undefined ? at * 60_000 : (rest.tsMs ?? counter * 1000);
  const steps = rest.steps ?? [];
  const lastText = [...steps].reverse().find((step) => step.type === 'text');
  const silence =
    rest.silence ?? steps.some((step) => step.type === 'tool' && step.call.name === 'silence_turn');
  const finalText = rest.finalText ?? (lastText?.type === 'text' ? lastText.text : '');
  const reaction =
    rest.reaction ??
    (silence ? 'silence' : finalText ? 'speak' : steps.length > 0 ? 'tools-only' : 'none');
  const entryId = rest.entryId ?? `e${counter}`;
  const member = rest.member ?? 'default';
  return {
    key: `${member}:conv-1:${entryId}`,
    member,
    conversationId: 'conv-1',
    generation: 0,
    sessionFile: '/tmp/synthetic.jsonl',
    entryId,
    tsMs,
    endMs: tsMs + (rest.durationMs ?? 1000),
    durationMs: 1000,
    origin: 'system',
    role: null,
    pluginId: null,
    rawText: '<session-updates>合成</session-updates>',
    events: [],
    model: 'synthetic-model',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, calls: 1 },
    forkDuplicate: false,
    ...rest,
    steps,
    finalText,
    reaction,
    silence,
  };
}
