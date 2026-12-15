import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const ROOT = path.resolve(SRC, '..');

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);

function stemOf(name: string): string {
  return name.slice(0, -path.extname(name).length);
}

function caseOnlyNameCollisions(dir: string): string[] {
  const offenders: string[] = [];
  const names: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      offenders.push(...caseOnlyNameCollisions(full));
      continue;
    }
    if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) names.push(entry.name);
  }
  for (const name of names) {
    const stem = stemOf(name);
    const folded = stem.toLowerCase();
    const clashes = names.some((other) => {
      if (other === name) return false;
      const otherStem = stemOf(other);
      return otherStem !== stem && otherStem.toLowerCase() === folded;
    });
    if (!clashes) continue;
    offenders.push(path.relative(ROOT, path.join(dir, name)).replaceAll('\\', '/'));
  }
  return offenders;
}

describe('模块文件名', () => {
  // 大小写不敏感的 macOS/Windows 会把 `./Foo` 先解析成 `foo.ts` 而不是 `Foo.tsx`；Linux CI 看不到。
  it('同目录源文件去掉扩展名后不能只差大小写', () => {
    expect(caseOnlyNameCollisions(SRC).sort()).toEqual([]);
  });
});
