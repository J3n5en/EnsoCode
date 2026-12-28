export function isListedCgWindowLayer(layer: number): boolean {
  return layer >= 0 && layer <= 8;
}

export function isOverlayCgWindowLayer(layer: number): boolean {
  return layer > 8;
}

export function findCapturerWindowSource<T extends { id: string }>(
  sources: T[],
  target: string
): T | undefined {
  return sources.find(
    (item) =>
      item.id === target || item.id.endsWith(`:${target}:0`) || item.id.includes(`:${target}:`)
  );
}

function sameDisplayId32(a: string | undefined, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (!/^-?\d+$/u.test(a) || !/^-?\d+$/u.test(b)) return false;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isSafeInteger(na) || !Number.isSafeInteger(nb)) return false;
  // Windows Electron 的 display.id 为 32 位哈希（如 4113511057 = 0xF52F5291），
  // 部分 Chromium/desktopCapturer 路径会以有符号 int32（-181456239）暴露同一哈希。
  return na >>> 0 === nb >>> 0;
}

/**
 * 将显示源 rawId 匹配到 Electron `desktopCapturer.getSources({ types: ['screen'] })` 项：
 * 1. 精确匹配或 32 位有/无符号等价匹配 `display_id`；
 * 2. 精确匹配 `id` / `screen:<rawId>:0`；
 * 3. 当 Windows 虚拟屏驱动（SudoVDA 等）在 `desktopCapturer` 中暴露空或非标准 `display_id`，
 *    但总数已与 `screen.getAllDisplays()` 对齐时，通过排除其他已匹配屏或同序槽位精准定位；
 * 4. 仅主屏允许兜底 `sources[0]`。
 */
export function findCapturerDisplaySource<T extends { id: string; display_id?: string }>(
  sources: readonly T[],
  rawId: string,
  options?: { allDisplayIds?: readonly string[]; primary?: boolean }
): T | undefined {
  if (sources.length === 0) return undefined;

  const direct =
    sources.find((item) => sameDisplayId32(item.display_id, rawId)) ??
    sources.find((item) => item.id === rawId || item.id === `screen:${rawId}:0`);
  if (direct) return direct;

  const allDisplayIds = options?.allDisplayIds;
  if (allDisplayIds && allDisplayIds.length === sources.length) {
    const targetIdx = allDisplayIds.findIndex((id) => sameDisplayId32(id, rawId));
    if (targetIdx >= 0) {
      const claimedByOthers = new Set<T>();
      for (const otherId of allDisplayIds) {
        if (sameDisplayId32(otherId, rawId)) continue;
        const otherMatch =
          sources.find((item) => sameDisplayId32(item.display_id, otherId)) ??
          sources.find((item) => item.id === otherId || item.id === `screen:${otherId}:0`);
        if (otherMatch) claimedByOthers.add(otherMatch);
      }
      const remaining = sources.filter((item) => !claimedByOthers.has(item));
      if (remaining.length === 1) return remaining[0];

      const atIndex = sources[targetIdx];
      if (atIndex && !claimedByOthers.has(atIndex)) return atIndex;
    }
  }

  return options?.primary ? sources[0] : undefined;
}

/**
 * 截图 target 对应的窗口几何。target 总是同一后端 windows() 给出的 id
 * （有原生桥时是 CG 窗口号，否则是 capturer source id），只能精确比较：
 * 子串匹配会让排在前面的 "141" 冒充 "31415"，截图原点错了，后续点击就落到别处。
 */
export function findCaptureWindow<T extends { id: string }>(
  windows: T[],
  target: string
): T | undefined {
  return windows.find((window) => window.id === target);
}

export function thumbnailCropForWindow(input: {
  window: { x: number; y: number; width: number; height: number };
  display: { x: number; y: number; width: number; height: number };
  thumbnailWidth: number;
  thumbnailHeight: number;
}): { x: number; y: number; width: number; height: number } | undefined {
  if (
    input.display.width <= 0 ||
    input.display.height <= 0 ||
    input.window.width <= 0 ||
    input.window.height <= 0
  ) {
    return undefined;
  }
  const scaleX = input.thumbnailWidth / input.display.width;
  const scaleY = input.thumbnailHeight / input.display.height;
  const x = Math.max(0, Math.round((input.window.x - input.display.x) * scaleX));
  const y = Math.max(0, Math.round((input.window.y - input.display.y) * scaleY));
  if (x >= input.thumbnailWidth || y >= input.thumbnailHeight) return undefined;
  return {
    x,
    y,
    width: Math.max(1, Math.min(input.thumbnailWidth - x, Math.round(input.window.width * scaleX))),
    height: Math.max(
      1,
      Math.min(input.thumbnailHeight - y, Math.round(input.window.height * scaleY))
    ),
  };
}
