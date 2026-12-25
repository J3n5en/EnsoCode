import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ComputerWindowInfo } from '@shared/computer/types';
import { describe, expect, it, vi } from 'vitest';
import {
  createMacosWindowBoundsSetter,
  PICK_WINDOW_HANDLER,
  SET_BOUNDS_SCRIPT,
} from './macosWindowBounds';

const TARGET = { x: 1440, y: 25, width: 430, height: 900 };
const finder: ComputerWindowInfo = {
  id: '77',
  app: '访达',
  title: '下载',
  pid: 512,
  x: -20.4,
  y: 40,
  width: 800,
  height: 600,
};

describe('createMacosWindowBoundsSetter', () => {
  it('addresses the app by pid and the window by its live geometry', async () => {
    const run = vi.fn(async (_script: string, _args: string[]) => 'ok\n');
    const set = createMacosWindowBoundsSetter({ listWindows: async () => [finder], run });
    expect(await set('77', TARGET)).toBe(true);
    expect(run.mock.calls[0][1]).toEqual([
      ...['512', '下载'],
      ...['-20', '40', '800', '600'],
      ...['1440', '25', '430', '900'],
    ]);
  });

  it('reports failure for closed windows, unknown pids, unmatched windows, and script errors', async () => {
    const run = vi.fn(async () => 'missing');
    const make = (win: ComputerWindowInfo, runner = run) =>
      createMacosWindowBoundsSetter({ listWindows: async () => [win], run: runner });
    expect(await make(finder)('78', TARGET)).toBe(false);
    expect(await make({ ...finder, pid: undefined })('77', TARGET)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(await make(finder)('77', TARGET)).toBe(false);
    expect(
      await make(
        finder,
        vi.fn(async () => {
          throw new Error('timed out');
        })
      )('77', TARGET)
    ).toBe(false);
  });
});

// 只跑纯挑选逻辑，不访问任何应用
describe.skipIf(process.platform !== 'darwin')('window picking script', () => {
  const pick = async (names: string, positions: string, sizes: string, title: string) => {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', [
      '-e',
      `${PICK_WINDOW_HANDLER}\nreturn pickWindow(${names}, ${positions}, ${sizes}, "${title}", 10, 20, 800, 600)`,
    ]);
    return Number(stdout.trim());
  };

  it('compiles the script that moves the window', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'window-bounds-'));
    try {
      await promisify(execFile)('/usr/bin/osacompile', [
        ...['-o', path.join(dir, 'set.scpt')],
        ...['-e', SET_BOUNDS_SCRIPT],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('picks the window at the live position, not another one with the same title', async () => {
    expect(
      await pick('{"zsh", "zsh"}', '{{500, 20}, {11, 19}}', '{{800, 600}, {800, 600}}', 'zsh')
    ).toBe(2);
  });

  it('uses the title to choose between windows stacked at the same place', async () => {
    expect(await pick('{"a", "b"}', '{{10, 20}, {10, 20}}', '{{800, 600}, {800, 600}}', 'b')).toBe(
      2
    );
  });

  it('gives up instead of moving some other window of the app', async () => {
    expect(await pick('{"a"}', '{{300, 300}}', '{{400, 400}}', 'b')).toBe(0);
    expect(await pick('{}', '{}', '{}', 'b')).toBe(0);
    expect(await pick('{missing value}', '{{300, 300}}', '{{400, 400}}', '')).toBe(0);
  });
});
