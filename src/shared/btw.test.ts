import { describe, expect, it } from 'vitest';
import {
  BTW_INCREMENTAL_MAX_BYTES,
  BTW_TITLE_MAX_CHARS,
  btwDisabledTools,
  btwMessageCursorId,
  btwModelCandidates,
  btwTabTitle,
  buildBtwSystemPrompt,
  buildIncrementalBtwContext,
  buildLearnFirstMessage,
  buildLearnPrompt,
  flattenBtwUserText,
  formatBtwHandoff,
  isBtwIsolationPrompt,
  lastAssistantText,
  parseBtwAbortRequest,
  parseBtwDisposeRequest,
  parseBtwPromptRequest,
  parseBtwSpawnRequest,
  prependBtwIncrementalContext,
  snapshotMainConversation,
} from './btw';

const text = (role: string, value: string) => ({
  role,
  content: [{ type: 'text' as const, text: value }],
});

describe('snapshotMainConversation', () => {
  it('空消息得到空快照', () => {
    expect(snapshotMainConversation([])).toBe('');
  });

  it('只保留 user/assistant 正文，跳过工具和思考', () => {
    const snapshot = snapshotMainConversation([
      text('user', '修登录'),
      {
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'secret' },
          { type: 'text', text: '先看 Auth.tsx' },
          { type: 'toolCall' },
        ],
      },
      { role: 'toolResult', content: [{ type: 'text', text: 'file body' }] },
      text('user', '继续'),
    ]);
    expect(snapshot).toBe(['User: 修登录', 'Assistant: 先看 Auth.tsx', 'User: 继续'].join('\n'));
    expect(snapshot).not.toContain('secret');
    expect(snapshot).not.toContain('file body');
  });

  it('只保留最近若干轮，丢弃更早的正文', () => {
    const messages = Array.from({ length: 50 }, (_, index) =>
      text(index % 2 === 0 ? 'user' : 'assistant', `m${index}`)
    );
    const snapshot = snapshotMainConversation(messages);
    expect(snapshot).not.toContain('m0');
    expect(snapshot).toContain('m49');
    expect(snapshot.split('\n')).toHaveLength(40);
  });
});

describe('buildBtwSystemPrompt', () => {
  it('contextual 带冻结主会话，并写明主 agent 看不见', () => {
    const prompt = buildBtwSystemPrompt('contextual', 'User: hi');
    expect(prompt).toMatch(/cannot see this thread/i);
    expect(prompt).toContain('User: hi');
    expect(prompt).toMatch(/background only/i);
    expect(prompt).not.toMatch(/do not call tools/i);
    expect(prompt).not.toMatch(/use workspace, file, and command tools/i);
    expect(prompt).toMatch(/Do not spawn subagents, coworkers, or workflows/i);
  });

  it('tangent 不含主会话快照', () => {
    const prompt = buildBtwSystemPrompt('tangent', 'User: hi');
    expect(prompt).toMatch(/cannot see this thread/i);
    expect(prompt).not.toContain('User: hi');
    expect(prompt).not.toMatch(/do not call tools/i);
    expect(prompt).not.toMatch(/use workspace, file, and command tools/i);
    expect(prompt).toMatch(/Do not spawn subagents, coworkers, or workflows/i);
  });
});

describe('isBtwIsolationPrompt', () => {
  it('识别旁路隔离说明，不误伤 coworker 短角色', () => {
    expect(isBtwIsolationPrompt(buildBtwSystemPrompt('tangent', 'User: hi'))).toBe(true);
    expect(isBtwIsolationPrompt(buildBtwSystemPrompt('contextual', 'User: hi'))).toBe(true);
    expect(isBtwIsolationPrompt('You are a scout. Stay read-only.')).toBe(false);
  });
});

