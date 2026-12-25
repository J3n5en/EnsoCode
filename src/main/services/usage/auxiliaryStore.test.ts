import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auxiliaryUsagePath, loadAuxiliaryUsage, recordTextCompletedUsage } from './auxiliaryStore';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSessionDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-aux-usage-'));
  dirs.push(root);
  const sessionDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionDir, { recursive: true });
  return sessionDir;
}

describe('auxiliaryStore', () => {
  it('写入并按 id 去重读取辅助模型用量，同时忽略全零和损坏行', async () => {
    const sessionDir = makeSessionDir();

    const first = await recordTextCompletedUsage(sessionDir, {
      id: 'aux:req-1',
      ts: 1_700_000_000_000,
      model: 'gpt-4o-mini',
      provider: 'openai',
      purpose: 'memory-distill',
      usage: { input: 200, output: 80 },
    });
    expect(first?.purpose).toBe('memory-distill');

    // 同 id 重复写入时只保留首条
    await recordTextCompletedUsage(sessionDir, {
      id: 'aux:req-1',
      ts: 1_700_000_000_001,
      model: 'gpt-4o-mini',
      provider: 'openai',
      purpose: 'memory-distill',
      usage: { input: 999, output: 999 },
    });

    // 全零消耗不写盘
    const zero = await recordTextCompletedUsage(sessionDir, {
      id: 'aux:zero',
      model: 'gpt-4o-mini',
      purpose: 'probe',
      usage: { input: 0, output: 0 },
    });
    expect(zero).toBeNull();

    // 夹杂坏行也容错跳过
    fs.appendFileSync(auxiliaryUsagePath(sessionDir), '{corrupt json\n', 'utf8');

    const loaded = await loadAuxiliaryUsage(sessionDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      id: 'aux:req-1',
      model: 'gpt-4o-mini',
      purpose: 'memory-distill',
      input: 200,
      output: 80,
    });
  });

  it('文件不存在时返回空数组', async () => {
    const sessionDir = makeSessionDir();
    expect(await loadAuxiliaryUsage(sessionDir)).toEqual([]);
  });
});
