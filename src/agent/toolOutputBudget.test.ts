import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARTIFACT_URI_SCHEME,
  parseArtifactUri,
  ToolOutputBudget,
  withToolOutputBudget,
} from './toolOutputBudget';

function textTool(name: string, text: string, details: unknown = { kept: true }): ToolDefinition {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: 'object', properties: {} } as ToolDefinition['parameters'],
    async execute() {
      return { content: [{ type: 'text' as const, text }], details };
    },
  };
}

describe('ToolOutputBudget', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function budget(maxInlineBytes = 32): ToolOutputBudget {
    const root = mkdtempSync(path.join(tmpdir(), 'enso-budget-'));
    dirs.push(root);
    mkdirSync(root, { recursive: true });
    return new ToolOutputBudget({ rootDir: root, maxInlineBytes });
  }

  it('短结果原样返回', async () => {
    const store = budget(64);
    const wrapped = withToolOutputBudget(textTool('grep', 'short'), store);
    const result = await wrapped.execute(
      'c1',
      { pattern: 'x' },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.content).toEqual([{ type: 'text', text: 'short' }]);
    expect(result.details).toEqual({ kept: true });
  });

  it('超长结果外置为 artifact，receipt 可经 read 回取', async () => {
    const store = budget(16);
    const body = 'abcdefghij'.repeat(8);
    const wrapped = withToolOutputBudget(textTool('grep', body), store);
    const result = await wrapped.execute(
      'call-1',
      { pattern: 'TODO', path: 'src' },
      undefined,
      undefined,
      undefined as never
    );
    const text = result.content[0];
    expect(text?.type).toBe('text');
    if (text?.type !== 'text') throw new Error('expected text');
    expect(text.text).toContain('[Tool output externalized');
    expect(text.text).toContain('grep');
    expect(text.text).toContain('TODO');
    expect(text.text).not.toContain(body);
    const uri = parseArtifactUri(text.text.match(/enso-artifact:\/\/[^\s]+/)?.[0] ?? '');
    expect(uri).toBeTruthy();
    const details = result.details as { externalized?: boolean; reference?: string };
    expect(details.externalized).toBe(true);
    expect(details.reference).toContain(ARTIFACT_URI_SCHEME);

    const recovered = store.read(details.reference ?? '');
    expect(recovered).toBe(body);
    expect(readFileSync(path.join(store.rootDir, 'call-1.txt'), 'utf8')).toBe(body);
  });

  it('read 工具不外置，但能按 uri 取回 artifact', async () => {
    const store = budget(64);
    store.write('call-9', 'abcdefghijklmnop');
    const reader = withToolOutputBudget(textTool('read', 'file-body'), store);
    const file = await reader.execute(
      'r1',
      { path: '/tmp/x.ts' },
      undefined,
      undefined,
      undefined as never
    );
    expect(file.content).toEqual([{ type: 'text', text: 'file-body' }]);
    const hit = await reader.execute(
      'r2',
      { path: `${ARTIFACT_URI_SCHEME}call-9` },
      undefined,
      undefined,
      undefined as never
    );
    expect(hit.content).toEqual([{ type: 'text', text: 'abcdefghijklmnop' }]);
  });

  it('自带分页的 web_fetch 不外置：整页留在上下文，续页提示不被藏进 artifact', async () => {
    const store = budget(16);
    const page = `${'x'.repeat(64)}\n[Call web_fetch again with offset=64 to continue.]`;
    const wrapped = withToolOutputBudget(textTool('web_fetch', page), store);
    const result = await wrapped.execute(
      'w1',
      { url: 'https://example.com' },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.content).toEqual([{ type: 'text', text: page }]);
    const huge = withToolOutputBudget(textTool('web_fetch', '字'.repeat(30_000)), store);
    const big = await huge.execute(
      'w2',
      { url: 'https://example.com' },
      undefined,
      undefined,
      undefined as never
    );
    expect((big.details as { externalized?: boolean }).externalized).toBe(true);
  });

  it('receipt 指引 read/grep 可直接使用 artifact uri，而不是 bash', async () => {
    const store = budget(16);
    const wrapped = withToolOutputBudget(textTool('mcp__demo__tool', 'x'.repeat(64)), store);
    const result = await wrapped.execute(
      'call-2',
      { command: 'echo' },
      undefined,
      undefined,
      undefined as never
    );
    const part = result.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text).toContain(`grep(path="${ARTIFACT_URI_SCHEME}call-2"`);
    expect(part.text).toContain(`read(path="${ARTIFACT_URI_SCHEME}call-2"`);
    expect(part.text).toMatch(/not.*bash/i);
  });

  // bash 是流式长输出：整段换成回执会逼模型用 `| tail` / `> log 2>&1` 在源头截流，
  // 而那些管道会掐死 UI 与任务日志的增量流。这里断言它拿到的是头尾摘录 + 全文兜底。
  it('bash 超限输出保留头尾摘录，而不是整段回执', async () => {
    const store = budget(1024);
    const body = [
      'prepared workspace',
      ...Array.from({ length: 4000 }, (_, i) => `plain run line ${i}`),
      'ERROR: 3 tests failed',
    ].join('\n');
    const wrapped = withToolOutputBudget(textTool('bash', body), store);
    const result = await wrapped.execute(
      'call-9',
      { command: 'pnpm test' },
      undefined,
      undefined,
      undefined as never
    );
    const part = result.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text).toContain('prepared workspace');
    expect(part.text).toContain('ERROR: 3 tests failed');
    expect(part.text).toContain('bytes omitted');
    expect(part.text).toContain(`grep(path="${ARTIFACT_URI_SCHEME}call-9"`);
    expect(part.text).toMatch(/not.*bash/i);
    expect(part.text).not.toContain('[Tool output externalized');
    expect(part.text).not.toContain('plain run line 2000');
    const details = result.details as { excerpted?: boolean; reference?: string };
    expect(details.excerpted).toBe(true);
    expect(store.read(details.reference ?? '')).toBe(body);
  });

  // pi 超限时只保留尾部，正文开头已是原输出的中段；再切「头」就是把中段当开头给模型看
  it('pi 已截断时不给假头，预算全给尾巴', async () => {
    const store = budget(1024);
    const body = [
      'HEAD_MARKER prepared workspace',
      ...Array.from({ length: 4000 }, (_, i) => `plain run line ${i}`),
      'ERROR: 3 tests failed',
    ].join('\n');
    const wrapped = withToolOutputBudget(
      textTool('bash', body, { truncation: { truncated: true, totalLines: 9000 } }),
      store
    );
    const result = await wrapped.execute(
      'call-11',
      { command: 'pnpm test' },
      undefined,
      undefined,
      undefined as never
    );
    const part = result.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text).not.toContain('HEAD_MARKER');
    expect(part.text.startsWith('… [')).toBe(true);
    expect(part.text).toContain('ERROR: 3 tests failed');
    expect(part.text).toContain('bytes omitted');
    expect((result.details as { excerpted?: boolean }).excerpted).toBe(true);
  });

  it('pi 未截断时保留真头', async () => {
    const store = budget(1024);
    const body = [
      'HEAD_MARKER prepared workspace',
      ...Array.from({ length: 4000 }, (_, i) => `plain run line ${i}`),
      'ERROR: 3 tests failed',
    ].join('\n');
    const wrapped = withToolOutputBudget(
      textTool('bash', body, { truncation: { truncated: false } }),
      store
    );
    const result = await wrapped.execute(
      'call-12',
      { command: 'pnpm build' },
      undefined,
      undefined,
      undefined as never
    );
    const part = result.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text).toContain('HEAD_MARKER');
    expect(part.text).toContain('ERROR: 3 tests failed');
  });

  it('bash 输出超字节预算但摘录装得下时不落盘', async () => {
    const store = budget(16);
    const body = 'abcdefghij'.repeat(8);
    const wrapped = withToolOutputBudget(textTool('bash', body), store);
    const result = await wrapped.execute(
      'call-10',
      { command: 'echo' },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.content).toEqual([{ type: 'text', text: body }]);
    expect(result.details).toEqual({ kept: true });
  });

  it('read artifact 遵守 offset/limit 并提示续读位置', async () => {
    const store = budget(1024);
    const uri = store.write('call-3', ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n'));
    const reader = withToolOutputBudget(textTool('read', 'file-body'), store);
    const hit = await reader.execute(
      'r3',
      { path: uri, offset: 2, limit: 2 },
      undefined,
      undefined,
      undefined as never
    );
    const part = hit.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text.startsWith('l2\nl3')).toBe(true);
    expect(part.text).not.toContain('l1');
    expect(part.text).not.toContain('l4');
    expect(part.text).toContain('offset=4');
  });

  it('read artifact 单次输出受字节预算约束', async () => {
    const store = budget(64);
    const uri = store.write('call-4', Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n'));
    const reader = withToolOutputBudget(textTool('read', 'file-body'), store);
    const hit = await reader.execute('r4', { path: uri }, undefined, undefined, undefined as never);
    const part = hit.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text).toContain('line-0');
    expect(part.text).not.toContain('line-49');
    expect(part.text).toMatch(/offset=\d+/);
  });

  it('grep 可按 uri 搜索 artifact，并返回行号', async () => {
    const store = budget(1024);
    const uri = store.write('call-5', ['alpha', 'Beta one', 'gamma', 'beta two'].join('\n'));
    const inner = textTool('grep', 'should-not-run');
    const grep = withToolOutputBudget(inner, store);
    const hit = await grep.execute(
      'g1',
      { path: uri, pattern: 'beta', ignoreCase: true },
      undefined,
      undefined,
      undefined as never
    );
    const part = hit.content[0];
    if (part?.type !== 'text') throw new Error('expected text');
    expect(part.text).toContain('2: Beta one');
    expect(part.text).toContain('4: beta two');
    expect(part.text).not.toContain('alpha');
    expect(part.text).not.toContain('should-not-run');
  });

  it('grep 未知 artifact 报错', async () => {
    const store = budget(1024);
    const grep = withToolOutputBudget(textTool('grep', 'x'), store);
    await expect(
      grep.execute(
        'g2',
        { path: `${ARTIFACT_URI_SCHEME}missing`, pattern: 'x' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/unknown artifact/);
  });

  // 安全边界：artifact uri 由模型传入，`..` / 路径分隔符不能把读取带出 rootDir
  it('artifact uri 里带路径穿越时不读 rootDir 之外的文件', async () => {
    const store = budget(1024);
    const outside = mkdtempSync(path.join(tmpdir(), 'enso-budget-outside-'));
    dirs.push(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET', 'utf8');
    const rel = path.relative(store.rootDir, path.join(outside, 'secret'));
    expect(store.read(`${ARTIFACT_URI_SCHEME}${rel}`)).toBeUndefined();
    expect(store.read(`${ARTIFACT_URI_SCHEME}${path.join(outside, 'secret')}`)).toBeUndefined();
    const read = withToolOutputBudget(textTool('read', 'x'), store);
    await expect(
      read.execute(
        'r9',
        { path: `${ARTIFACT_URI_SCHEME}${rel}` },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/unknown artifact/);
  });

  it('落盘失败时退回 head/tail 预览', async () => {
    const blocker = path.join(tmpdir(), `enso-budget-file-${process.pid}`);
    writeFileSync(blocker, 'not-a-dir');
    dirs.push(blocker);
    const store = new ToolOutputBudget({ rootDir: blocker, maxInlineBytes: 8 });
    const wrapped = withToolOutputBudget(textTool('bash', '0123456789abcdef'.repeat(700)), store);
    const result = await wrapped.execute(
      'c1',
      { command: 'x' },
      undefined,
      undefined,
      undefined as never
    );
    const text = result.content[0];
    expect(text?.type).toBe('text');
    if (text?.type !== 'text') throw new Error('expected text');
    expect(text.text).toMatch(/truncated/i);
    expect(text.text).toContain('0123');
    expect((result.details as { fallback?: boolean }).fallback).toBe(true);
  });

  it('拦截 enso-task-log://<taskId> 供 read/grep 流式查日志，拒绝未知或越权日志', async () => {
    const logDir = mkdtempSync(path.join(tmpdir(), 'enso-budget-tasklog-'));
    dirs.push(logDir);
    const logFile = path.join(logDir, 'task-7-ok.log');
    writeFileSync(logFile, 'alpha\n10%\rERROR: boom\nomega\n', 'utf8');
    const store = new ToolOutputBudget({
      rootDir: logDir,
      maxInlineBytes: 1024,
      resolveTaskLog: (taskId) =>
        taskId === 'task-7-ok'
          ? { ok: true, path: logFile }
          : taskId === 'task-8-legacy'
            ? { ok: false, error: 'task log task-8-legacy has no owner record' }
            : { ok: false, error: `unknown task log: enso-task-log://${taskId}` },
    });
    const read = withToolOutputBudget(textTool('read', 'fallback'), store);
    const grep = withToolOutputBudget(textTool('grep', 'fallback'), store);

    const readRes = await read.execute(
      'r1',
      { path: 'enso-task-log://task-7-ok', offset: 2, limit: 1 },
      undefined,
      undefined,
      undefined as never
    );
    expect(readRes.content[0]?.type === 'text' ? readRes.content[0].text : '').toContain(
      'ERROR: boom'
    );

    const grepRes = await grep.execute(
      'g1',
      { path: 'enso-task-log://task-7-ok', pattern: 'boom', context: 1 },
      undefined,
      undefined,
      undefined as never
    );
    expect(grepRes.content[0]?.type === 'text' ? grepRes.content[0].text : '').toBe(
      '1- alpha\n2: ERROR: boom\n3- omega'
    );

    await expect(
      read.execute(
        'r2',
        { path: 'enso-task-log://task-9-other' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/unknown task log/);

    await expect(
      grep.execute(
        'g2',
        { path: 'enso-task-log://task-8-legacy', pattern: 'x' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/no owner record/);
  });
});
