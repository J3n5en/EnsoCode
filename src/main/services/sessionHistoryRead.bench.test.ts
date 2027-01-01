import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readSessionHistoryFile } from '../ipc/agent';

const RUN_BENCH = process.env.HISTORY_CACHE_BENCH === '1';
const suite = RUN_BENCH ? describe : describe.skip;

let root = '';
let sessionDir = '';

function writeSession(name: string, messages: number, textBytes: number): string {
  const lines = [JSON.stringify({ type: 'session', id: name, version: 3 })];
  const padding = 'x'.repeat(textBytes);
  for (let i = 0; i < messages; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    const timestamp = 1_700_000_000_000 + i * 1000;
    lines.push(
      JSON.stringify({
        type: 'message',
        id: `${name}-e${i}`,
        parentId: i === 0 ? null : `${name}-e${i - 1}`,
        timestamp: new Date(timestamp).toISOString(),
        message: {
          role,
          content: [{ type: 'text', text: `${name} message ${i} ${padding}` }],
          timestamp,
        },
      })
    );
  }
  const file = path.join(sessionDir, name);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function stats(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    medianMs: Number(median.toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

async function readOnce(file: string, beforeIndex: number) {
  const original = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = function counted(value: unknown, replacer?: unknown, space?: unknown) {
    stringifyCalls += 1;
    return original.call(
      JSON,
      value,
      replacer as Parameters<typeof JSON.stringify>[1],
      space as Parameters<typeof JSON.stringify>[2]
    );
  } as typeof JSON.stringify;
  const start = performance.now();
  try {
    const result = await readSessionHistoryFile(file, beforeIndex);
    const ms = performance.now() - start;
    if (!result.ok) throw new Error(result.error);
    return { ms, stringifyCalls, messages: result.messages.length };
  } finally {
    JSON.stringify = original;
  }
}

async function measure(
  files: string[],
  beforeIndex: number,
  warmIterations: number,
  options: { roundRobin?: boolean } = {}
) {
  const cold = await readOnce(files[0], beforeIndex);
  // 先把所有代都读一遍，让重复读取测的是缓存命中/淘汰本身，而不是把冷读混进中位数
  for (const file of files) await readOnce(file, beforeIndex);
  const warmTimes: number[] = [];
  let warmStringify = 0;
  for (let i = 0; i < warmIterations; i++) {
    const file = options.roundRobin ? files[i % files.length] : files[0];
    const result = await readOnce(file, beforeIndex);
    warmTimes.push(result.ms);
    warmStringify += result.stringifyCalls;
  }
  return {
    coldMs: Number(cold.ms.toFixed(3)),
    coldStringifyCalls: cold.stringifyCalls,
    warm: {
      runs: warmIterations,
      ...stats(warmTimes),
      medianStringifyCalls: warmStringify / warmIterations,
      messages: cold.messages,
    },
  };
}

suite('会话历史缓存轻量优化基准（HISTORY_CACHE_BENCH=1）', () => {
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'enso-history-bench-'));
    sessionDir = path.join(root, 'agent', 'sessions');
    mkdirSync(sessionDir, { recursive: true });
    vi.spyOn(app, 'getPath').mockReturnValue(root);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('长会话 / 多代 / >24MB 大文件的冷读与重复读取耗时和 JSON.stringify 次数', async () => {
    const longFile = writeSession('long.jsonl', 3000, 1800);
    const genFiles = [
      writeSession('gen-1.jsonl', 1200, 1800),
      writeSession('gen-2.jsonl', 1200, 1800),
      writeSession('gen-3.jsonl', 1200, 1800),
    ];
    const largeFile = writeSession('large.jsonl', 13000, 1800);
    const longBytes = statSync(longFile).size;
    const largeBytes = statSync(largeFile).size;

    const long = await measure([longFile], 1500, 20);
    const multiGeneration = await measure(genFiles, 600, 9, { roundRobin: true });
    const large = await measure([largeFile], 6000, 3);

    const report = {
      node: process.version,
      input: {
        longSession: { fileBytes: longBytes, messages: 3000 },
        multiGeneration: { files: 3, messagesPerFile: 1200 },
        largeFile: { fileBytes: largeBytes, messages: 13000 },
      },
      results: { longSession: long, multiGeneration, largeFile: large },
    };
    console.log(`HISTORY_CACHE_BENCH ${JSON.stringify(report)}`);
    expect(long.warm.messages).toBeGreaterThan(0);
    expect(multiGeneration.warm.messages).toBeGreaterThan(0);
    expect(large.warm.messages).toBeGreaterThan(0);
  }, 120_000);
});