describe('flattenBtwUserText', () => {
  it('无历史时就是当前问题', () => {
    expect(flattenBtwUserText([], '现在几点')).toBe('现在几点');
  });

  it('把已有问答垫在当前问题前面', () => {
    const text = flattenBtwUserText(
      [
        { role: 'user', text: 'q1' },
        { role: 'assistant', text: 'a1' },
      ],
      'q2'
    );
    expect(text).toContain('q1');
    expect(text).toContain('a1');
    expect(text.endsWith('q2')).toBe(true);
  });
});

describe('formatBtwHandoff', () => {
  it('包一层讨论上下文，而不是已完成工作', () => {
    const wrapped = formatBtwHandoff('用 Map 去重');
    expect(wrapped).toContain('用 Map 去重');
    expect(wrapped).toMatch(/not as work already completed/i);
  });

  it('空文本交回为空', () => {
    expect(formatBtwHandoff('  ')).toBe('');
  });
});

describe('btwTabTitle', () => {
  it('取第一问首行并截断', () => {
    expect(btwTabTitle('hello world')).toBe('hello world');
    const long = 'x'.repeat(BTW_TITLE_MAX_CHARS + 8);
    expect(btwTabTitle(long).length).toBe(BTW_TITLE_MAX_CHARS);
    expect(btwTabTitle('  line1\nline2  ')).toBe('line1');
  });
});

describe('btwModelCandidates', () => {
  it('会话模型优先，再全局默认，去重', () => {
    expect(
      btwModelCandidates(
        { defaultModel: { providerId: 'p1', modelId: 'm1' } },
        { providerId: 'p2', modelId: 'm2' }
      )
    ).toEqual([
      { providerId: 'p2', modelId: 'm2' },
      { providerId: 'p1', modelId: 'm1' },
    ]);
    expect(
      btwModelCandidates(
        { defaultModel: { providerId: 'p1', modelId: 'm1' } },
        { providerId: 'p1', modelId: 'm1' }
      )
    ).toEqual([{ providerId: 'p1', modelId: 'm1' }]);
  });

  it('忽略标题模型和脏条目', () => {
    expect(
      btwModelCandidates({
        titleSummaryModel: { providerId: 'title', modelId: 'cheap' },
        defaultModel: { providerId: '', modelId: 'x' },
      })
    ).toEqual([]);
  });
});

describe('parseBtwPromptRequest', () => {
  const valid = {
    requestId: 'r1',
    conversationId: 'c1',
    systemPrompt: 'sys',
    userText: 'hi',
  };

  it('收窄合法请求，可选 sessionModel', () => {
    expect(parseBtwPromptRequest(valid)).toEqual(valid);
    expect(
      parseBtwPromptRequest({
        ...valid,
        sessionModel: { providerId: 'p', modelId: 'm' },
      })
    ).toEqual({ ...valid, sessionModel: { providerId: 'p', modelId: 'm' } });
  });

  it('拒绝脏输入', () => {
    expect(parseBtwPromptRequest(null)).toBeNull();
    expect(parseBtwPromptRequest({ ...valid, requestId: '' })).toBeNull();
    expect(parseBtwPromptRequest({ ...valid, conversationId: 1 })).toBeNull();
    expect(parseBtwPromptRequest({ ...valid, userText: '  ' })).toBeNull();
    expect(parseBtwPromptRequest({ ...valid, sessionModel: { providerId: 'p' } })).toBeNull();
    expect(parseBtwPromptRequest({ ...valid, reasoningEnabled: 'yes' })).toBeNull();
    expect(parseBtwPromptRequest({ ...valid, thinkingLevel: 'nope' })).toBeNull();
  });

  it('收窄 reasoningEnabled 与 thinkingLevel', () => {
    expect(
      parseBtwPromptRequest({ ...valid, reasoningEnabled: true, thinkingLevel: 'high' })
    ).toEqual({
      ...valid,
      reasoningEnabled: true,
      thinkingLevel: 'high',
    });
    expect(parseBtwPromptRequest({ ...valid, reasoningEnabled: false })).toEqual({
      ...valid,
      reasoningEnabled: false,
    });
  });
});

