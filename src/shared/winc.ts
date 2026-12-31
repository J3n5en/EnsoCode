export const WINC_EXECUTABLE_DEFAULT = 'winc';

export interface WincPosition {
  line?: number;
  column?: number;
}

/**
 * Winc 的可执行文件配置：默认裸命令名 `winc`（走 PATH），portable ZIP 可填绝对路径。
 * 拒绝参数、相对路径片段和控制字符；绝对路径中的空格合法。
 */
export function parseWincExecutablePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  if (/[\p{Cc}"'`|;&<>]/u.test(trimmed) || /\s+-/.test(trimmed)) return null;
  const absolute =
    /^\/(?!\/)/.test(trimmed) ||
    /^[a-z]:[/\\]/i.test(trimmed) ||
    /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  if (absolute) {
    if (trimmed.split(/[/\\]/).some((part) => part === '..' || part === '.')) return null;
    return trimmed;
  }
  return /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(trimmed) ? trimmed : null;
}

export function normalizeWincExecutablePath(value: unknown): string {
  return parseWincExecutablePath(value) ?? WINC_EXECUTABLE_DEFAULT;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** `winc <dir>` / `winc <file>[:line[:column]]`，路径作为单个 argv 传递，空格无需转义。 */
export function buildWincArgs(target: string, position?: WincPosition): string[] {
  const line = positiveInteger(position?.line);
  const column = positiveInteger(position?.column);
  if (line === undefined) return [target];
  return [`${target}:${line}${column === undefined ? '' : `:${column}`}`];
}
