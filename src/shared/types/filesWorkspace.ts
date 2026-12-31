export interface FilesDirEntry {
  name: string;
  kind: 'file' | 'dir';
  /** 被 .gitignore 忽略；非 Git 仓库或无法判断时省略 */
  ignored?: boolean;
}

export type FilesListResult = { ok: true; entries: FilesDirEntry[] } | { ok: false; error: string };

export type FilesReadRelResult = { ok: true; content: string } | { ok: false; error: string };

export type FilesReadImageResult = { ok: true; dataUrl: string } | { ok: false; error: string };

export interface FilesOpenRequest {
  conversationId: string;
  projectId: string;
  rel: string;
  line?: number;
  column?: number;
}

export interface FilesOpenContextRequest extends FilesOpenRequest {
  itemId: string;
}

export type FilesOpenResult =
  | { ok: true; target: 'internal'; viewer: 'text' | 'markdown' | 'image'; rel: string }
  | { ok: true; target: 'handled' }
  | { ok: false; error: string };

export type FilesFetchRemoteImageResult =
  | { ok: true; dataUrl: string }
  | { ok: false; error: string };

export type FilesWriteResult = { ok: true } | { ok: false; error: string };

export type FilesMutateResult = { ok: true; rel?: string } | { ok: false; error: string };

/** 聊天文件链接查询：工作区相对路径，或本机绝对路径（绝对路径也只按 Main 的权威项目根归属） */
export type FilesLinkQuery = { rel: string } | { abs: string };

/** 聊天文件链接批量判定：结果与 links 等长，null = 哪都找不到 */
export interface FilesResolveLinksRequest {
  conversationId: string;
  projectId: string;
  links: FilesLinkQuery[];
}

/** 文件归属：当前会话工作区，或另一个已注册项目（含它的 worktree） */
export type FilesLinkResolution =
  | { scope: 'workspace'; rel: string; kind: 'file' | 'dir' }
  | {
      scope: 'project';
      projectId: string;
      rel: string;
      kind: 'file' | 'dir';
      /** 命中 worktree 时为它的会话 id：renderer 据此切到同一工作区再打开 */
      worktreeConversationId?: string;
    }
  /** 多个项目都有这个相对路径：不猜，交回 renderer 提示用户 */
  | { scope: 'ambiguous'; projectIds: string[] };

export type FilesResolveLinksResult =
  | { ok: true; items: (FilesLinkResolution | null)[] }
  | { ok: false; error: string };

export type FilesAbsResult =
  | { ok: true; abs: string; fileUrl: string; local: true }
  | { ok: true; abs: string; fileUrl?: undefined; local: false }
  | { ok: false; error: string };

export type FilesWatchResult = { ok: true } | { ok: false; error: string };

export interface FilesWatchEvent {
  conversationId: string;
  rel: string;
  type: 'change' | 'rename';
}

export interface FilesTreeWatchRequest {
  conversationId: string;
  projectId: string;
  /** 工作区相对目录，空串表示工作区根 */
  dirs: string[];
}

export interface FilesTreeWatchEvent {
  conversationId: string;
  type: 'change';
}

export interface FilesWorkspaceRequest {
  conversationId: string;
  projectId: string;
  rel?: string;
}

export type FilesSearchMode = 'names' | 'content';

export interface FilesSearchRequest {
  conversationId: string;
  projectId: string;
  query: string;
  mode: FilesSearchMode;
  maxResults?: number;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

export interface FilesSearchNameHit {
  relativePath: string;
  name: string;
}

export interface FilesSearchContentHit {
  relativePath: string;
  line: number;
  column: number;
  matchLength: number;
  content: string;
}

export type FilesSearchResult =
  | { ok: true; mode: 'names'; hits: FilesSearchNameHit[] }
  | { ok: true; mode: 'content'; hits: FilesSearchContentHit[]; truncated: boolean }
  | { ok: false; error: string };
