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
    writeFileSync(path.join(root, ':(x'), '');
    writeFileSync(path.join(root, 'literal.txt'), '');
    const ignored = await findGitIgnoredNames(root, [':(x', 'literal.txt']);
    expect([...ignored].sort()).toEqual([':(x', 'literal.txt']);
  });

  it('支持空格、中文、换行文件名、已跟踪文件、被忽略父目录与嵌套仓库，且拒绝含 NUL 注入', async () => {
    writeFileSync(
      path.join(root, '.gitignore'),
      `${readIgnore()}\nspace file.txt\n中文文件.txt\n*.log\n`
    );
    writeFileSync(path.join(root, 'space file.txt'), '');
    writeFileSync(path.join(root, '中文文件.txt'), '');
    writeFileSync(path.join(root, 'line1\nline2.log'), '');
    writeFileSync(path.join(root, 'tracked.log'), '');
    git('add', '-f', 'tracked.log');
    writeFileSync(path.join(root, 'ignored-dir', 'inside.txt'), '');
    mkdirSync(path.join(root, 'nested-repo'));
    spawnSync('git', ['init', '-q'], { cwd: path.join(root, 'nested-repo') });
    writeFileSync(path.join(root, 'nested-repo', '.gitignore'), 'secret.tmp\n');
    writeFileSync(path.join(root, 'nested-repo', 'secret.tmp'), '');
    writeFileSync(path.join(root, 'nested-repo', 'public.txt'), '');

    const rootIgnored = await findGitIgnoredNames(root, [
      'space file.txt',
      '中文文件.txt',
      'line1\nline2.log',
      'tracked.log',
      'safe.txt\0ignored.txt',
    ]);
    expect([...rootIgnored].sort()).toEqual(['line1\nline2.log', 'space file.txt', '中文文件.txt']);

    expect([
      ...(await findGitIgnoredNames(path.join(root, 'ignored-dir'), ['inside.txt'])),
    ]).toEqual(['inside.txt']);
    expect([
      ...(await findGitIgnoredNames(path.join(root, 'nested-repo'), ['secret.tmp', 'public.txt'])),
    ]).toEqual(['secret.tmp']);
  });
});

function readIgnore() {
  return spawnSync('cat', [path.join(root, '.gitignore')], { encoding: 'utf8' }).stdout;
}