describe('parseBtwAbortRequest', () => {
  it('只要非空 requestId', () => {
    expect(parseBtwAbortRequest({ requestId: 'r1' })).toEqual({ requestId: 'r1' });
    expect(parseBtwAbortRequest({ requestId: '' })).toBeNull();
    expect(parseBtwAbortRequest('r1')).toBeNull();
  });
});

describe('lastAssistantText', () => {
  it('取最后一条 assistant 正文', () => {
    expect(
      lastAssistantText([
        text('user', 'q'),
        text('assistant', 'first'),
        text('assistant', 'latest'),
      ])
    ).toBe('latest');
    expect(lastAssistantText([text('user', 'q')])).toBe('');
  });
});

describe('btwDisabledTools', () => {
  it('强制关闭 subagent 与 coworker，并保留已有禁用', () => {
    expect(btwDisabledTools(['memory'])).toEqual([
      'memory',
      'subagent',
      'coworker',
      'workflow',
      'plan',
      'computer',
    ]);
    expect(btwDisabledTools(['coworker'])).toEqual([
      'coworker',
      'subagent',
      'workflow',
      'plan',
      'computer',
    ]);
  });
});

describe('parseBtwSpawnRequest', () => {
  const valid = {
    sessionId: 'btw-1',
    parentConversationId: 'parent-1',
    providerId: 'p',
    modelId: 'm',
    rolePrompt: 'You are aside',
  };

  it('收窄合法请求', () => {
    expect(parseBtwSpawnRequest(valid)).toEqual(valid);
    expect(
      parseBtwSpawnRequest({
        ...valid,
        reasoningEnabled: true,
        thinkingLevel: 'low',
        approvalMode: 'supervised',
      })
    ).toEqual({
      ...valid,
      reasoningEnabled: true,
      thinkingLevel: 'low',
      approvalMode: 'supervised',
    });
    expect(
      parseBtwSpawnRequest({
        ...valid,
        presetId: 'coding',
        loadLocalSkills: false,
      })
    ).toEqual({
      ...valid,
      presetId: 'coding',
      loadLocalSkills: false,
    });
  });

  it('拒绝脏值、coworker id 和自指', () => {
    expect(parseBtwSpawnRequest({ ...valid, sessionId: '' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, rolePrompt: '  ' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, thinkingLevel: 'nope' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, approvalMode: 'n' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, sessionId: 'p::cw-1' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, sessionId: 'parent-1' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, presetId: 1 })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, loadLocalSkills: 'yes' })).toBeNull();
  });
});

describe('parseBtwDisposeRequest', () => {
  it('只要非空 sessionId', () => {
    expect(parseBtwDisposeRequest({ sessionId: 'btw-1' })).toEqual({ sessionId: 'btw-1' });
    expect(parseBtwDisposeRequest({ sessionId: '' })).toBeNull();
  });
});

describe('buildLearnPrompt', () => {
  it('以旁观视角约束开头，不含快照正文', () => {
    const prompt = buildLearnPrompt();
    expect(prompt).toContain('复盘');
    expect(prompt).toMatch(/不是.*(犯错|当事|执行)/);
    expect(prompt).toMatch(/纠错信号|纠正信号/);
    expect(prompt).toMatch(/根因/);
    expect(prompt).toMatch(/负样本|没学到/);
    expect(prompt).toMatch(/evolvesFrom|更新已有/);
    expect(prompt).toMatch(/批准|确认/);
    expect(prompt).toMatch(/memory/);
    expect(prompt).toMatch(/SKILL\.md|skill/);
    expect(prompt).toMatch(/AGENTS\.md/);
  });

  it('要求提案先审批再落盘，并限定字符预算', () => {
    const prompt = buildLearnPrompt();
    expect(prompt).toMatch(/500/);
    expect(prompt).toMatch(/ask_user/);
  });
});

