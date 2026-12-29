import { existsSync } from 'node:fs';
import os from 'node:os';
import {
  agyBinaryNotFoundError,
  agyChildEnv,
  agyCommandArgs,
  agySupportsAcpFlag,
  locateAgyBinary,
} from './launch';
import { agySessionFor, evictAgySessionIfMatch, touchAgySession } from './registry';
import { type AgyHostMcp, type AgySession, openAgySession } from './session';
import { ensureAgyGeminiOverlay } from './subagentHook';
import { getAgyWorkerConfig } from './workerConfig';

type Opener = typeof openAgySession;
let opener: Opener = openAgySession;

export function setAgySessionOpener(next: Opener | undefined): void {
  opener = next ?? openAgySession;
}

export function openBoundAgySession(input: {
  ensoSessionId: string;
  cwd: string;
  sessionDir?: string;
  addDirs?: readonly string[];
  readRoots: () => readonly string[];
  clientVersion: string;
  resumeSessionId?: string;
  forkFromSessionId?: string;
  hostMcp?: AgyHostMcp;
  systemAppend?: string;
  isHostActivityBusy?: () => boolean;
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
  const exposed = input.hostMcp?.tools ?? [];
  const geminiDir = input.sessionDir
    ? ensureAgyGeminiOverlay({
        baseDir: input.sessionDir,
        hasSubagent: exposed.includes('subagent'),
        hasWorkflow: exposed.includes('workflow'),
        hasAskUser: exposed.includes('ask_user'),
        takeoverTools: config.takeoverTools,
        hasWebSearch: exposed.includes('web_search') || exposed.includes('web_search_exa'),
      })
    : undefined;
  const disableDefaultCustomizations = agySupportsAcpFlag(
    binary,
    '--include-default-customizations'
  );
  // agy 只在 session/new、session/resume 时拉一次 MCP 工具表：Enso 工具集或接管开关一变就换进程 resume。
  // systemAppend 不进 key：中途变了由 session 随下一轮指令重发，不为它换进程
  const tools = exposed.join(',');
  // 模型清单是账号的指纹：它一变说明账号换了，旧进程还拿着登录时的凭据；
  // 下一轮启动时换 key 让旧进程收尾退出、用新凭据 resume 同一个 agy 会话，用户无需重启 App。
  // 注意只有开新回合时才换 key，正在跑的回合绝不打断。
  const account = config.models.map((model) => model.id).join(',');
  const extraDirs = (input.addDirs ?? []).join('\n');
  return agySessionFor(
    input.ensoSessionId,
    `${binary}\0${config.skipPermissions}\0${config.takeoverTools}\0${disableDefaultCustomizations}\0${tools}\0${account}\0${geminiDir ?? ''}\0${extraDirs}`,
    async () => {
      let current: AgySession | undefined;
      let earlyInvalidated = false;
      const opened = await opener({
        command: binary,
        args: agyCommandArgs(config.skipPermissions, {
          disableDefaultCustomizations,
          ...(geminiDir ? { geminiDir } : {}),
          ...(input.addDirs && input.addDirs.length > 0 ? { addDirs: input.addDirs } : {}),
        }),
        cwd: input.cwd,
        env: agyChildEnv(process.env),
        clientVersion: input.clientVersion,
        readRoots: input.readRoots,
        takeoverTools: config.takeoverTools,
        resumeSessionId: input.resumeSessionId,
        ...(input.forkFromSessionId ? { forkFromSessionId: input.forkFromSessionId } : {}),
        ...(input.hostMcp ? { hostMcp: input.hostMcp } : {}),
        ...(input.systemAppend !== undefined ? { systemAppend: input.systemAppend } : {}),
        ...(input.isHostActivityBusy ? { isHostActivityBusy: input.isHostActivityBusy } : {}),
        onInvalidate: () => {
          if (current) evictAgySessionIfMatch(input.ensoSessionId, current);
          else earlyInvalidated = true;
        },
        onTouch: () => touchAgySession(input.ensoSessionId),
      });
      current = opened;
      if (earlyInvalidated) evictAgySessionIfMatch(input.ensoSessionId, opened);
      return opened;
    }
  );
}
