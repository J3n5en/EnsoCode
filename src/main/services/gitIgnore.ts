import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { gitCommand } from '../../shared/gitExecutable';

const GIT_CHECK_IGNORE_TIMEOUT_MS = 3000;
const GIT_CHECK_IGNORE_MAX_BUFFER = 4 * 1024 * 1024;

function hasGitDir(dir: string): boolean {
  let current = path.resolve(dir);
  while (true) {
    if (existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * 只返回这一层条目名里被 git ignore 命中的名字；非仓库、缺少 git 或调用失败都返回空集合。
 * 批量一次 check-ignore，路径加 `./` 防止 `:(x` 之类被当成 pathspec magic。
 */
export function findGitIgnoredNames(cwd: string, names: readonly string[]): Promise<Set<string>> {
  if (names.length === 0 || !hasGitDir(cwd)) return Promise.resolve(new Set());
  const safeNames = names.filter(
    (name) => name && !name.includes('\0') && !name.includes('/') && !name.includes('\\')
  );
  if (safeNames.length === 0) return Promise.resolve(new Set());
  const input = safeNames.map((name) => `./${name}\0`).join('');
  return new Promise((resolve) => {
    const child = execFile(
      gitCommand(),
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'safe.bareRepository=explicit',
        'check-ignore',
        '--stdin',
        '-z',
      ],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_CHECK_IGNORE_MAX_BUFFER,
        timeout: GIT_CHECK_IGNORE_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (error, stdout) => {
        // 一个都没命中时 check-ignore 退出码为 1；其他失败按无法判断处理
        if (error && (error.killed || error.signal || (error as { code?: unknown }).code !== 1)) {
          resolve(new Set());
          return;
        }
        const ignored = new Set<string>();
        for (const item of String(stdout).split('\0')) {
          const name = item.replace(/^\.\//, '');
          if (name && !name.includes('/')) ignored.add(name);
        }
        resolve(ignored);
      }
    );
    // git 提前退出时写 stdin 会 EPIPE，不接住会成为未捕获异常
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}
