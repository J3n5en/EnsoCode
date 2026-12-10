import { describe, expect, it } from 'vitest';
import {
  buildFollowupSidecarPrompt,
  FOLLOWUP_MAX_CHARS,
  FOLLOWUP_MAX_COUNT,
  normalizeFollowupSuggestion,
  parseFollowupSuggestions,
} from './followupSuggestions';

describe('normalizeFollowupSuggestion', () => {
  it('剥离列表编号与包裹引号，折叠空白并裁剪到 60 字符以内', () => {
    expect(normalizeFollowupSuggestion('  1. "补充边界单元测试"  ')).toBe('补充边界单元测试');
    expect(normalizeFollowupSuggestion('-  Run   typecheck\nand lint ')).toBe(
      'Run typecheck and lint'
    );

    const longText =
      '请帮我把当前变更里的所有异步边界条件、错误重试路径和状态回滚分支都补齐单元测试，并确认在慢网络或并发切换会话下不会出现竞态问题';
    expect(Array.from(longText).length).toBeGreaterThan(FOLLOWUP_MAX_CHARS);
    const clipped = normalizeFollowupSuggestion(longText);
    expect(clipped).not.toBeNull();
    expect(Array.from(clipped ?? '').length).toBeLessThanOrEqual(FOLLOWUP_MAX_CHARS);
    expect(clipped?.endsWith('…')).toBe(true);
  });

  it('过滤空串、代码围栏与无意义寒暄', () => {
    expect(normalizeFollowupSuggestion('')).toBeNull();
    expect(normalizeFollowupSuggestion('   \n\t  ')).toBeNull();
    expect(normalizeFollowupSuggestion('```ts')).toBeNull();
    expect(normalizeFollowupSuggestion('Run ```pnpm test``` now')).toBeNull();
    expect(normalizeFollowupSuggestion('~~~json')).toBeNull();

    for (const phatic of [
      '谢谢！',
      '好的。',
      '收到',
      '还有什么需要帮忙的吗？',
      'Thanks!',
      'Okay.',
      'Got it',
      'Let me know if you need anything else.',
      'Hope this helps!',
    ]) {
      expect(normalizeFollowupSuggestion(phatic), phatic).toBeNull();
    }
  });
});

describe('parseFollowupSuggestions', () => {
  it('支持 JSON 数组、JSON 对象与围栏包裹 JSON，去重并限制最多 3 条', () => {
    const raw = `\`\`\`json
[
  "运行 pnpm typecheck 检查类型",
  "运行 pnpm typecheck 检查类型！",
  "好的",
  "补充空输入边界测试",
  "检查 git diff 变更范围",
  "第四条应该被截断丢弃"
]
\`\`\``;
    const parsed = parseFollowupSuggestions(raw);
    expect(parsed).toEqual([
      '运行 pnpm typecheck 检查类型',
      '补充空输入边界测试',
      '检查 git diff 变更范围',
    ]);
    expect(parsed.length).toBeLessThanOrEqual(FOLLOWUP_MAX_COUNT);
  });

  it('支持多行列表文本并剔除其中的代码块与寒暄行', () => {
    const raw = [
      '好的，以下是建议：',
      '```bash',
      'pnpm test',
      '```',
      '- Run unit tests for parser',
      '* run unit tests for parser.',
      '2. Inspect layer boundaries',
      'Thanks!',
      '3. Add snapshot regression case',
      '4. Extra item ignored',
    ].join('\n');

    expect(parseFollowupSuggestions(raw)).toEqual([
      'Run unit tests for parser',
      'Inspect layer boundaries',
      'Add snapshot regression case',
    ]);
  });

  it('支持字符串数组与对象入参，脏输入安全返回空数组', () => {
    expect(parseFollowupSuggestions({ suggestions: ['Check diff', 'Run lint'] })).toEqual([
      'Check diff',
      'Run lint',
    ]);
    expect(parseFollowupSuggestions(['  ', 'ok', 'Review API types'])).toEqual([
      'Review API types',
    ]);
    expect(parseFollowupSuggestions(null)).toEqual([]);
    expect(parseFollowupSuggestions(123)).toEqual([]);
  });
});

describe('buildFollowupSidecarPrompt', () => {
  it('构造最低 effort、绝不入主上下文的旁路 prompt，并裁剪过长上下文', () => {
    const longAssistant = 'A'.repeat(5000);
    const prompt = buildFollowupSidecarPrompt({
      lastUserMessage: '帮我实现工具行分组',
      lastAssistantMessage: longAssistant,
      locale: 'zh-CN',
    });

    expect(prompt.effort).toBe('minimal');
    expect(prompt.thinkingLevel).toBe('off');
    expect(prompt.reasoningEnabled).toBe(false);
    expect(prompt.persistToMainContext).toBe(false);
    expect(prompt.maxCount).toBe(FOLLOWUP_MAX_COUNT);
    expect(prompt.maxChars).toBe(FOLLOWUP_MAX_CHARS);
    expect(prompt.systemPrompt).toContain('minimal effort');
    expect(prompt.systemPrompt).toContain('NEVER be persisted');
    expect(prompt.systemPrompt).toContain('zh-CN');
    expect(prompt.userPrompt).toContain('帮我实现工具行分组');
    expect(prompt.userPrompt.length).toBeLessThan(3000);
  });
});
