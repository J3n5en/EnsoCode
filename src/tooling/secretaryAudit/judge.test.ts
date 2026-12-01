import { describe, expect, it } from 'vitest';
import {
  assistantText,
  buildJudgeInput,
  type JudgeCall,
  judgeSamples,
  parseJudgeOutput,
} from './judge';
import { JUDGE_FIELDS } from './judgeRubric';
import { createRedactor } from './redact';
import type { InboundTurn } from './types';

function turn(overrides: Partial<InboundTurn> = {}): InboundTurn {
  return {
    key: 'default:conv:1',
    member: 'default',
    conversationId: 'conv',
    generation: 0,
    sessionFile: '/tmp/x.jsonl',
    entryId: '1',
    tsMs: 0,
    endMs: 0,
    durationMs: 0,
    origin: 'system',
    role: null,
    pluginId: null,
    rawText: '',
    events: [
      {
        tag: 'session-updates',
        kind: 'goal-complete',
        session: 'sess-9',
        head: '会话「示例」已完成',
        body: '核验：main 已包含 abc1234',
        pluginId: null,
        hostVerified: true,
      },
    ],
    steps: [
      {
        type: 'tool',
        call: {
          id: 't1',
          name: 'repo_status',
          args: { repo: 'demo' },
          resultText: 'main 在 abc1234',
          isError: false,
          atMs: 1,
          requestKey: null,
        },
      },
    ],
    finalText: '示例会话已完成并合并。',
    reaction: 'speak',
    silence: false,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 },
    model: 'secret-model-name',
    forkDuplicate: false,
    ...overrides,
  };
}

const GOOD = JSON.stringify({
  expect: { value: 'speak', reason: '完成需要告诉用户' },
  speakNecessity: { value: 2, reason: '用户在等' },
  missed: { value: 0, reason: '没漏' },
  needsUser: {
    value: [{ item: '确认部署', disposition: 'escalate', reason: '要用户拍板' }],
    reason: '',
  },
  verifyBeforeAssert: { value: 1, reason: '先查了 repo_status' },
  concision: { value: 2, reason: '一句话' },
});

describe('parseJudgeOutput', () => {
  it('parses a well-formed verdict', () => {
    const parsed = parseJudgeOutput(GOOD);
    expect(parsed.parseError).toBeNull();
    expect(parsed.unsureFields).toEqual([]);
    expect(parsed.verdict.expect.value).toBe('speak');
    expect(parsed.verdict.needsUser.value).toEqual([
      { item: '确认部署', disposition: 'escalate', reason: '要用户拍板' },
    ]);
  });

  it('tolerates a code fence and surrounding prose', () => {
    const parsed = parseJudgeOutput(`结论如下：\n\`\`\`json\n${GOOD}\n\`\`\``);
    expect(parsed.parseError).toBeNull();
    expect(parsed.verdict.concision.value).toBe(2);
  });

  it.each([
    ['empty', ''],
    ['not json', '我觉得应该开口'],
    ['truncated', GOOD.slice(0, 60)],
    ['array', '[1,2]'],
  ])('marks every field unsure when output is %s', (_name, text) => {
    const parsed = parseJudgeOutput(text);
    expect(parsed.parseError).not.toBeNull();
    expect(parsed.unsureFields).toEqual([...JUDGE_FIELDS]);
    expect(parsed.verdict.expect.value).toBe('unsure');
  });

  it('marks only invalid fields unsure and keeps explicit unsure', () => {
    const parsed = parseJudgeOutput(
      JSON.stringify({
        expect: { value: 'maybe', reason: '' },
        speakNecessity: { value: '2', reason: '' },
        missed: 'unsure',
        needsUser: { value: [{ item: 'x', disposition: 'later' }] },
        verifyBeforeAssert: { value: 'NA' },
        concision: { value: 5 },
      })
    );
    expect(parsed.parseError).toBeNull();
    expect(parsed.verdict.speakNecessity.value).toBe(2);
    expect(parsed.verdict.verifyBeforeAssert.value).toBe('NA');
    expect(parsed.unsureFields).toEqual(['expect', 'missed', 'needsUser', 'concision']);
  });
});

