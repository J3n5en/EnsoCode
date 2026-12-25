import { describe, expect, it } from 'vitest';
import {
  applyMicrocompact,
  formatMicrocompactPlaceholder,
  isCleared,
  MICROCOMPACT_IDLE_MS,
  MICROCOMPACT_KEEP_RECENT,
  MICROCOMPACT_LOW_WATERMARK,
  MICROCOMPACT_PLACEHOLDER,
  MICROCOMPACT_TOTAL_CHARS,
  MICROCOMPACT_WRITE_PLACEHOLDER,
  microcompactContextEdits,
  microcompactExtension,
  selectMicrocompactTargets,
} from './microcompact';

const NOW = 10 * MICROCOMPACT_IDLE_MS;

function result(id: string, chars: number, toolName = 'read', extra: object = {}) {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName,
    content: [{ type: 'text', text: 'x'.repeat(chars) }],
    isError: false,
    ...extra,
  };
}
const assistant = (timestamp: number) => ({
  role: 'assistant',
  content: [],
  timestamp,
});
const user = { role: 'user', content: 'go' };
const none = new Map<string, 'read' | 'write'>();
const ids = (targets: Array<{ id: string }>) => targets.map((t) => t.id);

describe('selectMicrocompactTargets', () => {
  it('工具结果总量未超阈值且缓存未冷时不清', () => {
    const messages = [
      user,
      assistant(NOW - 1000),
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => result(`c${i}`, 1000)),
    ];
    expect(selectMicrocompactTargets(messages, NOW, none)).toEqual([]);
  });

  it('总量超阈值：从最旧开始清到低水位，最近几条始终保留', () => {
    const messages = [
      user,
      assistant(NOW - 1000),
      ...Array.from({ length: 10 }, (_, i) => result(`c${i}`, 100_000)),
    ];
    const targets = ids(selectMicrocompactTargets(messages, NOW, none));
    // 1,000,000 → 清到 ≤250k：清掉 8 条会碰到保留区，最多只能清前 5 条
    expect(targets).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
    const kept = Array.from({ length: MICROCOMPACT_KEEP_RECENT }, (_, i) => `c${9 - i}`);
    for (const id of kept) expect(targets).not.toContain(id);
  });

  it('上一次回复距今超过空闲阈值（缓存已冷）：清掉除最近几条外的全部可清结果', () => {
    const messages = [
      assistant(NOW - MICROCOMPACT_IDLE_MS - 1),
      ...Array.from({ length: 8 }, (_, i) => result(`c${i}`, 10)),
      user,
    ];
    expect(ids(selectMicrocompactTargets(messages, NOW, none))).toEqual(['c0', 'c1', 'c2']);
  });

  it('错误结果、不可清的工具、空结果、已清除与已选中的不参与', () => {
    const messages = [
      assistant(NOW - MICROCOMPACT_IDLE_MS - 1),
      result('err', 10, 'read', { isError: true }),
      result('sub', 10, 'subagent'),
      result('empty', 0),
      {
        ...result('done', 0),
        content: [{ type: 'text', text: MICROCOMPACT_PLACEHOLDER }],
      },
      result('picked', 10),
      result('old', 10),
      ...Array.from({ length: MICROCOMPACT_KEEP_RECENT }, (_, i) => result(`k${i}`, 10, 'bash')),
    ];
    expect(
      ids(selectMicrocompactTargets(messages, NOW, new Map([['picked', 'read' as const]])))
    ).toEqual(['old']);
  });

  it('已知窗口：可清结果超过窗口 35% 才触发，清到 17.5%', () => {
    // 100k token 窗口 → 触发 140k 字符，低水位 70k 字符
    const at = (n: number) => [
      user,
      assistant(NOW - 1000),
      ...Array.from({ length: n }, (_, i) => result(`c${i}`, 10_000)),
    ];
    expect(selectMicrocompactTargets(at(14), NOW, none, { contextWindow: 100_000 })).toEqual([]);
    expect(
      ids(
        selectMicrocompactTargets(at(15), NOW, none, {
          contextWindow: 100_000,
        })
      )
    ).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    // 大窗口下同样体量不触发
    expect(
      selectMicrocompactTargets(at(15), NOW, none, {
        contextWindow: 1_000_000,
      })
    ).toEqual([]);
  });

  it('窗口未知或非正时回退固定字符阈值', () => {
    // 20 条，每条 total/20 (+1)：恰好 500k 不触发；超出后清到 ≤250k 需 11 条
    const at = (extra: number) => [
      user,
      assistant(NOW - 1000),
      ...Array.from({ length: 20 }, (_, i) =>
        result(`c${i}`, MICROCOMPACT_TOTAL_CHARS / 20 + extra)
      ),
    ];
    for (const contextWindow of [undefined, 0, -1, Number.NaN]) {
      expect(selectMicrocompactTargets(at(0), NOW, none, { contextWindow })).toEqual([]);
      const targets = ids(selectMicrocompactTargets(at(1), NOW, none, { contextWindow }));
      expect(targets).toEqual(Array.from({ length: 11 }, (_, i) => `c${i}`));
      expect(MICROCOMPACT_LOW_WATERMARK).toBe(MICROCOMPACT_TOTAL_CHARS / 2);
    }
  });

  it('codemode 与 MCP 结果可清：只读 MCP 归只读，其余归可能写入', () => {
    const messages = [
      assistant(NOW - MICROCOMPACT_IDLE_MS - 1),
      result('cm', 10, 'codemode'),
      result('ro', 10, 'mcp__github__search_issues'),
      result('rw', 10, 'mcp__github__create_issue'),
      result('mem', 10, 'memory_search'),
      result('ses', 10, 'session_search'),
      result('ed', 10, 'edit'),
      ...Array.from({ length: MICROCOMPACT_KEEP_RECENT }, (_, i) => result(`k${i}`, 10)),
    ];
    expect(
      selectMicrocompactTargets(messages, NOW, none, {
        readOnlyMcp: new Set(['mcp__github__search_issues']),
      })
    ).toEqual([
      { id: 'cm', kind: 'write' },
      { id: 'ro', kind: 'read' },
      { id: 'rw', kind: 'write' },
      { id: 'mem', kind: 'read' },
      { id: 'ses', kind: 'read' },
      { id: 'ed', kind: 'write' },
    ]);
  });
});

