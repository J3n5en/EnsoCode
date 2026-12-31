import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from './timeline';

const RUN_BENCH = process.env.PURE_MODE_BENCH === '1';
const suite = RUN_BENCH ? describe : describe.skip;

function buildFixture(turns: number): ProjectedMessage[] {
  const messages: ProjectedMessage[] = [];
  for (let turn = 0; turn < turns; turn++) {
    messages.push({
      role: 'user',
      entryId: `u-${turn}`,
      content: [{ type: 'text', text: `Question ${turn}: ${'explain the change '.repeat(4)}` }],
    });
    messages.push({
      role: 'assistant',
      content: [
        { type: 'thinking', text: `Thinking ${turn}: ${'step '.repeat(30)}` },
        {
          type: 'toolCall',
          id: `tool-${turn}`,
          name: turn % 10 === 0 ? 'artifact' : 'bash',
          arguments:
            turn % 10 === 0
              ? { action: 'create', path: `report-${turn}.html` }
              : { command: `echo ${turn}` },
        },
      ],
      stopReason: 'toolUse',
    });
    messages.push({
      role: 'toolResult',
      toolCallId: `tool-${turn}`,
      toolName: turn % 10 === 0 ? 'artifact' : 'bash',
      content: [{ type: 'text', text: `tool output ${turn} ${'line '.repeat(10)}` }],
    });
    messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: `Final answer ${turn}: ${'summary '.repeat(15)}` }],
      stopReason: 'stop',
    });
  }
  return messages as unknown as ProjectedMessage[];
}

function measure(
  items: TimelineItem[],
  options: Parameters<typeof foldTimeline>[3],
  iterations: number
): { times: number[]; outputRows: number } {
  for (let i = 0; i < 5; i++) foldTimeline(items, false, new Set(), options);
  const times: number[] = [];
  let outputRows = 0;
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const folded = foldTimeline(items, false, new Set(), options);
    times.push(performance.now() - start);
    outputRows = folded.length;
  }
  return { times, outputRows };
}

const stats = (times: number[]) => {
  const sorted = [...times].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    medianMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
};

suite('纯净模式 foldTimeline 基准（PURE_MODE_BENCH=1）', () => {
  it('对比开关纯净模式时 foldTimeline 的耗时与输出节点数', () => {
    const TURNS = 300;
    const ITERATIONS = 30;
    const messages = buildFixture(TURNS);
    const items = buildTimeline(messages, false);
    const off = measure(items, { collapseCompletedActivity: true }, ITERATIONS);
    const on = measure(
      items,
      { collapseCompletedActivity: true, pureModeKeepTurns: 5 },
      ITERATIONS
    );
    const report = {
      input: { turns: TURNS, messages: messages.length, items: items.length },
      iterations: ITERATIONS,
      results: {
        off: { ...stats(off.times), outputRows: off.outputRows },
        on: {
          ...stats(on.times),
          outputRows: on.outputRows,
          keepTurns: 5,
        },
      },
      reduction: {
        outputRows: off.outputRows - on.outputRows,
        outputRowsPct: Number(
          (((off.outputRows - on.outputRows) / off.outputRows) * 100).toFixed(1)
        ),
      },
    };
    console.log(`PURE_MODE_BENCH ${JSON.stringify(report)}`);
    expect(on.outputRows).toBeLessThan(off.outputRows);
    expect(on.outputRows).toBeGreaterThan(0);
  }, 60_000);
});
