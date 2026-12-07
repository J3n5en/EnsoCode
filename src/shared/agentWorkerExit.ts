/** worker 致命异常时同步落盘的记录（相对 ENSO_AGENT_DATA_DIR），Main 在 exit 时取走 */
export const AGENT_WORKER_CRASH_FILE = 'worker-crash.json';
/** 取走后的崩溃记录留档：下次崩溃覆盖，磁盘上最多两份（未取走的 + 已留档的） */
export const AGENT_WORKER_CRASH_REPORTED_FILE = 'worker-crash.reported.json';
/** Main 追加写的 worker 退出日志（相对 ENSO_AGENT_DATA_DIR） */
export const AGENT_WORKER_EXIT_LOG = 'worker-exits.log';
/** worker 吞下的逃逸取消异常（相对 ENSO_AGENT_DATA_DIR），用于观察发生次数 */
export const AGENT_WORKER_ABORT_LOG = 'worker-aborts.log';
/** worker 追加写的压缩取消日志（相对 ENSO_AGENT_DATA_DIR） */
export const AGENT_COMPACTION_LOG = 'compaction.log';
/** worker 追加写的轮次失败记录（相对 ENSO_AGENT_DATA_DIR），带会话/模型/轮次与堆栈 */
export const AGENT_TURN_FAILURES_LOG = 'turn-failures.log';
/** Main 追加写的模型服务商请求失败记录（相对 ENSO_AGENT_DATA_DIR），含数字状态码与脱敏后的响应体摘要 */
export const AGENT_PROVIDER_FAILURES_LOG = 'provider-failures.log';

export interface AgentWorkerCrash {
  pid: number;
  at: number;
  origin: string;
  message: string;
  stack?: string;
  rss?: number;
  heapUsed?: number;
}

export function parseAgentWorkerCrash(raw: unknown): AgentWorkerCrash | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.pid !== 'number' || typeof r.at !== 'number') return null;
  if (typeof r.origin !== 'string' || typeof r.message !== 'string') return null;
  const crash: AgentWorkerCrash = { pid: r.pid, at: r.at, origin: r.origin, message: r.message };
  if (typeof r.stack === 'string') crash.stack = r.stack;
  if (typeof r.rss === 'number') crash.rss = r.rss;
  if (typeof r.heapUsed === 'number') crash.heapUsed = r.heapUsed;
  return crash;
}

/** Windows 进程异常码：大退出码按无符号十六进制显示 */
const WINDOWS_EXIT_CODES: Record<number, string> = {
  3758096392: 'out of memory',
  3221225477: 'access violation',
  3221225725: 'stack overflow',
  3221226505: 'fatal error (fail-fast)',
  // 0xFFFF7003 crashpad：未启用崩溃上报时 native 崩溃以此码自杀，原始异常码丢失
  4294930435: 'native crash, crash handler not connected',
};

function formatExitCode(code: unknown): string {
  if (typeof code !== 'number' || !Number.isFinite(code)) return 'code=unknown';
  const unsigned = code >>> 0;
  if (code >= 0 && code < 0x10000) return `code=${code}`;
  const hex = `0x${unsigned.toString(16).toUpperCase()}`;
  const meaning = WINDOWS_EXIT_CODES[unsigned];
  return meaning ? `code=${hex} ${meaning}` : `code=${hex}`;
}

/** 栈帧截断上限：一行问题报告不该被一条超长路径撑爆 */
const FRAME_MAX_CHARS = 200;
/** 只在栈开头找首帧：真正的崩点和报错在最上面几行 */
const FRAME_SCAN_LINES = 12;

/** stack 的第一条 `at ...`：异常首行只说类型，指到崩点的是它 */
function firstStackFrame(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  for (const line of stack.split('\n', FRAME_SCAN_LINES)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('at ')) continue;
    const frame = trimmed.slice(3).trim();
    if (!frame) continue;
    return frame.length > FRAME_MAX_CHARS ? `${frame.slice(0, FRAME_MAX_CHARS - 1)}…` : frame;
  }
  return undefined;
}

/** 一行可读的退出原因：有崩溃记录就给异常首行 + 首帧栈，否则只有退出码 */
export function describeAgentWorkerExit(code: unknown, crash: AgentWorkerCrash | null): string {
  const exit = formatExitCode(code);
  if (!crash) return exit;
  const first = crash.message.split('\n', 1)[0].trim();
  const frame = firstStackFrame(crash.stack);
  const rss = crash.rss === undefined ? '' : `, rss=${Math.round(crash.rss / 1024 ** 2)}MB`;
  return `${crash.origin}: ${first}${frame ? ` (${frame})` : ''} (${exit}${rss})`;
}
