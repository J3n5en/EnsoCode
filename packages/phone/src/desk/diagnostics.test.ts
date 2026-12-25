import { describe, expect, it } from 'vitest';
import { formatDiagnostics } from './diagnostics';

describe('formatDiagnostics', () => {
  it('带上构建、链路与时间线，时间线按页面启动时刻换成绝对时间', () => {
    const text = formatDiagnostics({
      now: Date.UTC(2026, 10, 23, 5, 0, 10),
      bornAt: Date.UTC(2026, 10, 23, 5, 0, 0),
      build: '0.3.12-abc',
      userAgent: 'iPhone',
      visibility: 'visible',
      link: { state: 'online', transport: 'direct', rttMs: 42 },
      trace: ['0 state connecting', '1500 gap e65d applied=3 got=9', 'broken'],
    });
    expect(text).toContain('host 0.3.12-abc');
    expect(text).toContain('iPhone');
    expect(text).toContain('"transport":"direct"');
    expect(text).toContain('页面已运行 10s');
    expect(text).toMatch(/05:00:00\.000 \+0ms state connecting/);
    expect(text).toMatch(/05:00:01\.500 \+1500ms gap e65d/);
    expect(text).toContain('broken');
  });

  it('头行分开写电脑端版本与手机页面自己的 commit，原生 App 内置旧页面时一眼可辨', () => {
    const base = {
      now: 10_000,
      bornAt: 0,
      build: '0.3.15-beta.472-0b89a59f11d9',
      userAgent: 'iPhone',
      visibility: 'visible',
      link: {},
      trace: [],
    };
    const lines = formatDiagnostics({ ...base, shellVersion: '58bfa38' }).split('\n');
    expect(lines[1]).toBe('host 0.3.15-beta.472-0b89a59f11d9 · phone 58bfa38 · visible');
    const unknown = formatDiagnostics(base).split('\n');
    expect(unknown[1]).toBe('host 0.3.15-beta.472-0b89a59f11d9 · phone - · visible');
  });

  it('存在断链日志时附带 link drops 分段', () => {
    const text = formatDiagnostics({
      now: Date.UTC(2026, 10, 23, 5, 0, 10),
      bornAt: Date.UTC(2026, 10, 23, 5, 0, 0),
      build: '0.3.15',
      userAgent: 'iPhone',
      visibility: 'visible',
      link: {},
      trace: [],
      linkDrops: [
        {
          id: 'd1',
          at: Date.UTC(2026, 10, 23, 5, 0, 5),
          cause: 'background-abort',
          transport: 'quic',
          code: 1006,
          posixError: 53,
          detail: 'ECONNABORTED',
        },
      ],
    });
    expect(text).toContain('--- link drops (UTC) ---');
    expect(text).toContain(
      '2026-11-23T05:00:05.000Z quic background-abort code=1006 posix=53 ECONNABORTED'
    );
  });
});