describe('applyMicrocompact', () => {
  it('只替换选中结果的正文，元数据不变；没有命中时返回同一引用', () => {
    const messages = [user, result('a', 10), result('b', 10)];
    expect(applyMicrocompact(messages, none)).toBe(messages);
    expect(applyMicrocompact(messages, new Map([['zz', 'read' as const]]))).toBe(messages);
    const out = applyMicrocompact(messages, new Map([['a', 'read' as const]]));
    const expectedRead = formatMicrocompactPlaceholder('read', 'a');
    expect(out[1]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'a',
      content: [{ type: 'text', text: expectedRead }],
    });
    expect(expectedRead).toContain('call_id: a');
    expect(expectedRead).toContain('transcript_read with toolCallId="a"');
    expect(out[2]).toBe(messages[2]);
    expect(messages[1].content).toEqual([{ type: 'text', text: 'x'.repeat(10) }]);
  });

  it('可能写入的工具用不同占位，提示不要为找回输出而重跑且保留 call_id', () => {
    const messages = [result('r', 10), result('w', 10, 'codemode')];
    const out = applyMicrocompact(
      messages,
      new Map([
        ['r', 'read' as const],
        ['w', 'write' as const],
      ])
    );
    expect(out.map((m) => m.content)).toEqual([
      [{ type: 'text', text: formatMicrocompactPlaceholder('read', 'r') }],
      [{ type: 'text', text: formatMicrocompactPlaceholder('write', 'w') }],
    ]);
    expect(formatMicrocompactPlaceholder('write', 'w')).not.toBe(
      formatMicrocompactPlaceholder('read', 'w')
    );
    expect(formatMicrocompactPlaceholder('write', 'w')).toMatch(/do not re-run/i);
    expect(formatMicrocompactPlaceholder('write', 'w')).toContain('call_id: w');
    expect(formatMicrocompactPlaceholder('write', 'w')).toContain(
      'transcript_read with toolCallId="w"'
    );
    // 已是写入占位的结果视为已清，不再重复替换
    expect(applyMicrocompact(out, new Map([['w', 'write' as const]]))).toBe(out);
  });

  it('isCleared 同时识别旧版固定占位与新版带 toolCallId 的占位，且不误判普通正文', () => {
    expect(isCleared([{ type: 'text', text: MICROCOMPACT_PLACEHOLDER }])).toBe(true);
    expect(isCleared([{ type: 'text', text: MICROCOMPACT_WRITE_PLACEHOLDER }])).toBe(true);
    expect(
      isCleared([{ type: 'text', text: formatMicrocompactPlaceholder('read', 'call_1') }])
    ).toBe(true);
    expect(
      isCleared([{ type: 'text', text: formatMicrocompactPlaceholder('write', 'call_2') }])
    ).toBe(true);
    expect(
      isCleared([{ type: 'text', text: formatMicrocompactPlaceholder('read', 'call(3)') }])
    ).toBe(true);
    expect(isCleared([{ type: 'text', text: 'ordinary tool output' }])).toBe(false);
    expect(
      isCleared([{ type: 'text', text: '[Tool output cleared (call_id: x); arbitrary]' }])
    ).toBe(false);
    expect(isCleared('not an array')).toBe(false);
    expect(
      isCleared([
        { type: 'text', text: formatMicrocompactPlaceholder('read', 'call_1') },
        { type: 'text', text: 'extra part' },
      ])
    ).toBe(false);
  });
});

