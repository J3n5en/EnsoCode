import { readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import {
  AGENT_WORKER_CRASH_FILE,
  AGENT_WORKER_EXIT_LOG,
  type AgentWorkerCrash,
  parseAgentWorkerCrash,
} from '@shared/agentWorkerExit';
import { appendCappedLog } from '@shared/cappedLog';

export const AGENT_WORKER_SERVICE_NAME = 'enso-agent-worker';

/** utilityProcess 的 fork serviceName 出现在 child-process-gone 的 name；serviceName 是 Chromium 服务名 */
export function isAgentWorkerGone(details: { type: string; name?: string }): boolean {
  return details.type === 'Utility' && details.name === AGENT_WORKER_SERVICE_NAME;
}

/** 子进程输出的尾部缓冲：native 崩溃（如 V8 OOM）的遗言只出现在 stderr */
export function createOutputTail(maxBytes: number): { push(chunk: Buffer): void; text(): string } {
  let buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maxBytes) buffer = buffer.subarray(buffer.length - maxBytes);
    },
    text: () => buffer.toString('utf8'),
  };
}

/** 取走本 pid 留下的崩溃记录；他人的旧记录保留不动 */
export function takeAgentWorkerCrash(
  dataDir: string,
  pid: number | undefined
): AgentWorkerCrash | null {
  const file = path.join(dataDir, AGENT_WORKER_CRASH_FILE);
  let crash: AgentWorkerCrash | null;
  try {
    crash = parseAgentWorkerCrash(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
  if (!crash || crash.pid !== pid) return null;
  try {
    unlinkSync(file);
  } catch {}
  return crash;
}

/**
 * 打包后 stdout/stderr 不可见，退出原因只能靠这份日志事后查。
 * 强制写盘: 崩溃栈是这条日志存在的唯一理由,跟随可选的「记录应用日志」开关就等于现场被静默丢弃
 * ——worker-crash.json 读完即删,不会留下第二份。
 */
export function appendAgentWorkerExitLog(
  dataDir: string,
  text: string,
  maxBytes = 512 * 1024
): void {
  appendCappedLog(path.join(dataDir, AGENT_WORKER_EXIT_LOG), text, maxBytes, { force: true });
}
