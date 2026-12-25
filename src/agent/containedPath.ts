import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * 目标顺着符号链接走到底之后是否仍在 root 里。目标可以还不存在：按已存在的最近祖先判定；
 * 断链和链接环走不到底，一律算不在。
 */
export function resolvesInside(root: string, target: string): boolean {
  let cursor = path.resolve(target);
  if (!existsSync(root)) return isInside(path.resolve(root), cursor);
  while (!lstatSync(cursor, { throwIfNoEntry: false })) cursor = path.dirname(cursor);
  try {
    return isInside(realpathSync(root), realpathSync(cursor));
  } catch {
    return false;
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
