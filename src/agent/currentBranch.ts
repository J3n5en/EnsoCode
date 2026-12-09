import { execFile } from 'node:child_process';

/** 读当前分支的时限：读的是 .git/HEAD，正常几毫秒，超时按读不到处理 */
const BRANCH_TIMEOUT_MS = 3000;

/** dir 所在仓库的当前分支；不是仓库、分离 HEAD、超时或出错都返回 null（未知） */
export function readCurrentBranch(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['symbolic-ref', '--short', '-q', 'HEAD'],
      { cwd: dir, timeout: BRANCH_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        const branch = error ? '' : String(stdout).trim();
        resolve(branch || null);
      }
    );
  });
}