describe('microcompactContextEdits', () => {
  it('选中且投影里尚未替换的结果写成 context_edit，已替换（含旧版与新版占位）的报告为已落盘', () => {
    const entries = [
      {
        sourceEntry: { id: 'e1', type: 'message' },
        messages: [result('a', 10)],
      },
      {
        sourceEntry: { id: 'e2', type: 'message' },
        messages: [
          {
            ...result('b', 0),
            content: [{ type: 'text', text: MICROCOMPACT_PLACEHOLDER }],
          },
        ],
      },
      {
        sourceEntry: { id: 'e3', type: 'message' },
        messages: [
          {
            ...result('c', 0),
            content: [{ type: 'text', text: formatMicrocompactPlaceholder('write', 'c') }],
          },
        ],
      },
      {
        sourceEntry: { id: 'e4', type: 'message' },
        messages: [result('d', 10)],
      },
    ];
    expect(
      microcompactContextEdits(
        entries,
        new Map([
          ['a', 'read' as const],
          ['b', 'read' as const],
          ['c', 'write' as const],
        ])
      )
    ).toEqual({
      edits: [
        {
          type: 'context_edit',
          targetId: 'e1',
          replacement: {
            content: [{ type: 'text', text: formatMicrocompactPlaceholder('read', 'a') }],
          },
        },
      ],
      settled: ['b', 'c'],
    });
  });
});

function mountExtension(
  tools: Array<{ name: string; annotations?: object }> = [],
  activeTools: string[] = ['transcript_read']
) {
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  const extension = microcompactExtension(() => NOW) as {
    factory: (pi: never) => void;
  };
  extension.factory({
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
    getAllTools: () => tools,
    getActiveTools: () => activeTools,
  } as never);
  return handlers;
}

