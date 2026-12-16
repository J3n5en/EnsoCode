/** git 没正常跑完的原因。归类不出来的一律留给 git-error，不猜。 */
export type GitFailureKind = 'missing-git' | 'dubious-ownership' | 'not-repo' | 'timeout';

export interface GitFailureProbe {
  /** Node 侧错误码：ENOENT（可执行文件不存在）、EACCES… */
  errorCode?: string | number | null;
  /** 被我们自己的超时杀掉。调用方知道，不从信号名反推 */
  timedOut?: boolean;
  stderr?: string;
  /** spawn 级错误消息；git 没跑起来时 git 自己的措辞只在这里 */
  message?: string;
}

const DUBIOUS_OWNERSHIP = /detected dubious ownership/i;
const NOT_A_REPO = /not a git repository/i;
const DUBIOUS_OWNERSHIP_PATH = /detected dubious ownership in repository at ['"](.+?)['"]/i;
/** /usr/bin/git 占位程序的两种措辞。git 其实没跑起来，不能当成普通 git-error 继续轮询。 */
const MACOS_NO_DEVELOPER_TOOLS =
  /xcode-select: note: No developer tools were found, requesting install\./i;
const MACOS_INVALID_DEVELOPER_PATH =
  /xcrun: error: invalid active developer path \([^)\n]*\), missing xcrun at:/i;

/**
 * 失败的真正原因。顺序有意义：spawn 失败与超时先判，此时 stderr 可能为空或残缺，
 * 里面的措辞不可信。返回 null 表示按原始错误交给 git-error。
 */
export function classifyGitFailure(probe: GitFailureProbe): GitFailureKind | null {
  if (probe.errorCode === 'ENOENT') return 'missing-git';
  // 输出超过 maxBuffer 也是「进程被杀」，但那是结果太大，不是等太久
  if (probe.errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return null;
  if (probe.timedOut) return 'timeout';
  const haystack = `${probe.stderr ?? ''}\n${probe.message ?? ''}`;
  if (MACOS_NO_DEVELOPER_TOOLS.test(haystack) || MACOS_INVALID_DEVELOPER_PATH.test(haystack)) {
    return 'missing-git';
  }
  if (DUBIOUS_OWNERSHIP.test(haystack)) return 'dubious-ownership';
  if (NOT_A_REPO.test(haystack)) return 'not-repo';
  return null;
}

/** 每类失败给用户的默认说明。platform 只影响 missing-git 在 macOS 上的补充句。 */
export function gitFailureMessage(
  kind: GitFailureKind,
  platform: string = process.platform
): string {
  switch (kind) {
    case 'missing-git':
      return platform === 'darwin'
        ? '找不到 git 可执行文件，请在设置里填写 Git 路径，或把 git 加入 PATH。macOS 需安装命令行开发者工具（xcode-select --install）。'
        : '找不到 git 可执行文件，请在设置里填写 Git 路径，或把 git 加入 PATH。';
    case 'dubious-ownership':
      return 'git 拒绝了该仓库：它的所有者与当前用户不一致。';
    case 'not-repo':
      return '不是 Git 仓库。';
    case 'timeout':
      return 'Git 命令执行超时。';
  }
}

/**
 * dubious ownership 的提示带上仓库路径与一条可直接粘贴的修复命令：改全局 git 配置
 * （safe.directory）要用户自己决定，应用只给命令，不代跑。
 */
export function dubiousOwnershipMessage(raw: string): string {
  const repo = DUBIOUS_OWNERSHIP_PATH.exec(raw)?.[1]?.trim();
  if (!repo) {
    return `${gitFailureMessage('dubious-ownership')}可在终端运行 git config --global --add safe.directory <仓库路径> 修复后重试。`;
  }
  return `${gitFailureMessage('dubious-ownership')}（${repo}）。可在终端运行 git config --global --add safe.directory "${repo}" 修复后重试。`;
}

/** 失败码对应的用户提示；dubious ownership 把路径与修复命令一起带上 */
export function gitFailureNotice(kind: GitFailureKind, raw: string): string {
  return kind === 'dubious-ownership' ? dubiousOwnershipMessage(raw) : gitFailureMessage(kind);
}
