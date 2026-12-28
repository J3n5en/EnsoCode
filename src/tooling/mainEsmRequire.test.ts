import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const MAIN = path.join(SRC, 'main');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('ESM main require bindings', () => {
  it('never calls bare require without createRequire(import.meta.url)', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(MAIN)) {
      const source = readFileSync(file, 'utf8');
      const bareRequire = /(?<![.\w])require(?:\.resolve)?\s*\(/.exec(source);
      if (!bareRequire) continue;
      if (/\b(?:const|let|var)\s+require\s*=\s*createRequire\(import\.meta\.url\)/.test(source)) {
        continue;
      }
      const line = source.slice(0, bareRequire.index).split('\n').length;
      offenders.push(`${path.relative(SRC, file)}:${line}`);
    }
    expect(offenders).toEqual([]);
  });
});
