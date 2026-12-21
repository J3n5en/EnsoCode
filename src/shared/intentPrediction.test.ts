import { describe, expect, it } from 'vitest';
import {
  buildIntentContextSummary,
  buildIntentSystemPrompt,
  INTENT_PREDICT_MAX_TURNS,
  INTENT_PREDICT_SUGGESTION_MAX_CHARS,
  type IntentTurn,
  parseIntentPredictAbort,
  parseIntentPredictRequest,
  parsePredictedIntent,
} from './intentPrediction';

describe('parseIntentPredictRequest / parseIntentPredictAbort', () => {
  const valid = {
    requestId: 'req-1',
    conversationId: 'conv-1',
    turnId: 'turn-1',
    turns: [{ user: 'Fix the login bug', assistant: 'Fixed token refresh. Want me to run tests?' }],
    language: 'en',
  };

  it('accepts valid request with optional fields', () => {
    const parsed = parseIntentPredictRequest({
      ...valid,
      forceRefresh: true,
      previousSuggestion: 'Run the login tests',
      sessionModel: { providerId: 'openai', modelId: 'gpt-4o-mini' },
    });
    expect(parsed).toEqual({
      ...valid,
      forceRefresh: true,
      previousSuggestion: 'Run the login tests',
      sessionModel: { providerId: 'openai', modelId: 'gpt-4o-mini' },
    });
  });

  it('caps turns to the latest 5 turns and bounds individual strings', () => {
    const manyTurns: IntentTurn[] = Array.from({ length: 8 }, (_, idx) => ({
      user: `user-${idx} ${'x'.repeat(9000)}`,
      assistant: `head-${idx} ${'y'.repeat(9000)} tail-${idx}`,
    }));
    const parsed = parseIntentPredictRequest({ ...valid, turns: manyTurns });
    expect(parsed?.turns).toHaveLength(INTENT_PREDICT_MAX_TURNS);
    expect(parsed?.turns[0]?.user.startsWith('user-3 ')).toBe(true);
    expect(parsed?.turns[4]?.user.length).toBeLessThanOrEqual(8000);
    expect(parsed?.turns[4]?.assistant.length).toBeLessThanOrEqual(8000);
    expect(parsed?.turns[4]?.assistant.includes('head-7')).toBe(true);
    expect(parsed?.turns[4]?.assistant.includes('tail-7')).toBe(true);
  });

  it('rejects malformed payloads strictly at the IPC boundary', () => {
    for (const bad of [
      null,
      undefined,
      'string',
      [],
      { ...valid, requestId: '' },
      { ...valid, requestId: '   ' },
      { ...valid, requestId: 'r'.repeat(200) },
      { ...valid, conversationId: '' },
      { ...valid, turnId: '' },
      { ...valid, language: 123 },
      { ...valid, turns: 'not-array' },
      { ...valid, turns: [{ user: 1, assistant: 'ok' }] },
      { ...valid, forceRefresh: 'true' },
      { ...valid, previousSuggestion: 42 },
      { ...valid, sessionModel: { providerId: 'p', modelId: '' } },
    ]) {
      expect(parseIntentPredictRequest(bad)).toBeNull();
    }
  });

  it('parses abort requests strictly', () => {
    expect(parseIntentPredictAbort({ requestId: 'req-1' })).toEqual({ requestId: 'req-1' });
    expect(parseIntentPredictAbort({ requestId: '' })).toBeNull();
    expect(parseIntentPredictAbort({ requestId: 123 })).toBeNull();
    expect(parseIntentPredictAbort(null)).toBeNull();
  });
});

