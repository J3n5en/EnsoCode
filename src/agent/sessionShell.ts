import { win32 } from 'node:path';
import {
  type BashOperations,
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getPowerShellConfig,
} from '@earendil-works/pi-coding-agent';
import { childProfileShell } from '@shared/childProfileTools';
import type { WindowsLocalShell } from '@shared/windowsLocalShell';
import { withDetachableExec } from './foregroundCommand';
import { withFileBackedExec } from './shell/detachedRun';
import { withHardenedEnv } from './shell/hardenedEnv';
import {
  resolveWindowsBash,
  type WindowsBashResolution,
  withFirstCallNotice,
  wslBashNotice,
} from './shell/windowsBash';

export type SessionShellKind = 'bash' | 'powershell';

const PWSH_NOTE = 'Runs in PowerShell 7+ (pwsh).';
const WINDOWS_POWERSHELL_NOTE =
  'Runs in Windows PowerShell 5.1 (powershell.exe), not PowerShell 7: `&&`, `||`, `?:` and `??` are unsupported, ' +
  'so chain with `cmd1; if ($?) { cmd2 }`. `>` and Out-File write UTF-16LE; pass `-Encoding utf8` when writing text files.';

/** 按执行阶段同一套解析告诉模型 PowerShell 版本：5.1 与 7 的语法和默认编码不同 */
function powerShellNote(resolve: () => { shell: string }): string | undefined {
  let shell: string;
  try {
    shell = resolve().shell;
  } catch {
    // 找不到 PowerShell 由执行阶段报错，建工具不能失败
    return undefined;
  }
  return /^pwsh(\.exe)?$/i.test(win32.basename(shell)) ? PWSH_NOTE : WINDOWS_POWERSHELL_NOTE;
}

export function resolveSessionShellKind(input: {
  platform: string;
  remote?: boolean;
  preference?: WindowsLocalShell;
}): SessionShellKind {
  return childProfileShell(input);
}

export function createSessionCommandTool(input: {
  cwd: string;
  platform?: NodeJS.Platform;
  remote?: boolean;
  preference?: WindowsLocalShell;
  operations?: BashOperations;
  /** 插件 session_open 注入的变量：只补本地 shell 里没有的键；远程 operations 忽略 */
  env?: Readonly<Record<string, string>>;
  /** 测试注入；缺省与执行阶段相同的 pi 解析顺序（pwsh 优先，回落 Windows PowerShell） */
  resolvePowerShell?: () => { shell: string };
  /** 测试注入；缺省按 WindowsBashProbe 找 Git Bash */
  resolveBashShell?: () => WindowsBashResolution;
}): ReturnType<typeof createBashToolDefinition> {
  const platform = input.platform ?? process.platform;
  const kind = resolveSessionShellKind({
    platform,
    remote: input.remote,
    preference: input.preference,
  });
  // Windows 本地 bash 显式指定探测到的 Git Bash：pi 自己只回退到 PATH 上第一个 bash.exe，
  // 装了 WSL 的机器上那就是 System32 的 WSL 启动器
  const bash =
    kind === 'bash' && platform === 'win32' && !input.remote && !input.operations
      ? (input.resolveBashShell ?? resolveWindowsBash)()
      : undefined;
  // 本地 POSIX bash：前台命令输出直写文件，转后台后重启时能脱离 worker 活下来（Windows 没有进程组 / setsid，照旧走管道）
  const local =
    kind === 'powershell'
      ? createLocalPowerShellOperations
      : platform === 'win32'
        ? () =>
            createLocalBashOperations(bash?.shellPath ? { shellPath: bash.shellPath } : undefined)
        : () => withFileBackedExec(createLocalBashOperations());
  // 远程 operations 由 ssh 执行器负责环境，不套本地硬化
  const hardened = withHardenedEnv(local(), kind, input.env);
  // 只找到 WSL bash：命令照常执行，但第一次的输出里标明当前不是 Git Bash
  const operations =
    input.operations ?? (bash?.wsl ? withFirstCallNotice(hardened, wslBashNotice()) : hardened);
  const options = { operations: withDetachableExec(operations) };
  if (kind === 'bash') return createBashToolDefinition(input.cwd, options);
  const definition = createPowerShellToolDefinition(input.cwd, options);
  const note = powerShellNote(input.resolvePowerShell ?? getPowerShellConfig);
  return note ? { ...definition, description: `${definition.description} ${note}` } : definition;
}
