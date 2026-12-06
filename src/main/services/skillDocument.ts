import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import type { SkillDocumentResult } from '@shared/types/assets';

export const SKILL_DOCUMENT_FILE = 'SKILL.md';
export const SKILL_DOCUMENT_MAX_BYTES = 512 * 1024;

const REL_MAX_LENGTH = 1024;
/** SKILL.md 本身算一层，脚本文件如 scripts/enso-cli.mjs 算两层 */
const REL_MAX_DEPTH = 2;

export type SkillFileTarget =
  | {
      ok: true /** 词法路径，与设置里登记的技能目录同源，复制出去可直接用 */;
      filePath: string;
      real: string;
    }
  | { ok: false; error: 'invalid-path' };

const INVALID = { ok: false, error: 'invalid-path' } as const;

function isInside(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 白名单判定只发生在相对路径上：拒绝绝对路径（POSIX 与 Win32 两种写法）、
 * `.` / `..` 段、超过一层的嵌套，以及解析后越出技能目录的真实路径。
 */
function relativeSegments(rel: string): string[] | null {
  if (!rel || rel.length > REL_MAX_LENGTH || rel.includes('\0')) return null;
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return null;
  const segments = rel.split(/[\\/]+/).filter((segment) => segment !== '');
  if (segments.length === 0 || segments.length > REL_MAX_DEPTH) return null;
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return segments;
}

/**
 * 定位技能目录内的一个文件：SKILL.md 本身，或与其同层之外的一层文件（脚本、资源）。
 * 词法路径和真实路径都要落在技能目录内，符号链接指到目录外一律拒绝。
 */
export function resolveSkillFile(skillDir: string, rel: unknown): SkillFileTarget {
  if (typeof skillDir !== 'string' || !path.isAbsolute(skillDir)) return INVALID;
  if (typeof rel !== 'string') return INVALID;
  const segments = relativeSegments(rel);
  if (!segments) return INVALID;
  const lexicalDir = path.resolve(skillDir);
  const filePath = path.resolve(lexicalDir, ...segments);
  if (!isInside(lexicalDir, filePath)) return INVALID;
  try {
    const realDir = realpathSync(lexicalDir);
    const real = realpathSync(filePath);
    if (!isInside(realDir, real)) return INVALID;
    if (!statSync(real).isFile()) return INVALID;
    return { ok: true, filePath, real };
  } catch {
    return INVALID;
  }
}

/** 读技能目录下的 SKILL.md：文件缺失、读不出、超过上限都返回可读的原因。 */
export function readSkillDocument(skillDir: string): SkillDocumentResult {
  const target = resolveSkillFile(skillDir, SKILL_DOCUMENT_FILE);
  if (!target.ok) return { ok: false, error: 'missing' };
  let fd: number | null = null;
  try {
    // realpath 判定到打开之间文件可能被换成指向目录外的符号链接：O_NOFOLLOW 让这次打开直接失败
    // （Windows 上该标志恒为 0，等于关闭这一层，跨平台仍靠下面的 fstat 定大小）
    fd = openSync(target.real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, error: 'missing' };
    // 大小与内容是同一个 fd 上的判定，文件在中间变长也不会读超上限
    if (stat.size > SKILL_DOCUMENT_MAX_BYTES) {
      return { ok: false, error: 'too-large' };
    }
    return { ok: true, filePath: target.filePath, body: readFileSync(fd, 'utf8') };
  } catch {
    return { ok: false, error: 'unreadable' };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
