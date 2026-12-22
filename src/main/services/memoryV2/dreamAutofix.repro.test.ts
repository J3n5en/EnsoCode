import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../memory/distill';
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

function makeService(complete: Complete): MemoryV2Service {
  const dir = makeTempDir();
  return new MemoryV2Service({
    memoryRoot: () => dir,
    sessionsDir: () => path.join(dir, 'sessions'),
    llmResolver: async () => complete,
    transcriptReader: async () => [],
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
