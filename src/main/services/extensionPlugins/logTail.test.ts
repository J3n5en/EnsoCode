import { describe, expect, it } from 'vitest';
import { PluginLogTail, TAIL_MAX_CHARS, TAIL_MAX_ENTRIES } from './logTail';

const AT = Date.parse('2026-11-06T12:00:00.000Z');

describe('PluginLogTail', () => {
  it('与磁盘日志同格式；console 不加前缀，其他来源标在正文前', () => {
    const tail = new PluginLogTail();
    tail.push('a.b', { at: AT, level: 'info', source: 'console', text: 'hello' });
    tail.push('a.b', { at: AT, level: 'warn', source: 'stderr', text: 'oops' });
    tail.push('a.b', { at: AT, level: 'info', source: 'lifecycle', text: '进程已启动 pid=7' });
    tail.push('a.b', { at: AT, level: 'info', source: 'stdout', text: 'out' });
    expect(tail.text('a.b')).toBe(
      [
        '2026-11-06T12:00:00.000Z [info] hello',
        '2026-11-06T12:00:00.000Z [warn] [stderr] oops',
        '2026-11-06T12:00:00.000Z [info] [lifecycle] 进程已启动 pid=7',
        '2026-11-06T12:00:00.000Z [info] [stdout] out',
        '',
      ].join('\n')
    );
  });

  it('每个插件只留最近的条目，插件之间互不挤占', () => {
    const tail = new PluginLogTail();
    for (let i = 0; i < TAIL_MAX_ENTRIES + 3; i += 1)
      tail.push('a.b', { at: AT, level: 'info', source: 'console', text: `line-${i}` });
    tail.push('c.d', { at: AT, level: 'info', source: 'console', text: 'other' });
    const lines = tail.text('a.b').trimEnd().split('\n');
    expect(lines).toHaveLength(TAIL_MAX_ENTRIES);
    expect(lines[0]).toContain('line-3');
    expect(lines.at(-1)).toContain(`line-${TAIL_MAX_ENTRIES + 2}`);
    expect(tail.text('c.d')).toContain('other');
  });

  it('超长条目截断并标明，刚好上限的不动', () => {
    const tail = new PluginLogTail();
    tail.push('a.b', {
      at: AT,
      level: 'info',
      source: 'console',
      text: 'x'.repeat(TAIL_MAX_CHARS),
    });
    tail.push('a.b', {
      at: AT,
      level: 'info',
      source: 'console',
      text: `${'y'.repeat(TAIL_MAX_CHARS)}SECRET-TAIL`,
    });
    const [exact, long] = tail.text('a.b').trimEnd().split('\n');
    expect(exact).toBe(`2026-11-06T12:00:00.000Z [info] ${'x'.repeat(TAIL_MAX_CHARS)}`);
    expect(long).toContain('已截断');
    expect(long).not.toContain('SECRET-TAIL');
    expect(long.length).toBeLessThan(TAIL_MAX_CHARS + 60);
  });

  it('discard 后为空，没有记录也是空串', () => {
    const tail = new PluginLogTail();
    expect(tail.text('a.b')).toBe('');
    tail.push('a.b', { at: AT, level: 'error', source: 'console', text: 'boom' });
    tail.discard('a.b');
    expect(tail.text('a.b')).toBe('');
  });
});
