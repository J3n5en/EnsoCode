import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../memory/distill';
import { DREAM_STAGE1_SYSTEM_PROMPT, markSessionPendingDream } from './dream';
import { MemoryV2Service } from './service';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'enso-autofix-repro-'): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeService(
  complete: Complete,
  transcriptReader: () => Promise<
    Array<{ role: 'user' | 'assistant'; text: string; entryId?: string }>
  > = async () => []
): MemoryV2Service {
  const dir = makeTempDir();
  return new MemoryV2Service({
    memoryRoot: () => dir,
    sessionsDir: () => path.join(dir, 'sessions'),
    llmResolver: async () => complete,
    transcriptReader,
    onChanged: () => {},
    isAutoDreamEnabled: () => false,
  });
}

function seedDoc(svc: MemoryV2Service, spaceId: string, relPath: string, body: string): void {
  svc.getStore().writeDoc({
    spaceId,
    relPath,
    title: '测试笔记',
    abstract: '测试摘要',
    body,
    source: 'observed',
    allowResurrect: true,
  });
}

describe('AI 自动修复（deep dream 定向空间）失败可见性复现', () => {
  it('复现 1：底层 LLM 传输超时 reject 时，runDreamNow 不应抛出未处理 rejection，而应返回可见失败结果', async () => {
    const svc = makeService(async () => {
      throw new Error('completion timed out');
    });
    seedDoc(
      svc,
      'proj:autofix',
      'decisions/lint-note.md',
      '旧笔记引用了 [[decisions/missing.md]]。'
    );

    const input =
      'runDreamNow({mode:"deep", spaceId:"proj:autofix"})，complete 以 Error("completion timed out") reject';
    const expected = 'resolved ok=false 且 error 含 "completion timed out"（调用方拿到明确失败态）';
    let actual = '';
    let res: Awaited<ReturnType<MemoryV2Service['runDreamNow']>> | null = null;
    try {
      res = await svc.runDreamNow({ mode: 'deep', spaceId: 'proj:autofix' });
      actual = `resolved ok=${res.ok} error=${res.error ?? '(none)'} summary=${res.summary}`;
    } catch (err) {
      actual = `rejected: ${err instanceof Error ? err.message : String(err)}`;
    }
    console.log('[repro-1] 输入:', input);
    console.log('[repro-1] 实际:', actual);
    console.log('[repro-1] 期望:', expected);

    expect(actual).toContain('resolved ok=false');
    expect(res?.error).toContain('completion timed out');
    svc.close();
  });

  it('复现 2：前一次整理仍在运行时，新的 runDreamNow 不复用它的 promise，回执对应本次点击', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let completeCalls = 0;
    const svc = makeService(async () => {
      completeCalls += 1;
      if (completeCalls === 1) {
        await firstGate;
        return JSON.stringify({ action: 'finish', summary: 'finished proj:first' });
      }
      return JSON.stringify({ action: 'finish', summary: 'finished proj:second' });
    });
    seedDoc(svc, 'proj:first', 'decisions/first.md', 'first');
    seedDoc(svc, 'proj:second', 'decisions/second.md', 'second');

    const pFirst = svc.runDreamNow({ mode: 'deep', spaceId: 'proj:first' });
    const pSecond = svc.runDreamNow({ mode: 'deep', spaceId: 'proj:second' });
    releaseFirst();
    const [firstRes, secondRes] = await Promise.all([pFirst, pSecond]);

    const input = 'runDreamNow(deep proj:first) 进行中，再调用 runDreamNow(deep proj:second)';
    const expected =
      'second 拿到本次点击自己的回执：ok=false 且 error 明确提示整理正在进行中，而不是 proj:first 的结果';
    const actual = `second.ok=${secondRes.ok} second.error=${secondRes.error ?? '(none)'} second.summary=${secondRes.summary}`;
    console.log('[repro-2] 输入:', input);
    console.log('[repro-2] 实际:', actual);
    console.log('[repro-2] 期望:', expected);

    expect(firstRes.ok).toBe(true);
    expect(secondRes.ok).toBe(false);
    expect(secondRes.error ?? '').toContain('正在进行中');
    expect(secondRes.summary).not.toContain('proj:first');
    svc.close();
  });

  it('核实第 3 条：显式空间无新信号时仍带 WORKSPACE LINT 核验，LLM 选择 finish 时 stage2Applied=0', async () => {
    const seenUserPrompts: string[] = [];
    const svc = makeService(async (_systemPrompt, userText) => {
      seenUserPrompts.push(userText);
      return JSON.stringify({ action: 'finish', summary: '无需改动' });
    });
    seedDoc(svc, 'proj:lint', 'decisions/lint-note.md', '旧笔记引用了 [[decisions/missing.md]]。');

    const res = await svc.runDreamNow({ mode: 'deep', spaceId: 'proj:lint' });
    const input =
      'runDreamNow({mode:"deep", spaceId:"proj:lint"})，无 pending 会话信号，complete 首次即返回 finish';
    const actual = `ok=${res.ok} stage2Applied=${res.stage2Applied} promptHasLint=${seenUserPrompts[0]?.includes('WORKSPACE LINT')} promptHasBrokenLink=${seenUserPrompts[0]?.includes('decisions/missing.md')}`;
    const expected = 'ok=true, stage2Applied=0, promptHasLint=true, promptHasBrokenLink=true';
    console.log('[核实-3] 输入:', input);
    console.log('[核实-3] 实际:', actual);
    console.log('[核实-3] 期望:', expected);

    expect(res.ok).toBe(true);
    expect(res.stage2Applied).toBe(0);
    expect(seenUserPrompts[0]).toContain('WORKSPACE LINT');
    expect(seenUserPrompts[0]).toContain('decisions/missing.md');
    svc.close();
  });
});