describe('buildIntentContextSummary', () => {
  it('redacts secrets, strips notices, code blocks, tool XML, and shell log noise', () => {
    const summary = buildIntentContextSummary([
      {
        user: '<system-reminder>internal note</system-reminder>\nCheck API key sk-1234567890abcdef123456',
        assistant: [
          '<tool_call>{"name":"bash"}</tool_call>',
          'npm info using npm@10',
          '  at run (src/index.ts:12:4)',
          '```ts\nconst token = "ghp_123456789012345678901234567890";\n```',
          'Done updating auth. Should I run the integration tests?',
        ].join('\n'),
      },
    ]);
    expect(summary).not.toContain('internal note');
    expect(summary).not.toContain('sk-1234567890abcdef123456');
    expect(summary).toContain('[REDACTED]');
    expect(summary).toContain('[code block]');
    expect(summary).not.toContain('<tool_call>');
    expect(summary).not.toContain('npm info');
    expect(summary).not.toContain('at run (src/index.ts:12:4)');
    expect(summary).toContain('Should I run the integration tests?');
  });

  it('keeps only the latest 2 turns and respects maxChars with ~35%/65% split and head+tail on assistant', () => {
    const turns: IntentTurn[] = [
      { user: 'OLDEST_TURN_IGNORED', assistant: 'OLDEST_REPLY_IGNORED' },
      {
        user: `OLDER_USER ${'u'.repeat(1200)}`,
        assistant: `OLDER_HEAD ${'a'.repeat(1200)} OLDER_TAIL`,
      },
      {
        user: `LATEST_USER ${'v'.repeat(1200)}`,
        assistant: `LATEST_HEAD ${'b'.repeat(2000)} LATEST_TAIL_QUESTION?`,
      },
    ];
    const maxChars = 1000;
    const summary = buildIntentContextSummary(turns, maxChars);
    expect(summary.length).toBeLessThanOrEqual(maxChars);
    expect(summary).not.toContain('OLDEST_TURN_IGNORED');
    expect(summary).toContain('OLDER_USER');
    expect(summary).toContain('LATEST_USER');
    expect(summary).toContain('LATEST_HEAD');
    expect(summary).toContain('LATEST_TAIL_QUESTION?');

    const [olderPart, latestPart] = summary.split('\n\n');
    expect(olderPart.length).toBeLessThanOrEqual(Math.floor(maxChars * 0.36));
    expect(latestPart.length).toBeGreaterThan(olderPart.length);
  });

  it('returns empty string when turns contain only notices or whitespace', () => {
    expect(
      buildIntentContextSummary([
        { user: '<background-task-update>done</background-task-update>', assistant: '   ' },
      ])
    ).toBe('');
  });
});

describe('buildIntentSystemPrompt', () => {
  it('hints language and embeds previousSuggestion when refreshing', () => {
    const zhPrompt = buildIntentSystemPrompt('zh-CN');
    expect(zhPrompt).toContain('Simplified Chinese');
    expect(zhPrompt).not.toContain('meaningfully different');

    const refreshPrompt = buildIntentSystemPrompt('en', 'Run unit tests');
    expect(refreshPrompt).toContain('English');
    expect(refreshPrompt).toContain('"Run unit tests"');
    expect(refreshPrompt).toContain('meaningfully different');
  });
});

describe('parsePredictedIntent', () => {
  it('strips think/thought tags, headers, bullets, markdown, quotes, and prefixes', () => {
    expect(
      parsePredictedIntent(
        '<think>reasoning here</think>\nNext prompt:\n- **Suggested prompt: "Run the unit tests now"**'
      )
    ).toBe('Run the unit tests now');
    expect(
      parsePredictedIntent('<thought>hmm</thought>\n下一步建议：\n1. 「帮我跑一下单测」')
    ).toBe('帮我跑一下单测');
  });

  it('rejects unclosed leading think block, empty output, punctuation-only, and refusals', () => {
    expect(parsePredictedIntent('<think>never closed')).toBe('');
    expect(parsePredictedIntent('   \n  ')).toBe('');
    expect(parsePredictedIntent('... --- !!!')).toBe('');
    expect(parsePredictedIntent('I cannot predict the next user message.')).toBe('');
    expect(parsePredictedIntent('As an AI language model, I have no context.')).toBe('');
    expect(parsePredictedIntent('抱歉，无法预测用户的下一步输入。')).toBe('');
    expect(parsePredictedIntent('暂无建议')).toBe('');
  });

  it('clamps cleanly at a word or clause boundary within 90 characters', () => {
    const longEnglish =
      'Please update the authentication middleware to validate refresh tokens and add regression tests for expired sessions today';
    const parsedEn = parsePredictedIntent(longEnglish);
    expect(parsedEn.length).toBeLessThanOrEqual(INTENT_PREDICT_SUGGESTION_MAX_CHARS);
    expect(parsedEn).not.toMatch(/\s$/);
    expect(longEnglish.startsWith(parsedEn)).toBe(true);

    const longZh =
      '请帮我把登录态刷新逻辑重构一下，补齐过期的边界测试用例，然后顺便检查下打包脚本有没有报错和警告信息需要处理一下看看吧';
    const parsedZh = parsePredictedIntent(longZh);
    expect(parsedZh.length).toBeLessThanOrEqual(INTENT_PREDICT_SUGGESTION_MAX_CHARS);
    expect(parsedZh.endsWith('，')).toBe(false);
  });
});
