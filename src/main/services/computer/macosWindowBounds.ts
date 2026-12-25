import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SourceRect } from '@shared/computer/remoteScreen';
import type { ComputerWindowInfo } from '@shared/computer/types';

/** 每个窗口的上限：没响应的应用不能卡住撤屏与退出 */
const SCRIPT_TIMEOUT_MS = 4_000;

/**
 * System Events 不给窗口号，只能拿实时几何对上：先看位置与尺寸，重叠时再看标题。
 * 都对不上返回 0；宁可不动，也不能去移动同一应用的别的窗口。
 */
export const PICK_WINDOW_HANDLER = `
on near(a, b)
  return (a - b) ≤ 2 and (b - a) ≤ 2
end near
on pickWindow(winNames, winPositions, winSizes, wantedTitle, wantedX, wantedY, wantedW, wantedH)
  set fallback to 0
  repeat with i from 1 to count of winPositions
    set p to item i of winPositions
    set s to item i of winSizes
    if class of p is list and class of s is list then
      if my near(item 1 of p, wantedX) and my near(item 2 of p, wantedY) and my near(item 1 of s, wantedW) and my near(item 2 of s, wantedH) then
        if item i of winNames is wantedTitle then return i
        if fallback is 0 then set fallback to i
      end if
    end if
  end repeat
  return fallback
end pickWindow`;

// 应用按 pid 找：CG 给的应用名是本地化的（访达），与 System Events 的进程名（Finder）对不上
export const SET_BOUNDS_SCRIPT = `${PICK_WINDOW_HANDLER}
on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    tell (first process whose unix id is targetPid)
      set winNames to name of windows
      set winPositions to position of windows
      set winSizes to size of windows
      set i to my pickWindow(winNames, winPositions, winSizes, item 2 of argv, (item 3 of argv) as integer, (item 4 of argv) as integer, (item 5 of argv) as integer, (item 6 of argv) as integer)
      if i is 0 then return "missing"
      set targetWin to window i
      set position of targetWin to {(item 7 of argv) as integer, (item 8 of argv) as integer}
      set size of targetWin to {(item 9 of argv) as integer, (item 10 of argv) as integer}
      return "ok"
    end tell
  end tell
end run`;

async function runScript(script: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script, ...args], {
    timeout: SCRIPT_TIMEOUT_MS,
  });
  return stdout;
}

export function createMacosWindowBoundsSetter(deps: {
  listWindows: () => Promise<readonly ComputerWindowInfo[]>;
  run?: (script: string, args: string[]) => Promise<string>;
}): (windowId: string, rect: SourceRect) => Promise<boolean> {
  const run = deps.run ?? runScript;
  return async (windowId, rect) => {
    const win = (await deps.listWindows()).find((item) => item.id === windowId);
    if (!win?.pid) return false;
    const geometry = [win.x, win.y, win.width, win.height, rect.x, rect.y, rect.width, rect.height];
    try {
      const output = await run(SET_BOUNDS_SCRIPT, [
        String(win.pid),
        win.title,
        ...geometry.map((value) => String(Math.round(value))),
      ]);
      return output.trim() === 'ok';
    } catch {
      return false;
    }
  };
}
