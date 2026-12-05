import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROJECTED_FILE_TEXT_LIMIT } from '@shared/types/fileChanges';
import { afterEach, describe, expect, it } from 'vitest';
import { executeApplyPatch } from './index';

const patch = (...body: string[]) => ({
  input: ['*** Begin Patch', ...body, '*** End Patch'].join('\n'),
});

function wide(marker: string): string {
  const row = `const keep = "${'x'.repeat(40)}";\n`;
  const text = `${row.repeat(400)}const value = "${marker}";\n${row.repeat(400)}`;
  if (text.length <= PROJECTED_FILE_TEXT_LIMIT)
    throw new Error('fixture is under the truncation limit');
  return text;
}

describe('单次 apply_patch 的 hunks 预算', () => {
  let cwd = '';

  afterEach(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  it('预算耗尽后的截断变更不带 hunks', async () => {
    cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'enso-hunk-budget-')));
    const files = ['a.ts', 'b.ts', 'c.ts'];
    await Promise.all(files.map((name) => writeFile(path.join(cwd, name), wide('old'))));
    let index = 0;
    const times = [0, 0, 250, 250];
    const now = () => times[Math.min(index++, times.length - 1)] ?? 250;
    const outcome = await executeApplyPatch(
      cwd,
      patch(
        ...files.flatMap((name) => [
          `*** Update File: ${name}`,
          '@@',
          '-const value = "old";',
          `+const value = "${name}";`,
        ])
      ),
      { now }
    );
    expect(outcome.details.status).toBe('success');
    const changes = outcome.details.fileChanges;
    expect(changes.map((change) => change.path)).toEqual(files);
    expect(
      changes[0]?.hunks?.some((hunk) => hunk.lines.some((line) => line.includes('a.ts')))
    ).toBe(true);
    expect(changes[1]?.hunks).toBeUndefined();
    expect(changes[2]?.hunks).toBeUndefined();
  });
});
