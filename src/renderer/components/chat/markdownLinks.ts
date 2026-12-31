import type { FilesLinkQuery } from '@shared/types';

export type MarkdownLinkKind = 'local' | 'external' | 'blocked';

export type MarkdownLink =
  | { kind: 'local'; path: string }
  | { kind: 'external' }
  | { kind: 'blocked' };

const PROTOCOL_RE = /^[a-z][a-z\d+.-]*:/i;
const SAFE_EXTERNAL_PROTOCOL_RE = /^(?:https?|ircs?|mailto|xmpp):/i;
const WINDOWS_ABSOLUTE_RE = /^(?:[a-z]:[\\/]|\\\\)/i;

/** http(s) 网页链接（可交给内置浏览器）；其它协议返回 null */
export function parseWebUrl(raw: string | undefined): URL | null {
  const value = raw?.trim();
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** 拆开 `path:line` / `path:start-end` 形式的文件引用，行号取起始行 */
export function splitFileLineRef(value: string): {
  path: string;
  line?: number;
  column?: number;
} {
  const match = /^(.*?):(\d+)(?::(\d+))?(?:-\d+)?$/.exec(value);
  if (!match) return { path: value };
  const line = Number(match[2]);
  if (!(line > 0)) return { path: match[1] };
  const column = match[3] ? Number(match[3]) : undefined;
  return {
    path: match[1],
    line,
    ...(column !== undefined && column > 0 ? { column } : {}),
  };
}

function decodePath(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function withoutSuffix(value: string): string {
  const suffix = value.search(/[?#]/);
  return suffix < 0 ? value : value.slice(0, suffix);
}

function parseFileUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'file:') return null;
    let pathname = decodeURIComponent(url.pathname);
    if (!pathname) return null;
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      pathname = `//${url.hostname}${pathname}`;
    } else if (/^\/[a-z]:[\\/]/i.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return null;
  }
}

/**
 * 将 Markdown 链接分成网页、本地文件路径和危险/不支持协议。
 */
export function classifyMarkdownLink(raw: string): MarkdownLink {
  const value = raw.trim();
  if (!value || value.startsWith('#') || value.startsWith('?')) return { kind: 'external' };

  if (/^file:/i.test(value)) {
    const path = parseFileUrl(value);
    return path ? { kind: 'local', path } : { kind: 'blocked' };
  }

  if (SAFE_EXTERNAL_PROTOCOL_RE.test(value) || value.startsWith('//')) {
    return { kind: 'external' };
  }

  const decoded = decodePath(withoutSuffix(value));
  if (decoded == null || decoded.includes('\0')) return { kind: 'blocked' };
  if (PROTOCOL_RE.test(decoded) && !WINDOWS_ABSOLUTE_RE.test(decoded)) {
    return { kind: 'blocked' };
  }
  return { kind: 'local', path: decoded };
}

interface CanonicalAbsolutePath {
  value: string;
  windows: boolean;
}

/**
 * `\` 是路径分隔符还是文件名里的普通字符。
 *
 * Windows 文件名不允许 `\`，POSIX 文件名允许，所以同一个字符在两个文件系统上语义相反，
 * 只能按**路径所在文件系统**判断，不能按字符串形状猜：
 * - 盘符（`C:\`、`C:/`）与 UNC（`\\server\share`）本身就是 Windows 绝对路径形态；
 * - 其余看工作区根：根在 Windows 上，路径里的 `\` 才是分隔符。
 *
 * 根未知时按文件名处理（返回 false）。这是安全方向：把分隔符当文件名只是匹配不上，
 * 把文件名当分隔符会改写出一个不存在的路径，打开/还原全部定位失败。
 */
export function usesBackslashSeparator(raw: string, cwd?: string): boolean {
  if (/^[a-z]:[\\/]/i.test(raw)) return true;
  // 只认 `\\host...`；孤立的 `\\` 或 `\` 在 POSIX 上是合法文件名，不能当 UNC。
  if (/^\\\\[^\\/]/.test(raw)) return true;
  if (!cwd) return false;
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd);
}

