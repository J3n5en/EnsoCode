/**
 * `reg query HKLM\SOFTWARE\GitForWindows /v InstallPath` 输出里取出安装根目录，
 * 供 Windows 上找 Git Bash 与 git.exe 共用。其它行与非 REG_SZ 一律忽略。
 */
export function parseGitForWindowsInstallPath(stdout: string | undefined): string | undefined {
  if (!stdout) return undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*InstallPath\s+REG_[A-Z_]+\s+(\S.*?)\s*$/i.exec(line);
    if (match?.[1]) return match[1];
  }
  return undefined;
}
