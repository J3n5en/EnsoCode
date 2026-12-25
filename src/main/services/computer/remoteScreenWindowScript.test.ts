import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { PICK_WINDOW_HANDLERS } from './remoteScreenWindowScript';

type Win = [title: string, x: number, y: number, w: number, h: number];

/** 只跑选窗的纯逻辑，不访问任何 app */
function pick(windows: Win[], title: string, hint: number[] = []): number | null {
  const titles = windows.map(([name]) => JSON.stringify(name)).join(', ');
  const rects = windows.map(([, ...rect]) => `{${rect.join(', ')}}`).join(', ');
  const script = `${PICK_WINDOW_HANDLERS}
on run argv
  return my pickWindow({${titles}}, {${rects}}, item 1 of argv, {${hint.join(', ')}})
end run`;
  try {
    return Number(
      execFileSync('/usr/bin/osascript', ['-e', script, title], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
  } catch {
    return null;
  }
}

describe.skipIf(process.platform !== 'darwin')('pickWindow', () => {
  const a: Win = ['notes.txt', 0, 25, 800, 600];
  const b: Win = ['Untitled', 100, 100, 640, 480];
  const c: Win = ['Untitled', 300, 100, 640, 480];

  it('finds the window by title and position together', () => {
    expect(pick([a, b, c], 'Untitled', [300, 100, 640, 480])).toBe(3);
    expect(pick([a, b, c], 'notes.txt')).toBe(1);
  });

  it('follows the position when the title has changed', () => {
    expect(pick([a, b, c], 'old title', [101, 99, 640, 480])).toBe(2);
  });

  it('refuses to guess instead of falling back to the first window', () => {
    expect(pick([a, b], 'old title')).toBeNull();
    expect(pick([a, b, c], 'Untitled')).toBeNull();
    expect(pick([a, b], 'old title', [900, 900, 10, 10])).toBeNull();
    expect(pick([], 'notes.txt')).toBeNull();
  });

  it('accepts the only window of the app', () => {
    expect(pick([a], '')).toBe(1);
  });
});
