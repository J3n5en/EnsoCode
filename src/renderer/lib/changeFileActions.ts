import type { FileDiffMetadata } from '@pierre/diffs';

/** Changes 会话列表文件头的右键动作；渲染层与菜单条目共用这一份 id */
export type ChangeFileActionId =
  | 'toggle'
  | 'copyPath'
  | 'copyRelativePath'
  | 'copyName'
  | 'copyDiff'
  | 'reveal'
  | 'open'
  | 'discard';

export interface ChangeFileMenuItem {
  id: ChangeFileActionId;
  label: string;
  variant?: 'destructive';
}

/** 'separator' 即菜单分隔线：顺序只在 changeFileMenuItems 里定义一次 */
export type ChangeFileMenuEntry = ChangeFileMenuItem | 'separator';

/** 还原一个文件的会话改动：删除会话新建的文件，或把原文写回 */
export type ChangeFileDiscard = { kind: 'delete' } | { kind: 'restore'; content: string };

/** 模型写的路径可能用任一种分隔符，也可能只有文件名 */
export function changeFileName(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return path.slice(cut + 1) || path;
}

/**
 * 还原动作只在这份基线可信时给出：会话新建的文件（apply_patch add）删除，
 * 有原文的回写原文。基线被截断、或写工具把未知的原内容当成空串时返回 null——
 * 宁可不提供入口，也不拿猜出来的内容覆盖磁盘。
 */
export function changeFileDiscard(input: {
  created: boolean;
  oldText: string;
  incomplete: boolean;
}): ChangeFileDiscard | null {
  if (input.incomplete) return null;
  if (input.created) return { kind: 'delete' };
  if (input.oldText === '') return null;
  return { kind: 'restore', content: input.oldText };
}

export function changeFileMenuItems(input: {
  collapsed: boolean;
  /** 工作区内相对路径；null = 会话改动落在工作区外，没有相对路径可复制，也不能在面板里打开 */
  rel: string | null;
  /** 平台化的「在文件管理器中显示」文案；null = 不提供该动作（SSH 项目、或路径无法定位） */
  revealLabel: string | null;
  canOpen: boolean;
  discard: ChangeFileDiscard | null;
  t: (key: string) => string;
}): ChangeFileMenuEntry[] {
  const { t } = input;
  const entries: ChangeFileMenuEntry[] = [
    { id: 'toggle', label: t(input.collapsed ? 'Expand diff' : 'Collapse diff') },
    'separator',
    { id: 'copyPath', label: t('Copy Path') },
  ];
  if (input.rel) entries.push({ id: 'copyRelativePath', label: t('Copy Relative Path') });
  entries.push(
    { id: 'copyName', label: t('Copy file name') },
    { id: 'copyDiff', label: t('Copy Diff') }
  );
  if (input.revealLabel || input.canOpen) {
    entries.push('separator');
    if (input.revealLabel) entries.push({ id: 'reveal', label: input.revealLabel });
    if (input.canOpen) entries.push({ id: 'open', label: t('Open file') });
  }
  if (input.discard) {
    entries.push('separator', {
      id: 'discard',
      label: t(input.discard.kind === 'delete' ? 'Delete file' : 'Discard changes'),
      variant: 'destructive',
    });
  }
  return entries;
}

type IoResult = { ok: true } | { ok: false; error: string };

/**
 * 执行还原。diff 展示的是会话基线 → 读盘时的内容，确认时磁盘可能已被用户或别的会话改过：
 * 先重读，与展示的 newText 不一致就拒绝（error 'changed'），只丢掉用户看到的那份改动。
 * 读不到时只有「文件确实不存在」才能安全写回原文，用独占新建判定；删除则一律拒绝。
 */
export async function discardChangeFile(
  action: ChangeFileDiscard,
  shown: string,
  io: {
    read: () => Promise<string | null>;
    write: (content: string) => Promise<IoResult>;
    remove: () => Promise<IoResult>;
    create: () => Promise<IoResult>;
  }
): Promise<IoResult> {
  const current = await io.read();
  if (current === null) {
    if (action.kind === 'delete') return { ok: false, error: 'changed' };
    const created = await io.create();
    if (!created.ok) return created.error === 'exists' ? { ok: false, error: 'changed' } : created;
    return io.write(action.content);
  }
  if (current !== shown) return { ok: false, error: 'changed' };
  return action.kind === 'delete' ? io.remove() : io.write(action.content);
}

const NO_NEWLINE = '\\ No newline at end of file';

function pushLine(out: string[], prefix: string, line: string | undefined): void {
  if (line === undefined) return;
  if (line.endsWith('\n')) {
    out.push(`${prefix}${line.slice(0, -1)}`);
    return;
  }
  out.push(`${prefix}${line}`, NO_NEWLINE);
}

/** 把 CodeView 已经算好的 hunk 还原成 unified diff 文本，供「复制 Diff」用 */
export function changeDiffText(fileDiff: FileDiffMetadata): string {
  const out = [`--- a/${fileDiff.name}`, `+++ b/${fileDiff.name}`];
  for (const hunk of fileDiff.hunks) {
    out.push(
      hunk.hunkSpecs?.trim() ??
        `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`
    );
    for (const segment of hunk.hunkContent) {
      if (segment.type === 'context') {
        for (let i = 0; i < segment.lines; i++) {
          pushLine(out, ' ', fileDiff.deletionLines[segment.deletionLineIndex + i]);
        }
        continue;
      }
      for (let i = 0; i < segment.deletions; i++) {
        pushLine(out, '-', fileDiff.deletionLines[segment.deletionLineIndex + i]);
      }
      for (let i = 0; i < segment.additions; i++) {
        pushLine(out, '+', fileDiff.additionLines[segment.additionLineIndex + i]);
      }
    }
  }
  return `${out.join('\n')}\n`;
}
