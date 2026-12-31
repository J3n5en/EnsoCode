import { describe, expect, it } from 'vitest';
import {
  buildWincArgs,
  normalizeWincExecutablePath,
  parseWincExecutablePath,
  WINC_EXECUTABLE_DEFAULT,
} from './winc';

describe('Winc 可执行文件路径配置', () => {
  it('默认裸命令名与绝对路径都合法，支持路径中的空格', () => {
    expect(parseWincExecutablePath('winc')).toBe('winc');
    expect(parseWincExecutablePath('winc.exe')).toBe('winc.exe');
    expect(parseWincExecutablePath('  /Applications/Winc.app/Contents/MacOS/winc  ')).toBe(
      '/Applications/Winc.app/Contents/MacOS/winc'
    );
    expect(parseWincExecutablePath('C:\\Program Files\\Winc\\winc.exe')).toBe(
      'C:\\Program Files\\Winc\\winc.exe'
    );
    expect(parseWincExecutablePath('\\\\server\\share\\Winc Tools\\winc.exe')).toBe(
      '\\\\server\\share\\Winc Tools\\winc.exe'
    );
  });

  it.each([
    '',
    '   ',
    'winc --wait',
    'winc -a',
    '.',
    '..',
    '-v',
    '--wait',
    './winc',
    'tools/winc',
    'C:\\Tools\\..\\winc.exe',
    '/usr/bin/../winc',
    'winc;rm -rf /',
    '"C:\\Winc\\winc.exe"',
    'win\nc',
  ])('拒绝带参数、相对路径或非法字符的配置 %j', (value) => {
    expect(parseWincExecutablePath(value)).toBeNull();
    expect(normalizeWincExecutablePath(value)).toBe(WINC_EXECUTABLE_DEFAULT);
  });
});

describe('buildWincArgs', () => {
  it('目录只传路径，含空格的路径保持单个参数', () => {
    expect(buildWincArgs('/repo')).toEqual(['/repo']);
    expect(buildWincArgs('/repo/my project')).toEqual(['/repo/my project']);
    expect(buildWincArgs('C:\\repo\\my project')).toEqual(['C:\\repo\\my project']);
  });

  it('文件带行列拼成 path:line:column，只有行号时拼 path:line', () => {
    expect(buildWincArgs('/repo/my file.ts', { line: 12, column: 5 })).toEqual([
      '/repo/my file.ts:12:5',
    ]);
    expect(buildWincArgs('/repo/my file.ts', { line: 12 })).toEqual(['/repo/my file.ts:12']);
    expect(buildWincArgs('C:\\repo\\my file.ts', { line: 12, column: 5 })).toEqual([
      'C:\\repo\\my file.ts:12:5',
    ]);
  });

  it('非法行列忽略，不生成坏参数', () => {
    expect(buildWincArgs('/repo/a.ts', { line: 0, column: 5 })).toEqual(['/repo/a.ts']);
    expect(buildWincArgs('/repo/a.ts', { line: 12, column: 0 })).toEqual(['/repo/a.ts:12']);
    expect(buildWincArgs('/repo/a.ts', { line: 1.5, column: 2 })).toEqual(['/repo/a.ts']);
  });
});
