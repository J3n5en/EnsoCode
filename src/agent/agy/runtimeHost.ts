import { existsSync } from 'node:fs';
import os from 'node:os';
import { agyBinaryNotFoundError, agyChildEnv, agyCommandArgs, locateAgyBinary } from './launch';
import { agySessionFor } from './registry';
import { type AgyHostMcp, type AgySession, openAgySession } from './session';
import { getAgyWorkerConfig } from './workerConfig';

type Opener = typeof openAgySession;
let opener: Opener = openAgySession;

export function setAgySessionOpener(next: Opener | undefined): void {
  opener = next ?? openAgySession;
}

export function openBoundAgySession(input: {
  ensoSessionId: string;
  cwd: string;
  readRoots: () => readonly string[];
  clientVersion: string;
  resumeSessionId?: string;
  hostMcp?: AgyHostMcp;
  systemAppend?: string;
}): Promise<AgySession> {
  const config = getAgyWorkerConfig();
  const located = locateAgyBinary({
    configured: config.binaryPath,
    env: process.env,
    home: os.homedir(),
    exists: existsSync,
  });
  if (!located.ok) throw new Error(agyBinaryNotFoundError(located));
  const binary = located.path;
  // agy 只在 session/new、session/resume 时拉一次 MCP 工具表：Enso 工具集一变就换进程 resume。
  // systemAppend 不进 key：中途变了由 session 随下一轮指令重发，不为它换进程
  const tools = input.hostMcp?.tools.join(',') ?? '';
  // 模型清单是账号的指纹：它一变说明账号换了，旧进程还拿着登录时的凭据；
  // 下一轮启动时换 key 让旧进程收尾退出、用新凭据 resume 同一个 agy 会话，用户无需重启 App。
  // 注意只有开新回合时才换 key，正在跑的回合绝不打断。
  const account = config.models.map((model) => model.id).join(',');
  return agySessionFor(
    input.ensoSessionId,
    `${binary}\0${config.skipPermissions}\0${tools}\0${account}`,
    () =>
      opener({
        command: binary,
        args: agyCommandArgs(config.skipPermissions),
        cwd: input.cwd,
        env: agyChildEnv(process.env),
        clientVersion: input.clientVersion,
        readRoots: input.readRoots,
        resumeSessionId: input.resumeSessionId,
        ...(input.hostMcp ? { hostMcp: input.hostMcp } : {}),
        ...(input.systemAppend !== undefined ? { systemAppend: input.systemAppend } : {}),
      })
  );
}
