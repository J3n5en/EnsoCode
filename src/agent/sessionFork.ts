import { PLUGIN_MESSAGE_TYPE } from '@shared/extensionPlugins/protocol';

export type SessionForkResult =
  | { ok: true; sessionFile: string }
  | { ok: false; error: 'anchor-not-found' | 'branch-not-persisted' };

export type ForkBranchEntry = {
  id: string;
  type: string;
  customType?: string;
  message?: {
    role: string;
    content?: unknown;
    toolCallId?: string;
  };
};

/** 轮次输入：用户消息或插件投递，都开启新一轮并进入模型上下文 */
export function isTurnInputEntry(entry: Omit<ForkBranchEntry, 'id'>): boolean {
  return entry.type === 'custom_message'
    ? entry.customType === PLUGIN_MESSAGE_TYPE
    : entry.type === 'message' && entry.message?.role === 'user';
}

/**
 * 分叉叶子：锚点所在轮的最后一条上下文条目（message / custom_message），与原会话该轮结束时的上下文一致；
 * 之后才发生的压缩、切模型等不带上。压缩点不扩。
 */
export function resolveForkLeafId(
  branch: readonly ForkBranchEntry[],
  anchor: { entryId: string } | { turnIndexFromEnd: number }
): string | undefined {
  let start = -1;
  if ('entryId' in anchor) {
    start = branch.findIndex((entry) => entry.id === anchor.entryId);
    if (start < 0) return undefined;
    if (branch[start]?.type === 'compaction') return branch[start].id;
  } else {
    const inputs = branch.filter(isTurnInputEntry);
    const input = inputs[inputs.length - 1 - anchor.turnIndexFromEnd];
    if (!input) return undefined;
    start = branch.indexOf(input);
  }
  let leaf = start;
  for (let i = start + 1; i < branch.length && !isTurnInputEntry(branch[i]); i++) {
    if (branch[i].type === 'message' || branch[i].type === 'custom_message') leaf = i;
  }
  return branch[leaf]?.id;
}

/**
 * 运行中只拒绝「叶子落在最后一轮，且这一轮还没写完」。
 * 没写完：最后一条轮次输入之后没有 assistant / 上下文消息，或 assistant 里的 toolCall 没有对应 toolResult。
 * 当前用户消息还没落盘时，磁盘上的最后一轮是上一轮完整轮，可以分叉。idle 不拦。
 */
export function leafInOpenTurn(
  status: string,
  branch: readonly ForkBranchEntry[],
  leafId: string
): boolean {
  if (status !== 'running') return false;
  let lastInput = -1;
  for (let i = 0; i < branch.length; i++) {
    if (isTurnInputEntry(branch[i])) lastInput = i;
  }
  if (lastInput < 0) return false;
  const leafIndex = branch.findIndex((entry) => entry.id === leafId);
  if (leafIndex < lastInput) return false;
  let hasContext = false;
  const calls: string[] = [];
  const results = new Set<string>();
  for (let i = lastInput + 1; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type !== 'message' && entry.type !== 'custom_message') continue;
    hasContext = true;
    const message = entry.message;
    if (!message || entry.type !== 'message') continue;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part || typeof part !== 'object') continue;
        const block = part as { type?: string; id?: string; toolCallId?: string };
        if (block.type !== 'toolCall') continue;
        calls.push(block.id ?? block.toolCallId ?? '');
      }
    }
    if (message.role === 'toolResult' && message.toolCallId) results.add(message.toolCallId);
  }
  if (!hasContext) return true;
  return calls.some((id) => !id || !results.has(id));
}

export function branchSessionAtLeaf(
  manager: {
    createBranchedSession(leafId: string): string | undefined;
    getEntry(id: string): { id: string } | undefined;
  },
  leafId: string
): SessionForkResult {
  if (!manager.getEntry(leafId)) return { ok: false, error: 'anchor-not-found' };
  const sessionFile = manager.createBranchedSession(leafId);
  if (!sessionFile) return { ok: false, error: 'branch-not-persisted' };
  return { ok: true, sessionFile };
}

/**
 * pi 的 createBranchedSession 会就地改当前 SessionManager（sessionFile + 内存树）。
 * 必须先打开源 jsonl 副本再分叉，否则源会话被吃掉。
 */
export function branchSessionFromPersistedFile(
  source: {
    getSessionFile(): string | undefined;
    getEntry(id: string): { id: string } | undefined;
  },
  leafId: string,
  openCopy: (sessionFile: string) => {
    createBranchedSession(leafId: string): string | undefined;
    getEntry(id: string): { id: string } | undefined;
  }
): SessionForkResult {
  const sessionFile = source.getSessionFile();
  if (!sessionFile || !source.getEntry(leafId)) return { ok: false, error: 'anchor-not-found' };
  return branchSessionAtLeaf(openCopy(sessionFile), leafId);
}
