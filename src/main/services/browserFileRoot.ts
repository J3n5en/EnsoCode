import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertAllowedUrl } from '@shared/browser/urlPolicy';
import { isUuid } from '@shared/builtinAgents';
import { conversationCwd } from '@shared/conversationCwd';

/** 允许解析本机文件根的项目类型：local（含缺省）、秘书工作区与 Bot 工作区；SSH 等仍拒绝 */
const LOCAL_FILE_ROOT_KINDS = new Set(['local', 'secretary', 'bot-home']);

export function pickBrowserFileRoot(input: {
  conversation?: {
    conversationId?: string;
    projectId: string;
    lifecycle: string;
    bot?: { botId: string; chatId: string | null };
  };
  project?: { projectId: string; state: string; kind?: string; canonicalPath: string };
  worktree?: { projectId: string; path: string };
}): string | null {
  const { conversation, project, worktree } = input;
  if (
    !conversation ||
    conversation.lifecycle === 'ended' ||
    project?.state !== 'active' ||
    conversation.projectId !== project.projectId
  )
    return null;
  if (project.kind === 'scratch') {
    if (!conversation.conversationId) return null;
    return conversationCwd({
      kind: 'scratch',
      canonicalPath: project.canonicalPath,
      conversationId: conversation.conversationId,
    });
  }
  if (project.kind !== undefined && !LOCAL_FILE_ROOT_KINDS.has(project.kind)) return null;
  if (project.kind === 'bot-home') {
    const bot = conversation.bot;
    if (bot && (!isUuid(bot.botId) || (bot.chatId !== null && !isUuid(bot.chatId)))) return null;
  }
  if (worktree && worktree.projectId !== project.projectId) return null;
  return (
    conversationCwd({
      kind: project.kind,
      canonicalPath: project.canonicalPath,
      conversationId: conversation.conversationId ?? '',
      // bot-home 是工作区根，不随 worktree 漂移；错配 worktree 已在上面拒绝
      worktreePath: project.kind === 'bot-home' ? undefined : worktree?.path,
    }) ?? null
  );
}

let resolveRoot: (conversationId: string) => string | null = () => null;

export function setBrowserFileRootResolver(resolver: typeof resolveRoot): void {
  resolveRoot = resolver;
}

export function resolveLocalCwdForBrowser(conversationId: string): string | null {
  return resolveRoot(conversationId);
}

/** 共享策略只做词法校验；每个特权文件请求还必须通过 realpath 校验。 */
export function assertBrowserUrl(raw: string, fileRoot?: string): URL {
  const url = assertAllowedUrl(raw, { fileRoot });
  if (url.protocol !== 'file:') return url;
  try {
    const root = realpathSync(fileRoot as string);
    const target = realpathSync(fileURLToPath(url));
    const rel = relative(root, target);
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      !statSync(target).isFile()
    ) {
      throw new Error('Outside workspace');
    }
  } catch {
    throw new Error('Security restriction: file URL is not an existing workspace file.');
  }
  return url;
}