function canonicalAbsolutePath(
  raw: string,
  backslashSeparator = true
): CanonicalAbsolutePath | null {
  const value = backslashSeparator ? raw.replace(/\\/g, '/') : raw;
  const windows = /^[a-z]:\//i.test(value) || value.startsWith('//');
  if (!windows && !value.startsWith('/')) return null;

  const drive = /^[a-z]:\//i.test(value) ? value.slice(0, 2).toLowerCase() : null;
  const body = drive ? value.slice(2) : windows ? value.slice(2) : value.slice(1);
  const parts = body.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }

  if (drive) return { value: `${drive}/${stack.join('/')}`.replace(/\/$/, ''), windows: true };
  if (windows) return { value: `//${stack.join('/')}`, windows: true };
  return { value: `/${stack.join('/')}`.replace(/\/$/, '') || '/', windows: false };
}

function normalizeRelativePath(raw: string, backslashSeparator = true): string | null {
  const value = backslashSeparator ? raw.replace(/\\/g, '/') : raw;
  const stack: string[] = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      if (part.includes('\0')) return null;
      stack.push(part);
    }
  }
  return stack.join('/');
}

/**
 * 工作区根是真实路径：本身是 Windows 形态（盘符 / UNC）时必须折叠，POSIX 根里的 `\`
 * 只是文件名的一部分、不能折叠。其余按调用方的推断走，根和目标路径规则不一致就折不出相对路径。
 */
function canonicalRoot(cwd: string, backslashSeparator: boolean): CanonicalAbsolutePath | null {
  return canonicalAbsolutePath(cwd, backslashSeparator || usesBackslashSeparator(cwd));
}

/**
 * 本机绝对路径（Unix 或 Windows 盘符）。工作区外的 edit diff 用它改走会话写入记录。
 */
export function isAbsoluteLocalPath(raw: string): boolean {
  return canonicalAbsolutePath(raw) !== null;
}

/**
 * 把链接路径转换成可交给 Main 的工作区相对标识；越界或根不匹配返回 null。
 */
export function toWorkspaceRelativePath(
  raw: string,
  cwd?: string,
  options: { backslashSeparator?: boolean } = {}
): string | null {
  const backslashSeparator = options.backslashSeparator ?? true;
  if (!cwd) {
    return canonicalAbsolutePath(raw, backslashSeparator)
      ? null
      : normalizeRelativePath(raw, backslashSeparator);
  }
  const root = canonicalRoot(cwd, backslashSeparator);
  if (!root) return null;

  // Windows 链接可能带 URL 风格的前导斜杠；仅按 Windows 工作区解释，保留 Unix 路径语义。
  const targetPath = root.windows && /^\/[a-z]:[\\/]/i.test(raw) ? raw.slice(1) : raw;
  const target = canonicalAbsolutePath(targetPath, backslashSeparator);
  if (!target) {
    return targetPath === raw ? normalizeRelativePath(raw, backslashSeparator) : null;
  }
  if (target.windows !== root.windows) return null;

  const comparisonRoot = root.value.toLowerCase();
  const comparisonTarget = target.value.toLowerCase();
  if (comparisonTarget === comparisonRoot) return '';
  const prefix = root.value.endsWith('/') ? root.value : `${root.value}/`;
  if (!comparisonTarget.startsWith(prefix.toLowerCase())) return null;
  return normalizeRelativePath(target.value.slice(prefix.length), backslashSeparator);
}

/**
 * 工作区外的本地绝对路径，只用于请求 Main 定位；工作区内、相对路径或缺工作区返回 null。
 */
export function toExternalAbsolutePath(raw: string, cwd?: string): string | null {
  const root = cwd ? canonicalAbsolutePath(cwd) : null;
  if (!root || toWorkspaceRelativePath(raw, cwd) !== null) return null;
  const targetPath = root.windows && /^\/[a-z]:[\\/]/i.test(raw) ? raw.slice(1) : raw;
  return canonicalAbsolutePath(targetPath) ? targetPath : null;
}

/**
 * 交给 Main 的链接查询：工作区内走相对路径；工作区外的本机绝对路径带上原文，
 * 由 Main 按已注册项目根归属（渲染进程不推导别人的根）。
 */
export function localFileQuery(raw: string, cwd?: string): FilesLinkQuery | null {
  const rel = toWorkspaceRelativePath(raw, cwd);
  if (rel) return { rel };
  const abs = toExternalAbsolutePath(raw, cwd);
  return abs ? { abs } : null;
}
