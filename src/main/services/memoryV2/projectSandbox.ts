import fs from 'node:fs';
import path from 'node:path';

/**
 * Memory v2 只读项目沙箱：Deep Dream 的 code_* 工具与代码锚点漂移检测共用同一道边界
 * （路径越界、符号链接逃逸、密钥文件屏蔽），不要再各写一份。
 */

const SENSITIVE_FILE_RE =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_rsa(\..*)?|id_ed25519(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|sqlite|sqlite3|db)|.*secrets?\.[^/]+|.*credentials?\.[^/]+)$/i;

export function resolveCanonicalRoot(projectRoot: string | null | undefined): string | null {
  if (!projectRoot?.trim()) return null;
  try {
    const real = fs.realpathSync(projectRoot);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function isSensitiveRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return SENSITIVE_FILE_RE.test(normalized);
}

/** 严格解析并校验目标路径是否位于 projectRoot 之内（防 ../ 与 symlink 逃逸 + 屏蔽密钥文件） */
export function resolveSafeProjectPath(
  projectRoot: string,
  relPath: string
): { ok: true; fullPath: string; relPath: string } | { ok: false; error: string } {
  const rootReal = resolveCanonicalRoot(projectRoot);
  if (!rootReal) return { ok: false, error: 'Project root is unavailable.' };
  const cleaned = relPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0') || path.isAbsolute(cleaned)) {
    return { ok: false, error: 'Path must be a safe relative path inside the project root.' };
  }
  const candidate = path.resolve(rootReal, cleaned);
  if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${path.sep}`)) {
    return { ok: false, error: 'Path escapes the project root.' };
  }
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: `Path does not exist: ${cleaned}` };
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: `Cannot resolve path: ${cleaned}` };
  }
  if (realTarget !== rootReal && !realTarget.startsWith(`${rootReal}${path.sep}`)) {
    return { ok: false, error: 'Symlink target escapes the project root.' };
  }
  const safeRel = path.relative(rootReal, realTarget).replace(/\\/g, '/');
  if (isSensitiveRelPath(safeRel)) {
    return { ok: false, error: 'Access to sensitive/secret files is blocked.' };
  }
  return { ok: true, fullPath: realTarget, relPath: safeRel };
}
