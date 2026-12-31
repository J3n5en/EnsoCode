import { describe, expect, it } from 'vitest';
import type { CompactFacts } from './extract';
import {
  assembleFallback,
  assemblePrompt,
  chunkSummaryPrompt,
  compactSummaryPrompt,
  PREVIOUS_SUMMARY_MAX_CHARS,
  patchCompactSummary,
  SUMMARY_SECTIONS,
  truncatePreviousSummary,
} from './summarize';

const facts = (partial: Partial<CompactFacts> = {}): CompactFacts => ({
  goal: '',
  constraints: [],
  errors: [],
  files: [],
  readFiles: [],
  modifiedFiles: [],
  completedTodos: [],
  activeTodos: [],
  openLoops: [],
  ...partial,
});

describe('compact summary prompts', () => {
  it('单趟、分块与合并提示都声明自动通知不是用户意图', () => {
    for (const prompt of [
      compactSummaryPrompt(facts(), 'T'),
      chunkSummaryPrompt(facts(), 'C', 0, 1),
      assemblePrompt(facts(), ['C']),
    ]) {
      expect(prompt).toContain('agent-notification');
      expect(prompt).toContain('not user requests, constraints, or approvals');
    }
  });

  it('单趟提示包含续写摘要、进度模板和对话', () => {
    const prompt = compactSummaryPrompt(facts(), 'TRANSCRIPT', 'PREV');
    for (const text of [
      'PREVIOUS SUMMARY',
      'PREV',
      '### Done',
      '### In Progress',
      '### Blocked',
      '<conversation>',
      'TRANSCRIPT',
    ])
      expect(prompt).toContain(text);
    expect(compactSummaryPrompt(facts(), 'TRANSCRIPT')).not.toContain('PREVIOUS SUMMARY');
  });
  it('把过长的上次摘要截到一万二千字符', () => {
    const prompt = compactSummaryPrompt(facts(), 'TRANSCRIPT', `${'a'.repeat(12_400)}ZZTAIL`);
    expect(prompt).toContain('a'.repeat(100));
    expect(prompt).not.toContain('ZZTAIL');
  });
  it('分块提示包含块序号和正文', () => {
    const prompt = chunkSummaryPrompt(facts(), 'CHUNKTEXT', 1, 3);
    expect(prompt).toContain('CHUNK 2/3');
    expect(prompt).toContain('CHUNKTEXT');
  });
  it('组装提示包含不可变事实、所有块和旧摘要', () => {
    const chunks = ['### CHUNK 1/2: a', '### CHUNK 2/2: b'];
    const prompt = assemblePrompt(facts({ modifiedFiles: ['src/m.ts'] }), chunks, 'PREV');
    for (const text of ['IMMUTABLE', 'src/m.ts', ...chunks, 'PREV']) expect(prompt).toContain(text);
  });
  it('组装失败时确定性保留目标、进度和块摘要', () => {
    const result = assembleFallback(facts({ goal: 'ship', completedTodos: ['done-x'] }), [
      'chunk-a',
    ]);
    for (const text of ['## Goal', 'ship', '## Progress', 'done-x', 'chunk-a'])
      expect(result).toContain(text);
  });
  it('摘要只保留当前事实、决策、约束与验证锚点；下一步交给 working state，兜底不写死 Next Steps', () => {
    for (const prompt of [
      compactSummaryPrompt(facts(), 'T'),
      assemblePrompt(facts(), ['c']),
      chunkSummaryPrompt(facts(), 'C', 0, 2),
    ]) {
      expect(prompt).toContain('working state sidecar');
      expect(prompt).toContain('do not write new next steps');
      expect(prompt).toContain('drop stale next-step lists');
      expect(prompt).toContain('verification progress');
      expect(prompt).toContain('recall anchors');
    }
    const merged = compactSummaryPrompt(facts(), 'T', '## Next Steps\n1. stale step');
    expect(merged).toContain('drop old Next Steps lists');

    const fallback = assembleFallback(
      facts({ goal: 'ship', activeTodos: ['finish verification'], openLoops: ['blocked on ci'] }),
      []
    );
    expect(fallback).toContain('## Active Work');
    expect(fallback).toContain('finish verification');
    expect(fallback).not.toContain('## Next Steps');
  });
  it('补齐修改文件和已完成进度且不重复已有段落', () => {
    const f = facts({ modifiedFiles: ['src/m.ts'], completedTodos: ['done-x'] });
    const patched = patchCompactSummary('## Goal\nship', f);
    for (const text of ['## Files Modified', 'src/m.ts', '## Progress', '### Done', '- [x] done-x'])
      expect(patched).toContain(text);
    const complete = patchCompactSummary(
      '## Goal\nx\n## Progress\n### Done\n- [x] y\n## Files Modified\n- src/m.ts',
      f
    );
    expect(complete.match(/## Files Modified/g)).toHaveLength(1);
  });
  it('导出固定的进度与下一步摘要段', () => {
    expect(SUMMARY_SECTIONS).toEqual(expect.arrayContaining(['## Progress', '## Next Steps']));
  });
  it('摘要为续作而写：保留最新请求、审批边界、用户纠正与未答问题，区分用户决定与助手提议', () => {
    expect(SUMMARY_SECTIONS).toContain('## User Context');
    for (const prompt of [compactSummaryPrompt(facts(), 'T'), assemblePrompt(facts(), ['c'])]) {
      for (const text of [
        '## User Context',
        'Latest request',
        'Approvals',
        'Corrections',
        'Unanswered questions',
        'user decisions from assistant proposals',
        'not a chronological log',
      ])
        expect(prompt).toContain(text);
    }
    expect(chunkSummaryPrompt(facts(), 'C', 0, 2)).toContain('**User**');
  });
  it('失败组装嵌入旧摘要而不重复顶层目标段', () => {
    const result = assembleFallback(
      facts({ goal: 'ship' }),
      ['c'],
      '## Goal\nold\n## Progress\n### Done\n- [x] y'
    );
    expect(result.match(/^## Goal/gm)).toHaveLength(1);
    expect(result).toContain('old');
  });

  it('回归测试：旧摘要超过 12000 字符时按段落保留 Active Work / Next Steps / Constraints / Critical Context（旧 slice(0,12000) 会丢弃）', () => {
    const oldHistory = `## Progress\n### Done\n${Array.from({ length: 260 }, (_, i) => `- [x] historical step ${i}: ${'x'.repeat(42)}`).join('\n')}`;
    const longPrevious = [
      '## Goal\nComplete compaction overhaul',
      oldHistory,
      '## Active Work\n- Finish compactGate hysteresis verification',
      '## Constraints & Preferences\n- MUST NOT push to remote repository',
      '## Next Steps\n1. Run pnpm test:changed and inspect diff',
      '## Critical Context\n- Branch feat/compaction-overhaul, error code E_COMPACT_LOOP, port 5173',
    ].join('\n\n');

    // 验证该夹具确实在旧的 slice(0, 12000) 行为下会丢失末尾关键段
    expect(longPrevious.length).toBeGreaterThan(PREVIOUS_SUMMARY_MAX_CHARS);
    const naiveHeadSlice = longPrevious.slice(0, PREVIOUS_SUMMARY_MAX_CHARS);
    expect(naiveHeadSlice).not.toContain('Finish compactGate hysteresis verification');
    expect(naiveHeadSlice).not.toContain('Run pnpm test:changed and inspect diff');
    expect(naiveHeadSlice).not.toContain('E_COMPACT_LOOP');

    // 修复后的段落感知截断必须严守长度上限，同时完整保留全部高优先级段
    const truncated = truncatePreviousSummary(longPrevious, PREVIOUS_SUMMARY_MAX_CHARS);
    expect(truncated.length).toBeLessThanOrEqual(PREVIOUS_SUMMARY_MAX_CHARS);
    for (const preserved of [
      'Complete compaction overhaul',
      'Finish compactGate hysteresis verification',
      'MUST NOT push to remote repository',
      'Run pnpm test:changed and inspect diff',
      'E_COMPACT_LOOP',
    ]) {
      expect(truncated).toContain(preserved);
      expect(compactSummaryPrompt(facts(), 'T', longPrevious)).toContain(preserved);
      expect(assemblePrompt(facts(), ['c'], longPrevious)).toContain(preserved);
      expect(assembleFallback(facts(), [], longPrevious)).toContain(preserved);
    }
  });

  it('SUMMARY_SECTIONS 与提示模板将 Active Work / Next Steps 排在 Progress 与历史文件列表之前', () => {
    const idxActive = SUMMARY_SECTIONS.indexOf('## Active Work');
    const idxNext = SUMMARY_SECTIONS.indexOf('## Next Steps');
    const idxProgress = SUMMARY_SECTIONS.indexOf('## Progress');
    const idxFilesRead = SUMMARY_SECTIONS.indexOf('## Files Read');
    expect(idxActive).toBeGreaterThan(0);
    expect(idxNext).toBeGreaterThan(idxActive);
    expect(idxNext).toBeLessThan(idxProgress);
    expect(idxProgress).toBeLessThan(idxFilesRead);
  });

  it('patchCompactSummary 通过缺口审计补回已有 Constraints 段中漏掉的规则与标识符', () => {
    const f = facts({
      constraints: ['MUST keep dark mode', 'NEVER push to remote'],
      identifiers: ['feat/compaction-overhaul', 'ECONNREFUSED'],
    });
    const drafted = '## Goal\nship\n## Constraints & Preferences\n- MUST keep dark mode';
    const patched = patchCompactSummary(drafted, f, [], {
      sourceText:
        'MUST keep dark mode. NEVER push to remote. branch feat/compaction-overhaul hit ECONNREFUSED.',
    });
    expect(patched).toContain('## Verified Omissions');
    expect(patched).toContain('NEVER push to remote');
    expect(patched).toContain('feat/compaction-overhaul');
    expect(patched).toContain('ECONNREFUSED');
  });
});