describe('microcompactExtension', () => {
  it('没有可清内容时原样返回同一数组', () => {
    const handlers = mountExtension();
    const messages = [user, assistant(NOW - 1000), result('a', 10), result('b', 10, 'codemode')];
    const sent = handlers.get('context')?.({ messages }, { model: { contextWindow: 200_000 } }) as {
      messages: typeof messages;
    };
    expect(sent.messages).toBe(messages);
  });

  it('按当前模型窗口触发，且只读 MCP 结果用重跑提示', () => {
    const handlers = mountExtension([
      { name: 'mcp__docs__search', annotations: { readOnlyHint: true } },
      { name: 'mcp__docs__write', annotations: { readOnlyHint: false } },
    ]);
    const messages = [
      user,
      assistant(NOW - 1000),
      result('ro', 40_000, 'mcp__docs__search'),
      result('rw', 40_000, 'mcp__docs__write'),
      ...Array.from({ length: MICROCOMPACT_KEEP_RECENT }, (_, i) => result(`k${i}`, 1000)),
    ];
    // 85k 字符：窗口未知不触发；50k token 窗口（触发 70k 字符）触发
    const unknown = handlers.get('context')?.({ messages }, { model: undefined }) as {
      messages: typeof messages;
    };
    expect(unknown.messages).toBe(messages);
    const small = handlers.get('context')?.({ messages }, { model: { contextWindow: 50_000 } }) as {
      messages: typeof messages;
    };
    expect(small.messages.slice(2, 4).map((m) => m.content)).toEqual([
      [{ type: 'text', text: formatMicrocompactPlaceholder('read', 'ro') }],
      [{ type: 'text', text: formatMicrocompactPlaceholder('write', 'rw') }],
    ]);
  });

  it('会话没有 transcript_read（子代理、秘书、记忆已停用）时，占位不提示去调用它', () => {
    const handlers = mountExtension([], ['read', 'bash']);
    const messages = [
      assistant(NOW - MICROCOMPACT_IDLE_MS - 1),
      result('ro', 10),
      result('rw', 10, 'bash'),
      ...Array.from({ length: MICROCOMPACT_KEEP_RECENT }, (_, i) => result(`k${i}`, 10)),
      user,
    ];
    const sent = handlers.get('context')?.({ messages }, {}) as { messages: typeof messages };
    const expected = [
      [{ type: 'text', text: MICROCOMPACT_PLACEHOLDER }],
      [{ type: 'text', text: MICROCOMPACT_WRITE_PLACEHOLDER }],
    ];
    expect(sent.messages.slice(1, 3).map((m) => (m as { content?: unknown }).content)).toEqual(
      expected
    );
    const end = handlers.get('turn_end')?.({
      entries: [],
      context: {
        contextEntries: messages
          .filter((m) => m.role === 'toolResult')
          .map((m, i) => ({ sourceEntry: { id: `e${i}`, type: 'message' }, messages: [m] })),
      },
    }) as { entries: Array<{ replacement: { content: unknown } }> };
    expect(end.entries.map((e) => e.replacement.content)).toEqual(expected);
  });

  it('请求前替换并在回合结束落盘，落盘后的请求保持同一替换', () => {
    const handlers = mountExtension();
    const messages = [
      assistant(NOW - MICROCOMPACT_IDLE_MS - 1),
      ...Array.from({ length: 6 }, (_, i) => result(`c${i}`, 10)),
      user,
    ];
    const sent = handlers.get('context')?.({ messages }, {}) as {
      messages: typeof messages;
    };
    expect(sent.messages[1].content).toEqual([
      { type: 'text', text: formatMicrocompactPlaceholder('read', 'c0') },
    ]);
    expect(sent.messages[2]).toBe(messages[2]);

    const entries = messages
      .filter((m) => m.role === 'toolResult')
      .map((m, i) => ({
        sourceEntry: { id: `e${i}`, type: 'message' },
        messages: [m],
      }));
    const end = handlers.get('turn_end')?.({
      entries: [],
      context: { contextEntries: entries },
    }) as {
      entries: Array<{ targetId: string }>;
    };
    expect(end.entries.map((e) => e.targetId)).toEqual(['e0']);

    // 同一运行内的下一次请求：上一条回复已是新的，不再按空闲触发，但已选中的仍替换
    const next = [...messages, assistant(NOW)];
    const again = handlers.get('context')?.({ messages: next }, {}) as {
      messages: typeof next;
    };
    expect(again.messages[1].content).toEqual([
      { type: 'text', text: formatMicrocompactPlaceholder('read', 'c0') },
    ]);
  });

  it('只在回合结束真正清掉旧结果时通知一次', () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    let cleared = 0;
    const extension = microcompactExtension(
      () => NOW,
      () => {
        cleared += 1;
      }
    ) as { factory: (pi: never) => void };
    extension.factory({
      on: (name: string, handler: (event: unknown, ctx?: unknown) => unknown) =>
        handlers.set(name, handler),
      getAllTools: () => [],
      getActiveTools: () => [],
    } as never);
    const messages = [
      assistant(NOW - MICROCOMPACT_IDLE_MS - 1),
      ...Array.from({ length: 6 }, (_, i) => result(`c${i}`, 10)),
      user,
    ];
    const toEntries = (list: typeof messages) =>
      list
        .filter((m) => m.role === 'toolResult')
        .map((m, i) => ({ sourceEntry: { id: `e${i}`, type: 'message' }, messages: [m] }));

    handlers.get('turn_end')?.({ entries: [], context: { contextEntries: toEntries(messages) } });
    expect(cleared).toBe(0);

    const sent = handlers.get('context')?.({ messages }, {}) as { messages: typeof messages };
    handlers.get('turn_end')?.({ entries: [], context: { contextEntries: toEntries(messages) } });
    expect(cleared).toBe(1);

    handlers.get('turn_end')?.({
      entries: [],
      context: { contextEntries: toEntries(sent.messages) },
    });
    expect(cleared).toBe(1);
  });
});
