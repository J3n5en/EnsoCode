import type { SourceRect } from '@shared/computer/remoteScreen';

/**
 * 按标题与位置在一组窗口里认出唯一的目标，返回从 1 起的序号；认不出就报错，绝不猜。
 * 终端、浏览器的标题随时在变，只按标题找不到时若退回第一个窗口，会移动甚至关掉别的窗口。
 */
export const PICK_WINDOW_HANDLERS = `
on sameRect(a, b)
  if (count of a) is not 4 or (count of b) is not 4 then return false
  repeat with k from 1 to 4
    set gap to (item k of a) - (item k of b)
    if gap < 0 then set gap to -gap
    if gap > 2 then return false
  end repeat
  return true
end sameRect

on pickWindow(titles, rects, targetTitle, hintRect)
  set total to count of titles
  if total is 0 then error "No open window"
  set bothHits to {}
  set rectHits to {}
  set titleHits to {}
  repeat with i from 1 to total
    set titleMatch to (targetTitle is not "") and ((item i of titles) is targetTitle)
    set rectMatch to my sameRect(item i of rects, hintRect)
    if titleMatch then set end of titleHits to i
    if rectMatch then set end of rectHits to i
    if titleMatch and rectMatch then set end of bothHits to i
  end repeat
  repeat with hits in {bothHits, rectHits, titleHits}
    if (count of hits) is 1 then return item 1 of hits
    if (count of hits) > 1 then error "More than one window matches"
  end repeat
  if total is 1 then return 1
  error "Cannot tell which window to use"
end pickWindow
`.trim();

/** argv：pid、app、标题、动作参数（actionArgs 个）、当前位置 x y w h（可省略） */
export function buildWindowScript(actionArgs: number, action: string): string {
  const hintFrom = 4 + actionArgs;
  return `
${PICK_WINDOW_HANDLERS}

on run argv
  set targetPidStr to item 1 of argv
  set targetApp to item 2 of argv
  set targetTitle to item 3 of argv
  set hintRect to {}
  if (count of argv) is ${hintFrom + 3} then
    repeat with k from ${hintFrom} to ${hintFrom + 3}
      set end of hintRect to (item k of argv) as integer
    end repeat
  end if
  tell application "System Events"
    set proc to missing value
    if targetPidStr is not "" then
      try
        set pidNum to targetPidStr as integer
        set proc to first application process whose unix id is pidNum
      end try
    end if
    if proc is missing value and targetApp is not "" then
      if exists application process targetApp then
        set proc to application process targetApp
      end if
    end if
    if proc is missing value then
      error "Application process not found"
    end if
    tell proc
      set titles to {}
      set rects to {}
      repeat with i from 1 to (count of windows)
        set winTitle to ""
        set winRect to {}
        try
          set winTitle to (name of window i) as text
        end try
        try
          set winRect to (position of window i) & (size of window i)
        end try
        set end of titles to winTitle
        set end of rects to winRect
      end repeat
      set targetWin to window (my pickWindow(titles, rects, targetTitle, hintRect))
      ${action}
    end tell
  end tell
end run
`.trim();
}

export function windowScriptArgs(
  target: { pid?: number; app: string; title: string; rect?: SourceRect },
  actionArgs: readonly string[] = []
): string[] {
  const { pid, rect } = target;
  return [
    pid !== undefined && Number.isInteger(pid) && pid > 0 ? String(pid) : '',
    target.app,
    target.title,
    ...actionArgs,
    ...(rect
      ? [rect.x, rect.y, rect.width, rect.height].map((value) => String(Math.round(value)))
      : []),
  ];
}