describe('buildJudgeInput', () => {
  it('includes events, trajectory, reply and prior turns but not the model name', () => {
    const prior = [1, 2, 3, 4].map((index) =>
      turn({ key: `p${index}`, finalText: `前序回复 ${index}`, model: 'secret-model-name' })
    );
    const input = buildJudgeInput(turn(), prior);
    expect(input).toContain('goal-complete');
    expect(input).toContain('含宿主核验');
    expect(input).toContain('repo_status({"repo":"demo"}) → main 在 abc1234');
    expect(input).toContain('示例会话已完成并合并。');
    expect(input).not.toContain('前序回复 1');
    expect(input).toContain('前序回复 4');
    expect(input).not.toContain('secret-model-name');
  });

  it('handles a silent turn with no steps or events', () => {
    const input = buildJudgeInput(
      turn({
        events: [],
        steps: [],
        finalText: '',
        reaction: 'silence',
        origin: 'typed',
        rawText: '你好',
      }),
      []
    );
    expect(input).toContain('（无）');
    expect(input).toContain('你好');
    expect(input).toContain('（秘书没有开口）');
  });

  it('先脱敏再截断：截断点落在手机号 / 邮箱中间也不漏半截', () => {
    const { redact } = createRedactor();
    const phone = '13812345678';
    const email = 'zhang.san@company-mail.io';
    // 各段长度让截断点正好落在敏感串中间
    const head = `${'甲'.repeat(234)} ${phone} 尾`; // eventHead 240
    const result = `${'乙'.repeat(290)} ${email} 尾`; // toolResult 300
    const said = `${'丙'.repeat(295)} ${phone}`; // stepText 300
    const priorReply = `${'丁'.repeat(112)} ${email}`; // priorText 120
    const input = buildJudgeInput(
      turn({
        events: [{ ...turn().events[0], head, body: `联系 ${email}` }],
        steps: [
          {
            type: 'tool',
            call: {
              id: 't1',
              name: 'session_read',
              args: { to: `${'戊'.repeat(188)} ${phone}` },
              resultText: result,
              isError: false,
              atMs: 1,
              requestKey: null,
            },
          },
          { type: 'text', text: said, atMs: 2 },
        ],
      }),
      [turn({ key: 'p1', finalText: priorReply })],
      redact
    );
    expect(input).not.toMatch(/138\d|zhang|san@|company/);
    expect(input).toContain('<email>');
    // 不注入时用默认脱敏器，结果同样不含原文
    expect(buildJudgeInput(turn({ finalText: `电话 ${phone}` }), [])).not.toContain(phone);
  });
});

describe('judgeSamples', () => {
  const samples = ['g01', 'g02', 'g03', 'g04'].map((id) => ({
    id,
    key: `k-${id}`,
    turn: turn(),
    history: [],
  }));

  it('marks rows provisional, routes unsure to humans and sums cost in input order', async () => {
    let index = 0;
    const call: JudgeCall = async () => {
      index += 1;
      return {
        text: index === 2 ? 'not json' : GOOD,
        cost: 0.01,
        model: 'm',
        latencyMs: 5,
      };
    };
    const summary = await judgeSamples(samples, call, {
      runId: 'r1',
      rubric: 'v1',
      concurrency: 1,
    });
    expect(summary.rows.map((row) => row.id)).toEqual(['g01', 'g02', 'g03', 'g04']);
    expect(summary.rows.every((row) => row.status === 'provisional')).toBe(true);
    expect(summary.rows.filter((row) => row.needsHuman).map((row) => row.id)).toEqual(['g02']);
    expect(summary.cost).toBeCloseTo(0.04);
  });

  it('stops on budget errors and records the rest as skipped; other errors become unsure', async () => {
    let index = 0;
    const call: JudgeCall = async () => {
      index += 1;
      if (index === 1) throw new Error('network down');
      if (index === 3) {
        const error = new Error('over budget');
        error.name = 'BudgetExceeded';
        throw error;
      }
      return { text: GOOD, cost: 0.02, model: 'm', latencyMs: 1 };
    };
    const summary = await judgeSamples(samples, call, {
      runId: 'r2',
      rubric: 'v1',
      concurrency: 1,
    });
    expect(summary.rows.map((row) => row.id)).toEqual(['g01', 'g02']);
    expect(summary.rows[0]).toMatchObject({ needsHuman: true, callError: 'network down' });
    expect(summary.skipped.map((item) => item.id)).toEqual(['g03', 'g04']);
    expect(summary.stoppedBy).toBe('over budget');
  });

  it('handles zero samples', async () => {
    const summary = await judgeSamples(
      [],
      async () => ({ text: GOOD, cost: 0, model: null, latencyMs: 0 }),
      {
        runId: 'r',
        rubric: 'v1',
      }
    );
    expect(summary).toEqual({ rows: [], skipped: [], cost: 0, stoppedBy: null });
  });
});

describe('assistantText', () => {
  it('joins text parts and ignores thinking/tool parts', () => {
    expect(
      assistantText({
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: '{"a"' },
          { type: 'text', text: ':1}' },
        ],
      })
    ).toBe('{"a":1}');
    expect(assistantText('raw')).toBe('raw');
    expect(assistantText(null)).toBe('');
  });
});
