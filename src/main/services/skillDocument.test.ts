import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSkillDocument, resolveSkillFile, SKILL_DOCUMENT_MAX_BYTES } from './skillDocument';

let tmp: string;
let skillDir: string;
let outside: string;
const isWindows = process.platform === 'win32';

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'enso-skill-document-'));
  // 目录名带空格与点号：真实技能目录里很常见（"my skill.v2"）
  skillDir = path.join(tmp, 'my skill.v2');
  outside = path.join(tmp, 'outside');
  mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(skillDir, 'SKILL.md'), '# 技能\n');
  writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), 'echo hi\n');
  writeFileSync(path.join(outside, 'secret.md'), '# secret\n');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const resolved = (rel: unknown) => resolveSkillFile(skillDir, rel);

describe('技能文件白名单', () => {
  it('技能目录内的 SKILL.md 与一层的脚本文件可以通过', () => {
    expect(resolved('SKILL.md')).toEqual({
      ok: true,
      filePath: path.join(skillDir, 'SKILL.md'),
      real: expect.any(String),
    });
    expect(resolved('scripts/run.sh')).toMatchObject({
      ok: true,
      filePath: path.join(skillDir, 'scripts', 'run.sh'),
    });
    // Windows 写法的分隔符同样按相对路径解释
    expect(resolved('scripts\\run.sh')).toMatchObject({ ok: true });
  });

  it.each([
    '../secret.md', // 上一级
    '..\\secret.md', // 上一级的 Windows 写法
    '../../outside/secret.md', // 跨两级
    'scripts/../../outside/secret.md', // 先进子目录再越界
    '/etc/passwd', // POSIX 绝对路径
    'C:\\Windows\\win.ini', // Win32 绝对路径
    '\\\\server\\share\\x.md', // UNC 路径
    'scripts/extra/deep.sh', // 超过一层
    '.', // 当前目录
    './SKILL.md', // 带 . 段
    'scripts', // 目录不是文件
    'missing.md', // 文件不存在
    `SKILL.md\0`, // 含 NUL
    '', // 空字符串
    42, // 不是字符串
    undefined, // 缺参数
  ])('拒绝 %s', (rel) => {
    expect(resolved(rel)).toEqual({ ok: false, error: 'invalid-path' });
  });

  it.skipIf(isWindows)('符号链接指向目录外时拒绝，指向目录内时放行', () => {
    symlinkSync(path.join(outside, 'secret.md'), path.join(skillDir, 'escape.md'));
    expect(resolved('escape.md')).toEqual({ ok: false, error: 'invalid-path' });

    symlinkSync(outside, path.join(skillDir, 'out-link'), 'dir');
    expect(resolved('out-link/secret.md')).toEqual({ ok: false, error: 'invalid-path' });

    symlinkSync(path.join(skillDir, 'scripts', 'run.sh'), path.join(skillDir, 'inside.sh'));
    expect(resolved('inside.sh')).toMatchObject({ ok: true });
  });

  it('技能目录本身不是绝对路径时拒绝', () => {
    expect(resolveSkillFile('relative/dir', 'SKILL.md')).toEqual({
      ok: false,
      error: 'invalid-path',
    });
  });
});

describe('读 SKILL.md', () => {
  it('正文与绝对路径一起返回', () => {
    expect(readSkillDocument(skillDir)).toEqual({
      ok: true,
      filePath: path.join(skillDir, 'SKILL.md'),
      body: '# 技能\n',
    });
  });

  it('空文件不算错误', () => {
    writeFileSync(path.join(skillDir, 'SKILL.md'), '');
    expect(readSkillDocument(skillDir)).toEqual({
      ok: true,
      filePath: path.join(skillDir, 'SKILL.md'),
      body: '',
    });
  });

  it('目录在但 SKILL.md 缺失时返回 missing', () => {
    rmSync(path.join(skillDir, 'SKILL.md'));
    expect(readSkillDocument(skillDir)).toEqual({ ok: false, error: 'missing' });
  });

  it('超过上限时不读内容，返回 too-large', () => {
    writeFileSync(path.join(skillDir, 'SKILL.md'), 'x'.repeat(SKILL_DOCUMENT_MAX_BYTES + 1));
    expect(readSkillDocument(skillDir)).toEqual({ ok: false, error: 'too-large' });
  });

  it('恰好等于上限时仍然可读', () => {
    writeFileSync(path.join(skillDir, 'SKILL.md'), 'y'.repeat(SKILL_DOCUMENT_MAX_BYTES));
    expect(readSkillDocument(skillDir)).toMatchObject({ ok: true });
  });

  it('SKILL.md 是目录时当作缺失', () => {
    rmSync(path.join(skillDir, 'SKILL.md'));
    mkdirSync(path.join(skillDir, 'SKILL.md'));
    expect(readSkillDocument(skillDir)).toEqual({ ok: false, error: 'missing' });
  });

  it.skipIf(isWindows)('技能目录本身是符号链接时照常读取，返回指向链接的路径', () => {
    const linked = path.join(tmp, 'linked-skill');
    symlinkSync(skillDir, linked, 'dir');
    expect(readSkillDocument(linked)).toEqual({
      ok: true,
      filePath: path.join(linked, 'SKILL.md'),
      body: '# 技能\n',
    });
  });

  it.skipIf(isWindows)('SKILL.md 是指向目录外的符号链接时当作缺失，不读外部文件', () => {
    rmSync(path.join(skillDir, 'SKILL.md'));
    symlinkSync(path.join(outside, 'secret.md'), path.join(skillDir, 'SKILL.md'));
    expect(readSkillDocument(skillDir)).toEqual({ ok: false, error: 'missing' });
  });
});
