import { describe, expect, it } from 'vitest';
import { classifyGitFailure, dubiousOwnershipMessage, gitFailureMessage } from './gitFailure';

describe('classifyGitFailure', () => {
  it('spawn ENOENT 是 missing-git', () => {
    expect(
      classifyGitFailure({ errorCode: 'ENOENT', stderr: '', message: 'spawn git ENOENT' })
    ).toBe('missing-git');
  });

  it('被超时杀掉是 timeout', () => {
    expect(classifyGitFailure({ errorCode: null, timedOut: true, stderr: '' })).toBe('timeout');
  });

  it('git 的 dubious ownership 拒绝单独归码', () => {
    expect(
      classifyGitFailure({
        errorCode: 128,
        stderr: "fatal: detected dubious ownership in repository at '/srv/repo'",
      })
    ).toBe('dubious-ownership');
  });

  it('真正的非仓库才归 not-repo', () => {
    expect(
      classifyGitFailure({
        errorCode: 128,
        stderr: 'fatal: not a git repository (or any of the parent directories): .git',
      })
    ).toBe('not-repo');
  });

  it('其它失败不猜，留给 git-error', () => {
    expect(
      classifyGitFailure({ errorCode: 128, stderr: 'fatal: ambiguous argument HEAD' })
    ).toBeNull();
  });

  it('ENOENT 优先于 stderr 措辞：git 没跑起来时 stderr 不可信', () => {
    expect(classifyGitFailure({ errorCode: 'ENOENT', stderr: 'fatal: not a git repository' })).toBe(
      'missing-git'
    );
  });

  it('超时优先于 stderr 里的措辞', () => {
    expect(classifyGitFailure({ timedOut: true, stderr: 'fatal: not a git repository' })).toBe(
      'timeout'
    );
  });

  it('输出超过 maxBuffer 被杀不算超时', () => {
    expect(
      classifyGitFailure({
        errorCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        timedOut: true,
        stderr: '',
      })
    ).toBeNull();
  });

  it('macOS 占位程序请求安装开发者工具时是 missing-git', () => {
    expect(
      classifyGitFailure({
        errorCode: 1,
        stderr: 'xcode-select: note: No developer tools were found, requesting install.',
      })
    ).toBe('missing-git');
  });

  it('xcrun 报无效开发者目录时是 missing-git', () => {
    expect(
      classifyGitFailure({
        errorCode: 1,
        message:
          'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun',
      })
    ).toBe('missing-git');
  });

  it('其它 xcrun 错误不猜成 missing-git', () => {
    expect(
      classifyGitFailure({
        errorCode: 1,
        stderr: 'xcrun: error: unable to find utility "git", not a developer tool or in PATH',
      })
    ).toBeNull();
  });
});

describe('dubiousOwnershipMessage', () => {
  it('带上仓库路径与可复制的修复命令', () => {
    const message = dubiousOwnershipMessage(
      "fatal: detected dubious ownership in repository at '/srv/repo'"
    );
    expect(message).toContain('/srv/repo');
    expect(message).toContain('git config --global --add safe.directory');
  });

  it('路径带空格时用双引号包住，命令仍可直接粘贴', () => {
    const message = dubiousOwnershipMessage(
      "fatal: detected dubious ownership in repository at '/tmp/my repo'"
    );
    expect(message).toContain('safe.directory "/tmp/my repo"');
  });

  it('拿不到路径时给占位，不编造空路径命令', () => {
    const message = dubiousOwnershipMessage('fatal: detected dubious ownership');
    expect(message).toContain('safe.directory');
    expect(message).not.toContain('safe.directory ""');
  });
});

describe('gitFailureMessage', () => {
  it.each(['missing-git', 'dubious-ownership', 'not-repo', 'timeout'] as const)(
    '%s 有各自的说明，不都说成不是仓库',
    (kind) => {
      const message = gitFailureMessage(kind);
      expect(message.length).toBeGreaterThan(0);
      if (kind !== 'not-repo') expect(message).not.toBe(gitFailureMessage('not-repo'));
    }
  );

  it('darwin 的 missing-git 补充安装命令行开发者工具，其它平台不提', () => {
    expect(gitFailureMessage('missing-git', 'darwin')).toContain('xcode-select --install');
    expect(gitFailureMessage('missing-git', 'linux')).not.toContain('xcode-select');
  });
});