describe('深度整理失败处理的边界行为', () => {
  it('step 中途 LLM 失败：中断前已写入的改动仍归档为可撤回 Diff，且不消费 pending 信号、不推进 last_dream_at', async () => {
    let call = 0;
    const svc = makeService(async () => {
      call += 1;
      if (call === 1) {
        return JSON.stringify({
          actions: [
            {
              action: 'memory_write',
              path: 'decisions/retry-note.md',
              title: '中断前写入',
              body: '中断前已写入的记忆内容。',
            },
          ],
        });
      }
      throw new Error('completion timed out');
    });
    seedDoc(svc, 'proj:partial', 'decisions/existing.md', '已有记忆。');
    svc
      .getStore()
      .db.prepare(
        `INSERT INTO session_cursors
         (session_id, space_id, session_file, stage1_status, rollout_summary, raw_memory, consumed_in_s2, updated_at)
         VALUES ('s-partial', 'proj:partial', '/tmp/partial.jsonl', 'done', '摘要', '- 信号', 0, ?)`
      )
      .run(new Date().toISOString());

    const res = await svc.runDreamNow({ mode: 'deep', spaceId: 'proj:partial' });

    expect(res.ok).toBe(false);
    expect(res.error).toContain('completion timed out');
    expect(res.stage2Applied).toBe(1);
    expect(res.diffId).toBeTruthy();
    expect(res.summary).toContain('中断前已写入 1 处改动');
    expect(svc.getStore().readDoc('proj:partial', 'decisions/retry-note.md')).not.toBeNull();
    const diff = svc
      .getStore()
      .listDiffs(10)
      .find((d) => d.id === res.diffId);
    expect(diff?.operations).toHaveLength(1);
    expect(diff?.summary).toContain('AI 模型调用失败');
    const undo = svc.getStore().undoDiff(res.diffId!);
    expect(undo.ok).toBe(true);
    expect(svc.getStore().readDoc('proj:partial', 'decisions/retry-note.md')).toBeNull();
    const cursor = svc
      .getStore()
      .db.prepare("SELECT consumed_in_s2 FROM session_cursors WHERE session_id = 's-partial'")
      .get() as { consumed_in_s2: number };
    expect(cursor.consumed_in_s2).toBe(0);
    expect(svc.getStore().getMeta('last_dream_at')).toBeNull();
    svc.close();
  });

  it('Stage 1 模型调用失败时 deep 路径返回 ok=false 而不是 reject，且待整理会话保留为 pending', async () => {
    const svc = makeService(
      async (systemPrompt) => {
        if (systemPrompt === DREAM_STAGE1_SYSTEM_PROMPT) {
          throw new Error('completion timed out');
        }
        return JSON.stringify({ action: 'finish', summary: 'should not run' });
      },
      async () => [{ role: 'user', text: '记住：构建一律走 pnpm build', entryId: 'e1' }]
    );
    markSessionPendingDream(svc.getStore(), {
      sessionId: 's-stage1',
      spaceId: 'proj:stage1',
      sessionFile: '/tmp/stage1.jsonl',
      lastEntryId: 'e1',
    });

    const res = await svc.runDreamNow({ mode: 'deep' });

    expect(res.ok).toBe(false);
    expect(res.error).toContain('Stage 1 信号提取失败');
    expect(res.error).toContain('completion timed out');
    expect(res.summary).toContain('AI 模型调用失败');
    const cursor = svc
      .getStore()
      .db.prepare(
        "SELECT stage1_status, consumed_in_s2 FROM session_cursors WHERE session_id = 's-stage1'"
      )
      .get() as { stage1_status: string; consumed_in_s2: number };
    expect(cursor.stage1_status).toBe('pending');
    expect(cursor.consumed_in_s2).toBe(0);
    svc.close();
  });

  it('并发拒绝不影响前一次完成后的后续整理（dreamRunning 正确释放）', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const svc = makeService(async () => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
        return JSON.stringify({ action: 'finish', summary: 'first' });
      }
      return JSON.stringify({ action: 'finish', summary: 'second' });
    });
    seedDoc(svc, 'proj:first', 'decisions/first.md', 'first');
    const pFirst = svc.runDreamNow({ mode: 'deep', spaceId: 'proj:first' });
    const busy = await svc.runDreamNow({ mode: 'deep', spaceId: 'proj:first' });
    expect(busy.ok).toBe(false);
    expect(busy.error).toContain('正在进行中');
    releaseFirst();
    expect((await pFirst).ok).toBe(true);
    expect(calls).toBe(1);
    const after = await svc.runDreamNow({ mode: 'deep', spaceId: 'proj:first' });
    expect(after.ok).toBe(true);
    expect(calls).toBe(2);
    svc.close();
  });
});
