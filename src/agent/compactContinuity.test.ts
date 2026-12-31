import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendArchivePointer,
  archivePreCompactionTranscript,
  buildPostCompactionResumeHint,
  compactContinuityExtension,
  injectResumeHintIntoContext,
} from './compactContinuity';
import { CompactGate } from './compactGate';
import { createEnsoCompactHandler } from './ensoCompact/extension';
import type { AgentMessage } from './ensoCompact/types';
import { ARTIFACT_URI_SCHEME, ToolOutputBudget } from './toolOutputBudget';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function createTempBudget(): ToolOutputBudget {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-compact-continuity-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return new ToolOutputBudget({ rootDir: dir });
}

type EventHandler = (event: unknown, ctx: unknown) => unknown;

function mountExtension(ext: ReturnType<typeof compactContinuityExtension>) {
  const handlers = new Map<string, EventHandler[]>();
  const factory = typeof ext === 'function' ? ext : ext.factory;
  factory({
    on(name: string, fn: EventHandler) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    appendEntry() {},
  } as never);
  return {
    async emit(name: string, event: unknown, ctx: unknown = {}) {
      let last: unknown;
      for (const fn of handlers.get(name) ?? []) {
        last = await fn(event, ctx);
      }
      return last;
    },
  };
}

describe('compactContinuity (standard + smart 共用连续性)', () => {
  it('默认 standard 策略：归档无损原文至 enso-artifact://、补齐缺口审计与归档指针、并一次性注入续作提示', async () => {
    const budget = createTempBudget();
    const harness = mountExtension(
      compactContinuityExtension({
        artifactStore: () => budget,
        now: () => 1_700_000_000_000,
      })
    );

    const preCompactMessages = [
      {
        role: 'user',
        content:
          'Goal: finish release pipeline on branch feat/compaction-overhaul. MUST NOT skip verification. Check http://localhost:5173/health and scripts/verify-release-feed.mjs (commit a652ec1d5).',
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Hit error ECONNREFUSED when probing port 5173.' },
          {
            type: 'toolCall',
            id: 'todo-1',
            name: 'todo',
            arguments: {
              todos: [
                { content: 'Fix tail truncation in summarize.ts', status: 'completed' },
                { content: 'Verify anti-thrash hysteresis state machine', status: 'in_progress' },
              ],
            },
          },
        ],
      },
    ];

    const preparation = {
      tokensBefore: 120_000,
      firstKeptEntryId: 'keep-1',
      messagesToSummarize: preCompactMessages,
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    };

    const ctx = {
      model: { provider: 'anthropic', id: 'claude-sonnet-4', contextWindow: 200_000 },
      sessionManager: { getBranch: () => [] },
    };

    // 1. standard 策略：session_before_compact 不劫持，返回 undefined 让 pi 原生 compact() 执行
    const beforeResult = await harness.emit(
      'session_before_compact',
      {
        type: 'session_before_compact',
        reason: 'threshold',
        preparation,
        branchEntries: [],
        willRetry: false,
        signal: new AbortController().signal,
      },
      ctx
    );
    expect(beforeResult).toBeUndefined();

    // 2. pi 原生 compact() 产出有损摘要（故意遗漏硬约束、分支、错误码），触发 session_compact
    const compactionEntry = {
      type: 'compaction',
      id: 'cmp-1',
      parentId: 'e-1',
      timestamp: new Date().toISOString(),
      summary: '## Goal\nFinish release pipeline.\n## Next Steps\n1. Run unit tests',
      firstKeptEntryId: 'keep-1',
      tokensBefore: 120_000,
    };
    await harness.emit(
      'session_compact',
      {
        type: 'session_compact',
        compactionEntry,
        fromExtension: false,
        reason: 'threshold',
        willRetry: false,
      },
      ctx
    );

    // 校验：遗漏约束与关键标识符已被代码校验补回
    expect(compactionEntry.summary).toContain('MUST NOT skip verification');
    expect(compactionEntry.summary).toContain('feat/compaction-overhaul');
    expect(compactionEntry.summary).toContain('ECONNREFUSED');
    expect(compactionEntry.summary).toContain('a652ec1d5');

    // 校验：显式有损摘要归档指针已追加，且可通过现有 ToolOutputBudget 读回无损原文
    expect(compactionEntry.summary).toContain('## Transcript Archive');
    expect(compactionEntry.summary).toContain('This summary is lossy');
    const uriMatch = compactionEntry.summary.match(
      /enso-artifact:\/\/compact-archive-[A-Za-z0-9._-]+/
    );
    expect(uriMatch).not.toBeNull();
    const verbatim = budget.read(uriMatch![0]);
    expect(verbatim).toContain('feat/compaction-overhaul');
    expect(verbatim).toContain('ECONNREFUSED');
    expect(verbatim).toContain('Verify anti-thrash hysteresis state machine');

    // 3. 压后第一次 context：一次性注入续作提示（以用户最新消息为准 + 活跃任务 + 归档指针）
    const firstContext = (await harness.emit(
      'context',
      {
        type: 'context',
        messages: [
          { role: 'compactionSummary', summary: compactionEntry.summary, tokensBefore: 120_000 },
          { role: 'user', content: 'continue' },
        ],
      },
      ctx
    )) as { messages: Array<{ role: string; content?: string }> } | undefined;
    expect(firstContext).toBeDefined();
    expect(firstContext!.messages[1].content).toContain('<system-reminder>');
    expect(firstContext!.messages[1].content).toContain(
      'Follow the latest user message; the items below are background'
    );
    expect(firstContext!.messages[1].content).toContain(
      'Verify anti-thrash hysteresis state machine'
    );
    expect(firstContext!.messages[1].content).toContain(uriMatch![0]);

    // 4. 压后第二次 context：不再重复注入（严格 one-shot）
    const secondContext = await harness.emit(
      'context',
      {
        type: 'context',
        messages: [{ role: 'user', content: 'next turn' }],
      },
      ctx
    );
    expect(secondContext).toBeUndefined();
  });

  it('smart 策略协同：复用已归档 URI 不重复写盘、不重复追加归档段落、仍注入一次性续作提示', async () => {
    const budget = createTempBudget();
    let writes = 0;
    const countingStore = {
      write(id: string, text: string) {
        writes += 1;
        return budget.write(id, text);
      },
    };
    const harness = mountExtension(
      compactContinuityExtension({
        artifactStore: countingStore,
        now: () => 1_700_000_000_123,
      })
    );
    const smartHandler = createEnsoCompactHandler({
      mode: 'fast',
      summaryModel: { provider: 'enso-test', id: 'cheap' },
      artifactStore: countingStore,
    });

    const branch = [
      { id: 'u1', type: 'message', message: { role: 'user', content: 'Goal: ship compact gate' } },
      {
        id: 'a1',
        type: 'message',
        message: { role: 'assistant', content: 'Checking compactGate.ts' },
      },
      { id: 'u2', type: 'message', message: { role: 'user', content: 'keep going' } },
    ];
    const preparation = {
      tokensBefore: 40_000,
      firstKeptEntryId: 'u2',
      messagesToSummarize: [
        { role: 'user', content: 'Goal: ship compact gate on branch feat/compaction-overhaul' },
      ],
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    };
    const event = {
      type: 'session_before_compact' as const,
      reason: 'manual' as const,
      preparation,
      branchEntries: branch,
      willRetry: false,
      signal: new AbortController().signal,
    };
    const ctx = {
      model: { provider: 'anthropic', id: 'claude-sonnet-4', contextWindow: 200_000 },
      sessionManager: { getBranch: () => branch },
      modelRegistry: {
        find: () => ({ id: 'cheap', provider: 'enso-test' }),
        complete: async () => ({
          content: [
            {
              type: 'text',
              text: '## Goal\nship compact gate\n## Active Work\n- Add anti-thrash tests\n## Next Steps\n1. Run pnpm test:changed',
            },
          ],
        }),
      },
    };

    // continuity 先跑 session_before_compact，再跑 smart handler
    await harness.emit('session_before_compact', event, ctx);
    const smartResult = await smartHandler(event as never, ctx as never);
    expect(writes).toBe(1);
    expect(smartResult && 'compaction' in smartResult).toBe(true);
    const summary = (smartResult as { compaction: { summary: string } }).compaction.summary;
    expect(summary).toContain('## Transcript Archive');
    expect(summary).toContain('feat/compaction-overhaul');

    // session_compact 触发后幂等，不重复追加 ## Transcript Archive
    const compactionEntry = {
      type: 'compaction',
      id: 'cmp-2',
      parentId: 'u2',
      timestamp: new Date().toISOString(),
      summary,
      firstKeptEntryId: 'u2',
      tokensBefore: 40_000,
    };
    await harness.emit(
      'session_compact',
      {
        type: 'session_compact',
        compactionEntry,
        fromExtension: true,
        reason: 'manual',
        willRetry: false,
      },
      ctx
    );
    expect(compactionEntry.summary.match(/## Transcript Archive/g)).toHaveLength(1);

    // 下一轮 context 拿到一次性续作提示
    const ctxResult = (await harness.emit(
      'context',
      {
        type: 'context',
        messages: [{ role: 'compactionSummary', summary: compactionEntry.summary }],
      },
      ctx
    )) as { messages: Array<{ role: string; summary?: string }> };
    expect(ctxResult.messages[0].summary).toContain('Add anti-thrash tests');
    expect(ctxResult.messages[0].summary).toContain('Run pnpm test:changed');
  });

  it('任务做到一半（尾消息是工具结果）被压缩：提示接着做未完成的任务', async () => {
    const harness = mountExtension(compactContinuityExtension());
    await harness.emit('session_compact', {
      type: 'session_compact',
      compactionEntry: { id: 'c1', summary: '## Next Steps\n1. Run tests' },
    });
    const result = (await harness.emit('context', {
      type: 'context',
      messages: [
        { role: 'user', content: 'fix it' },
        { role: 'assistant', content: [] },
        { role: 'toolResult', content: [{ type: 'text', text: 'ok' }] },
      ],
    })) as { messages: Array<{ content: Array<{ text: string }> }> };
    const hint = result.messages[2].content[1].text;
    expect(hint).toContain('Continue the active unfinished task; do not restart from scratch');
    expect(hint).toContain('Run tests');
  });

  it('压缩失败或取消时清空待注入提示，不会误注入续作提示', async () => {
    const harness = mountExtension(compactContinuityExtension());
    const ctx = {
      model: { provider: 'anthropic', id: 'claude-sonnet-4', contextWindow: 200_000 },
      sessionManager: { getBranch: () => [] },
    };
    await harness.emit(
      'session_before_compact',
      {
        type: 'session_before_compact',
        reason: 'threshold',
        preparation: {
          tokensBefore: 100_000,
          firstKeptEntryId: 'k1',
          messagesToSummarize: [{ role: 'user', content: 'hello' }],
        },
        branchEntries: [],
        willRetry: false,
        signal: new AbortController().signal,
      },
      ctx
    );
    await harness.emit(
      'session_compact_failed',
      { type: 'session_compact_failed', reason: 'threshold', aborted: true, willRetry: false },
      ctx
    );
    expect(
      await harness.emit('context', {
        type: 'context',
        messages: [{ role: 'user', content: 'hi' }],
      })
    ).toBeUndefined();
  });

  it('挂载 CompactGate 后，suspended 态静默取消 threshold 压缩但仍放行 manual/overflow', async () => {
    const gate = new CompactGate({ thresholdRatio: 0.85, outputReserve: 32_768 });
    gate.recordOutcome({ succeeded: false, tokensBefore: 170_000, threshold: 167_232 });
    const harness = mountExtension(compactContinuityExtension({ gate }));
    const ctx = {
      model: { provider: 'anthropic', id: 'claude-sonnet-4', contextWindow: 200_000 },
      sessionManager: { getBranch: () => [] },
    };
    const baseEvent = {
      type: 'session_before_compact',
      preparation: {
        tokensBefore: 170_000,
        firstKeptEntryId: 'k1',
        messagesToSummarize: [{ role: 'user', content: 'still near threshold' }],
        settings: { enabled: true, reserveTokens: 32_768, keepRecentTokens: 20_000 },
      },
      branchEntries: [],
      willRetry: false,
      signal: new AbortController().signal,
    };

    expect(
      await harness.emit('session_before_compact', { ...baseEvent, reason: 'threshold' }, ctx)
    ).toEqual({ cancel: true });

    expect(
      await harness.emit('session_before_compact', { ...baseEvent, reason: 'manual' }, ctx)
    ).toBeUndefined();
    expect(
      await harness.emit('session_before_compact', { ...baseEvent, reason: 'overflow' }, ctx)
    ).toBeUndefined();
  });

  it('injectResumeHintIntoContext 针对不同尾消息类型安全注入且不改写原消息对象', () => {
    const hint = buildPostCompactionResumeHint({
      archiveUri: `${ARTIFACT_URI_SCHEME}compact-archive-1-1`,
    });

    const userArray = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ] as unknown as AgentMessage[];
    const injectedUser = injectResumeHintIntoContext(userArray, hint);
    expect(injectedUser).toHaveLength(1);
    expect((userArray[0] as { content: unknown[] }).content).toHaveLength(1);
    expect((injectedUser[0] as { content: unknown[] }).content).toHaveLength(2);

    const assistantTail = [
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ] as unknown as AgentMessage[];
    const injectedAfterAssistant = injectResumeHintIntoContext(assistantTail, hint, () => 42);
    expect(injectedAfterAssistant).toHaveLength(2);
    expect(injectedAfterAssistant[1]).toMatchObject({
      role: 'custom',
      customType: 'compaction-resume-hint',
      display: false,
      timestamp: 42,
    });

    // appendArchivePointer 与 archivePreCompactionTranscript 幂等
    const budget = createTempBudget();
    const { uri } = archivePreCompactionTranscript(
      [{ role: 'user', content: 'raw verbatim line' }] as unknown as AgentMessage[],
      budget
    );
    expect(uri).toMatch(/^enso-artifact:\/\/compact-archive-/);
    const once = appendArchivePointer('## Goal\nA', uri);
    expect(appendArchivePointer(once, uri)).toBe(once);
  });

  it('压缩续作提示跳过 working state 占位句，旧摘要里的 Next Steps 仍可读取', () => {
    const placeholder = buildPostCompactionResumeHint({
      summary: '## Next Steps\n- (maintained in working state)',
    });
    expect(placeholder).not.toContain('maintained in working state');
    const legacy = buildPostCompactionResumeHint({ summary: '## Next Steps\n1. Run tests' });
    expect(legacy).toContain('Run tests');
  });
});
