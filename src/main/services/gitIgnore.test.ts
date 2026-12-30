import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findGitIgnoredNames } from './gitIgnore';

let root = '';

function git(...args: string[]) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout;
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'enso-gitignore-'));
  git('init', '-q');
  writeFileSync(
    path.join(root, '.gitignore'),
    'ignored.txt\nignored-dir/\n*.log\n!keep.log\nsub-only/*.tmp\n'
  );
  writeFileSync(path.join(root, 'ignored.txt'), '');
  writeFileSync(path.join(root, 'kept.txt'), '');
  writeFileSync(path.join(root, 'keep.log'), '');
  writeFileSync(path.join(root, 'drop.log'), '');
  mkdirSync(path.join(root, 'ignored-dir'));
  mkdirSync(path.join(root, 'normal-dir'));
  mkdirSync(path.join(root, 'sub'));
  writeFileSync(path.join(root, 'sub', 'nested.tmp'), '');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('findGitIgnoredNames', () => {
  it('只标出当前目录里被 .gitignore 忽略的条目，支持否定规则和目录规则', async () => {
    const ignored = await findGitIgnoredNames(root, [
      '.gitignore',
      'ignored.txt',
      'kept.txt',
      'keep.log',
      'drop.log',
      'ignored-dir',
      'normal-dir',
    ]);
    expect([...ignored].sort()).toEqual(['drop.log', 'ignored-dir', 'ignored.txt']);
  });

  it('在子目录列目录时仍按仓库规则判断', async () => {
    writeFileSync(path.join(root, '.gitignore'), `${readIgnore()}\n*.tmp\n`);
    const ignored = await findGitIgnoredNames(path.join(root, 'sub'), ['nested.tmp']);
    expect([...ignored]).toEqual(['nested.tmp']);
  });

  it('非 Git 目录或空列表返回空集合，不抛错', async () => {
    const plain = mkdtempSync(path.join(os.tmpdir(), 'enso-plain-'));
    try {
      writeFileSync(path.join(plain, '.gitignore'), 'ignored.txt\n');
      expect(await findGitIgnoredNames(plain, ['ignored.txt'])).toEqual(new Set());
      expect(await findGitIgnoredNames(root, [])).toEqual(new Set());
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('文件名带 pathspec 特殊字符也不会被误解析', async () => {
    writeFileSync(path.join(root, '.gitignore'), ':(x\nliteral.txt\n');
    writeFileSync(path.join(root, 'literal.txt'), '');
    const ignored = await findGitIgnoredNames(root, ['literal.txt']);
    expect([...ignored]).toEqual(['literal.txt']);
  });
});

function readIgnore() {
  return spawnSync('cat', [path.join(root, '.gitignore')], { encoding: 'utf8' }).stdout;
}
