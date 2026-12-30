import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { conversationCwd } from '@shared/conversationCwd';
import { removeConversationArtifactDir } from '../../agent/artifacts/store';
import { forgetCursorSdkSession } from '../../agent/cursorSdk/sessionStore';
import { removeSessionTempDir } from '../../agent/sessionTempDir';
import { removeChildRuns } from './childRunCatalog';
import { removePastedTextFiles } from './pastedTextFiles';
import { yearArchiveCacheFile } from './yearInReview/archiveFileCache';

export interface RemoveConversationSessionFilesOptions {
  sessionDir: string;
  conversationId: string;
  sessionFile?: string;
  /** 换代保留下来的旧代 jsonl 路径列表；同样必须在 sessionDir 内才删 */
  previousSessionFiles?: readonly string[];
  /** scratch 会话的根目录；只删除其中 `<id>` 这一层，非法 id 或越界不删 */
  scratchRoot?: string;
  /** 系统 Temp 目录（默认 os.tmpdir()）；只删其下 `enso/<id>` 会话临时目录 */
  systemTemp?: string;
}

/**
 * 删除会话时连带清理磁盘上的 jsonl:
 * - 父会话文件(registry 的 sessionFile 与 previousSessionFiles,pi SessionManager 命名)
 * - coworker safe journal(`enso-<conversationId>__cw-*`,见 ensoSafeJournal 的命名规则:
 *   child sessionId `<parent>::cw-<id>` 经 sanitize 后 `::` → `__`)
 * - 上述 jsonl 在年度总结里的素材缓存(含脱敏后的用户原话)
 *
 * 全程 best-effort:文件被占用/缺失/目录不存在都不抛错。
 * sessionFile 必须落在 sessionDir 内(防路径穿越),否则拒绝删除。
 */
export function removeConversationSessionFiles(
  options: RemoveConversationSessionFilesOptions
): void {
  const root = path.resolve(options.sessionDir);
  const filesToRemove = [
    ...(options.sessionFile ? [options.sessionFile] : []),
    ...(options.previousSessionFiles ?? []),
  ];
  for (const candidate of filesToRemove) {
    const resolved = path.resolve(candidate);
    if (resolved.startsWith(`${root}${path.sep}`)) {
      try {
        rmSync(resolved, { force: true });
        rmSync(yearArchiveCacheFile(root, resolved), { force: true });
      } catch {}
    }
  }
  const sanitized = `${options.conversationId}::cw-`.replace(/[^A-Za-z0-9._-]/g, '_');
  const prefix = `enso-${sanitized}`;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    try {
      rmSync(path.join(root, entry), { force: true });
      rmSync(yearArchiveCacheFile(root, entry), { force: true });
    } catch {}
  }
  // 超长工具输出落盘目录：tool-output/<sessionId>，子会话为 <id>-child / <id>::cw-*
  const toolRoot = path.join(root, 'tool-output');
  let toolEntries: string[] = [];
  try {
    toolEntries = readdirSync(toolRoot);
  } catch {}
  const id = options.conversationId;
  for (const entry of toolEntries) {
    if (entry !== id && !entry.startsWith(`${id}-`) && !entry.startsWith(`${id}::`)) continue;
    try {
      rmSync(path.join(toolRoot, entry), { recursive: true, force: true });
    } catch {}
  }
  removePastedTextFiles(root, id);
  removeChildRuns(root, id);
  removeConversationArtifactDir(path.dirname(root), id);
  // Cursor SDK 本地副本：<agent 数据目录>/cursor-sdk-store/<会话> 与 sessions/cursor-sdk-sessions.json 条目
  forgetCursorSdkSession(root, path.dirname(root), id);
  // 未投递的完成通知：pending-notifications/<encodeURIComponent(sessionId)>.json
  const pendingRoot = path.join(root, 'pending-notifications');
  let pendingEntries: string[] = [];
  try {
    pendingEntries = readdirSync(pendingRoot);
  } catch {}
  for (const entry of pendingEntries) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(entry.replace(/\.json$/, ''));
    } catch {
      continue;
    }
    if (sessionId !== id && !sessionId.startsWith(`${id}::`) && !sessionId.startsWith(`${id}-`))
      continue;
    try {
      rmSync(path.join(pendingRoot, entry), { force: true });
    } catch {}
  }
  if (options.scratchRoot) removeScratchWorkspace(options.scratchRoot, options.conversationId);
  removeSessionTempDir(id, options.systemTemp);
}

/** 只删 scratch 根下 `<会话 id>` 这一层；id 非法时什么都不删 */
export function removeScratchWorkspace(scratchRoot: string, conversationId: string): void {
  const scratchDir = conversationCwd({
    kind: 'scratch',
    canonicalPath: scratchRoot,
    conversationId,
  });
  if (!scratchDir) return;
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {}
}
