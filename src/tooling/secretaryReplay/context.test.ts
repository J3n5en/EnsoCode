import { describe, expect, it } from 'vitest';
import {
  buildReplayContext,
  estimateTokens,
  HISTORY_TOOL_RESULT_CHARS,
  selectHistory,
  turnToMessages,
} from './context';
import { fakeCall, fakeTurn, toolStep } from './testing';

describe('上下文构造', () => {
  it('token 估算：ASCII 4 字符 1 token，中文 1 字 1 token，空串 0', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(estimateTokens('你好')).toBe(2);
  });

  it('录制回合展开为 user → assistant(toolCall) → toolResult → assistant(text)，工具结果截断', () => {
    const big = 'x'.repeat(HISTORY_TOOL_RESULT_CHARS + 50);
    const turn = fakeTurn({
      steps: [
        { type: 'text', text: '先看看', atMs: 1 },
        toolStep(fakeCall('session_read', { id: 'a' }, big, 2)),
        { type: 'text', text: '好了', atMs: 3 },
      ],
    });
    const messages = turnToMessages(turn);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    const assistant = messages[1];
    expect(assistant?.role === 'assistant' && assistant.content.map((p) => p.type)).toEqual([
      'text',
      'toolCall',
    ]);
    const result = messages[2];
    expect(result?.role === 'toolResult' && result.content[0]?.text.length).toBeLessThan(
      big.length
    );
  });

  it('最多取最近 10 个回合', () => {
    const history = Array.from({ length: 14 }, (_, i) => fakeTurn({ rawText: `msg ${i}` }));
    const selection = selectHistory(history);
    expect(selection.turns).toHaveLength(10);
    expect(selection.turns[0]?.rawText).toBe('msg 4');
    expect(selection.droppedTurns).toBe(4);
  });

  it('超过 15k token 从最旧的整回合开始丢，保留最新的', () => {
    // 每个回合约 6000 token（中文 1 字 1 token）
    const history = Array.from({ length: 4 }, (_, i) =>
      fakeTurn({ rawText: `${i}${'字'.repeat(6000)}` })
    );
    const selection = selectHistory(history);
    expect(selection.turns.map((t) => t.rawText[0])).toEqual(['2', '3']);
    expect(selection.tokens).toBeLessThanOrEqual(15_000);
    expect(selection.droppedTurns).toBe(2);
  });

  it('最新一个回合本身超限时整段不带，不截半个回合', () => {
    const selection = selectHistory([fakeTurn({ rawText: '字'.repeat(20_000) })]);
    expect(selection.turns).toEqual([]);
    expect(selection.messages).toEqual([]);
  });

  it('简报、历史、入站消息依次排列；相邻 user 合并以保持交替', () => {
    const history = [fakeTurn({ rawText: 'earlier', steps: [], reaction: 'none' })];
    const turn = fakeTurn({ rawText: 'now' });
    const ctx = buildReplayContext({
      system: 'sys',
      tools: [],
      brief: '<secretary-brief>snap</secretary-brief>',
      history,
      turn,
    });
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.messages[0]).toMatchObject({ role: 'user' });
    const text = ctx.messages[0]?.role === 'user' ? ctx.messages[0].content : '';
    expect(text.indexOf('snap')).toBeLessThan(text.indexOf('earlier'));
    expect(text.indexOf('earlier')).toBeLessThan(text.indexOf('now'));
    expect(ctx.historyTurns).toBe(1);
  });
});