describe('buildLearnFirstMessage', () => {
  it('fork 模式说明对话记录就在上文，非 fork 模式附上快照', () => {
    const forked = buildLearnFirstMessage({ forked: true, snapshot: 'User: x' });
    expect(forked).toMatch(/上面的对话|以上对话|这段对话/);
    // 分叉未命中时快照是兜底记录，必须随消息带上
    expect(forked).toContain('User: x');
    const fallback = buildLearnFirstMessage({ forked: false, snapshot: 'User: x' });
    expect(fallback).toContain('User: x');
  });
});

describe('parseBtwSpawnRequest forkFrom', () => {
  const valid = {
    sessionId: 'btw-1',
    parentConversationId: 'parent-1',
    providerId: 'p',
    modelId: 'm',
    rolePrompt: 'You are aside',
  };

  it('收窄合法 forkFrom，拒绝空串与非字符串', () => {
    expect(parseBtwSpawnRequest({ ...valid, forkFrom: 'parent-1' })).toEqual({
      ...valid,
      forkFrom: 'parent-1',
    });
    expect(parseBtwSpawnRequest({ ...valid, forkFrom: '' })).toBeNull();
    expect(parseBtwSpawnRequest({ ...valid, forkFrom: 1 })).toBeNull();
  });
});

describe('buildIncrementalBtwContext', () => {
  const msg = (
    role: string,
    value: string,
    extra: Partial<{
      id: string;
      entryId: string;
      messageId: string;
      deliveryId: string;
      optimistic: boolean;
      streaming: boolean;
      stopReason: string;
    }> = {}
  ) => ({
    role,
    content: [{ type: 'text' as const, text: value }],
    ...extra,
  });

  it('无 seenId 时返回当前已完成消息并推进游标，后续无新增返回空', () => {
    const messages = [
      msg('user', '第一问', { entryId: 'u1' }),
      msg('assistant', '第一答', { id: 'a1' }),
    ];
    const first = buildIncrementalBtwContext({ messages });
    expect(first).toEqual({
      context: 'User: 第一问\nAssistant: 第一答',
      nextSeenId: 'a1',
      newMessageCount: 2,
      hasStreaming: false,
      truncated: false,
    });

    const second = buildIncrementalBtwContext({ messages, seenId: first.nextSeenId });
    expect(second).toEqual({
      context: '',
      nextSeenId: 'a1',
      newMessageCount: 0,
      hasStreaming: false,
      truncated: false,
    });
  });

  it('按 seenId 只取新增消息，并支持无显式 ID 的 index 光标', () => {
    const initial = [msg('user', 'u1'), msg('assistant', 'a1')];
    const cursor = buildIncrementalBtwContext({ messages: initial }).nextSeenId;
    expect(cursor).toBe(btwMessageCursorId(initial[1]!, 1));

    const updated = [
      ...initial,
      { role: 'toolResult', content: [{ type: 'text', text: 'ignored tool output' }] },
      msg('user', 'u2'),
      msg('assistant', 'a2'),
    ];
    const delta = buildIncrementalBtwContext({ messages: updated, seenId: cursor });
    expect(delta.context).toBe('User: u2\nAssistant: a2');
    expect(delta.newMessageCount).toBe(2);
    expect(delta.hasStreaming).toBe(false);
    expect(delta.nextSeenId).toBe('idx:4:assistant');
  });

  it('running 状态下附带末尾流式 assistant 输出，且游标不越过流式消息', () => {
    const messages = [
      msg('user', '修登录', { entryId: 'u1' }),
      msg('assistant', '先看 Auth.tsx', { id: 'a1' }),
      msg('user', '继续修测试', { entryId: 'u2' }),
      msg('assistant', '正在跑单测...'),
    ];

    const step1 = buildIncrementalBtwContext({
      messages,
      seenId: 'a1',
      running: true,
    });
    expect(step1.context).toBe('User: 继续修测试\nAssistant (streaming): 正在跑单测...');
    expect(step1.nextSeenId).toBe('u2');
    expect(step1.newMessageCount).toBe(1);
    expect(step1.hasStreaming).toBe(true);

    // 流式输出完成后，下次同步能拿到完整 assistant 回复并推进游标
    const completed = [
      ...messages.slice(0, 3),
      msg('assistant', '正在跑单测...全部通过', { stopReason: 'stop' }),
    ];
    const step2 = buildIncrementalBtwContext({
      messages: completed,
      seenId: step1.nextSeenId,
      running: false,
    });
    expect(step2.context).toBe('Assistant: 正在跑单测...全部通过');
    expect(step2.newMessageCount).toBe(1);
    expect(step2.hasStreaming).toBe(false);
    expect(step2.nextSeenId).toBe('idx:3:assistant');
  });

  it('支持显式 streamingText 且跳过 optimistic 未确认消息', () => {
    const messages = [
      msg('user', '已落盘', { entryId: 'u1' }),
      msg('user', '本地乐观', { deliveryId: 'd1', optimistic: true }),
    ];
    const res = buildIncrementalBtwContext({
      messages,
      seenId: 'u1',
      streamingText: '正在思考方案',
    });
    expect(res.context).toBe('Assistant (streaming): 正在思考方案');
    expect(res.nextSeenId).toBe('u1');
    expect(res.newMessageCount).toBe(0);
    expect(res.hasStreaming).toBe(true);
  });

  it('严格遵守 24 KiB UTF-8 字节上限，优先保留最新进展且不破坏多字节字符', () => {
    expect(BTW_INCREMENTAL_MAX_BYTES).toBe(24 * 1024);
    const messages = [
      msg('user', 'anchor', { entryId: 'u0' }),
      msg('user', '旧消息 '.repeat(4000), { entryId: 'u1' }),
      msg('assistant', '最新回复-中文🔥'.repeat(100), { id: 'a2' }),
    ];
    const res = buildIncrementalBtwContext({ messages, seenId: 'u0' });
    expect(res.truncated).toBe(true);
    expect(new TextEncoder().encode(res.context).byteLength).toBeLessThanOrEqual(
      BTW_INCREMENTAL_MAX_BYTES
    );
    expect(res.context).toContain('最新回复-中文🔥');
    expect(res.context).not.toContain('旧消息');

    // 单条超长流式输出也严格按 UTF-8 字节截断尾部，不产生孤立代理对
    const hugeStream = '测🚀'.repeat(10000);
    const clipped = buildIncrementalBtwContext({
      messages: [msg('user', 'anchor', { entryId: 'u0' })],
      seenId: 'u0',
      streamingText: hugeStream,
    });
    expect(clipped.truncated).toBe(true);
    expect(clipped.hasStreaming).toBe(true);
    expect(new TextEncoder().encode(clipped.context).byteLength).toBeLessThanOrEqual(
      BTW_INCREMENTAL_MAX_BYTES
    );
    expect(clipped.context.startsWith('...[truncated]\n')).toBe(true);
    expect(clipped.context.includes('\uFFFD')).toBe(false);
  });

  it('主线程回退变短或翻页滚动时安全处理游标', () => {
    const shortened = buildIncrementalBtwContext({
      messages: [msg('user', 'only one')],
      seenId: 'idx:10:assistant',
    });
    expect(shortened.context).toBe('');
    expect(shortened.nextSeenId).toBe('idx:0:user');

    const paged = buildIncrementalBtwContext({
      messages: [msg('user', 'newer')],
      seenId: 'idx:2:assistant',
      baseIndex: 10,
    });
    expect(paged.context).toBe('User: newer');
    expect(paged.nextSeenId).toBe('idx:10:user');
  });
});

describe('prependBtwIncrementalContext', () => {
  it('无增量时原样返回问题，有增量时附带更新块', () => {
    expect(prependBtwIncrementalContext('', '下一步怎么做？')).toBe('下一步怎么做？');
    expect(prependBtwIncrementalContext('  ', '下一步怎么做？')).toBe('下一步怎么做？');
    expect(prependBtwIncrementalContext('Assistant: 已修复', '下一步怎么做？')).toBe(
      '<main-conversation-updates>\nAssistant: 已修复\n</main-conversation-updates>\n\n下一步怎么做？'
    );
  });
});
