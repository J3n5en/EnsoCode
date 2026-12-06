import {
  isProjectedTextTruncated,
  type ProjectedFileChange,
  type SessionChangeSnapshots,
} from '@shared/types/fileChanges';
import { toWorkspaceRelativePath, usesBackslashSeparator } from '@/components/chat/markdownLinks';
import { formatHunkPatch, formatTextPatch, revertHunks } from './revertHunks';

export interface EditBlock {
  oldText: string;
  newText: string;
  /** 文本被投影截断，只能当预览，不能逆推会话基线 */
  truncated?: true;
}

export interface SessionChangeTool {
  path: string;
  edits: EditBlock[] | null;
  writeContent: string | null;
  /** apply_patch 的单个实际落盘操作；每个 path 独立一项 */
  fileChange?: ProjectedFileChange | null;
}

export interface SessionChangeFile {
  path: string;
  oldText: string;
  newText: string;
}

/** 主路径还原失败时按次显示。每段是一份 unified diff 文本。 */
export interface SessionChangePatchFile {
  path: string;
  patches: string[];
}

/** 逐项引用比较：流式重建 timeline 时 tools 内容未变则复用旧引用，避免下游读盘/解析 diff 重跑 */
export function sameTools(prev: SessionChangeTool[], next: SessionChangeTool[]): boolean {
  return (
    prev.length === next.length &&
    prev.every(
      (tool, i) =>
        tool.path === next[i].path &&
        tool.edits === next[i].edits &&
        tool.writeContent === next[i].writeContent &&
        tool.fileChange === next[i].fileChange
    )
  );
}

export function sameRecord<T>(prev: Record<string, T>, next: Record<string, T>): boolean {
  const keys = Object.keys(next);
  return keys.length === Object.keys(prev).length && keys.every((key) => prev[key] === next[key]);
}

export function reconstructOld(current: string, blocks: EditBlock[]): string | null {
  let text = current;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const { oldText, newText } = blocks[i];
    // 只拿到 32K 预览时 indexOf 定位不到，插回去的会是错误基线
    if (blockTruncated(blocks[i])) return null;
    // 纯删除没有可匹配的新文本，indexOf('') 恒为 0 会把删掉的内容插到开头；
    // 只有文本已空时删除位置才唯一，其余情况放弃还原，避免错误 old 被当快照落盘。
    if (newText === '' && text !== '') return null;
    const idx = text.indexOf(newText);
    if (idx === -1) return null;
    text = text.slice(0, idx) + oldText + text.slice(idx + newText.length);
  }
  return text;
}

function blockTruncated(block: EditBlock): boolean {
  return (
    block.truncated === true ||
    isProjectedTextTruncated(block.oldText) ||
    isProjectedTextTruncated(block.newText)
  );
}

/**
 * 改动路径折成工作区相对路径，供打开、还原、读盘共用。
 * 分隔符判定只在这里做一次（见 usesBackslashSeparator）：POSIX 文件名允许 `\`，
 * 无条件替换会把 `dir/file\ x.txt` 改写成 `dir/file/ x.txt` 这种不存在的路径。
 */
export function toChangeRelativePath(raw: string, workspaceRoot?: string): string | null {
  return toWorkspaceRelativePath(raw, workspaceRoot, {
    backslashSeparator: usesBackslashSeparator(raw, workspaceRoot),
  });
}

/**
 * 同一个物理文件在 apply_patch 里可能写成相对路径、绝对路径或反斜杠路径。
 * 工作区内的绝对路径按根折成相对路径；工作区外保留绝对路径，只统一盘符大小写。
 *
 * `\` 只在 Windows 文件系统上才是分隔符（见 usesBackslashSeparator）：POSIX 文件名允许
 * `\`，无条件替换会把 `dir/file\ x.txt` 改写成 `dir/file/ x.txt` 这种不存在的路径，
 * 之后按它打开/还原都定位失败。
 */
export function normalizeChangePath(raw: string, workspaceRoot?: string): string {
  const relative = toChangeRelativePath(raw, workspaceRoot);
  if (relative) return relative;
  const backslashSeparator = usesBackslashSeparator(raw, workspaceRoot);
  const absolute = backslashSeparator ? raw.replace(/\\/g, '/') : raw;
  return /^[a-z]:\//i.test(absolute) ? absolute[0].toLowerCase() + absolute.slice(1) : absolute;
}

/**
 * 投影把文件前后文本裁到 32K 时只留一个合并的 truncated 标记，这里按长度拆回两侧：
 * 旧消息没有逐侧标记，靠长度仍能判断哪一侧被裁。两侧长度都看不出被裁时保守按都不可信处理。
 */
function usableTexts(change: ProjectedFileChange): {
  oldText: string | null;
  newText: string | null;
} {
  const oldTruncated = isProjectedTextTruncated(change.oldText);
  const newTruncated = isProjectedTextTruncated(change.newText);
  const unknown = change.truncated === true && !oldTruncated && !newTruncated;
  return {
    oldText: oldTruncated || unknown ? null : change.oldText,
    newText: newTruncated || unknown ? null : change.newText,
  };
}

/** 同一个文件可能被读过多次；按时间线里出现过的原始写法取第一次读到的内容 */
function currentTextOf(
  path: string,
  tools: SessionChangeTool[],
  currentByPath: Record<string, string | null>
): string | null | undefined {
  for (const tool of tools) {
    if (Object.hasOwn(currentByPath, tool.path)) return currentByPath[tool.path];
  }
  return Object.hasOwn(currentByPath, path) ? currentByPath[path] : undefined;
}

/** 会话里有过把该文件整份写成空内容的记录 */
function wroteEmptyContent(tools: SessionChangeTool[]): boolean {
  return tools.some((tool) => tool.writeContent === '');
}

export function aggregateSessionChanges(input: {
  tools: SessionChangeTool[];
  snapshots: SessionChangeSnapshots;
  currentByPath: Record<string, string | null>;
  /** 工作区根：把绝对路径折成相对路径，同一文件的不同写法才能合成一条 */
  workspaceRoot?: string;
}): {
  files: SessionChangeFile[];
  snapshots: SessionChangeSnapshots;
  incompletePaths?: string[];
  /** 会话新建的文件：第一笔物理操作就是 add，基线只能是空文件（还原即删除） */
  createdPaths?: string[];
  /** 基线还原失败、但每一笔截断的 apply_patch 都有 hunks 时，按时间顺序分段 */
  patchFiles?: SessionChangePatchFile[];
} {
  const byPath = new Map<string, SessionChangeTool[]>();
  for (const tool of input.tools) {
    if (!tool.path) continue;
    const path = normalizeChangePath(tool.path, input.workspaceRoot);
    const list = byPath.get(path) ?? [];
    if (list.length === 0) byPath.set(path, list);
    list.push(tool);
  }

  // 旧快照按 apply_patch 的原始写法落盘（绝对路径、反斜杠）：读入时统一到归一化 key。
  // 旧 key 按首次出现的顺序写入，先出现的那条才是会话初始状态；后来的字符串只是中途状态。
  // 先出现的 null 若是旧逻辑误判，下面按时间线重算会撤销它。
  const snapshots: SessionChangeSnapshots = {};
  for (const [key, value] of Object.entries(input.snapshots)) {
    const path = normalizeChangePath(key, input.workspaceRoot);
    if (!Object.hasOwn(snapshots, path)) snapshots[path] = value;
  }

  const files: SessionChangeFile[] = [];
  const patchFiles: SessionChangePatchFile[] = [];
  const incompletePaths = new Set<string>();
  const createdPaths = new Set<string>();
  for (const [path, tools] of byPath) {
    const current = currentTextOf(path, tools, input.currentByPath);
    const changes = tools.flatMap((tool) => (tool.fileChange ? [tool.fileChange] : []));
    const lastOperation = [...tools]
      .reverse()
      .find((tool) => tool.fileChange || tool.writeContent != null || tool.edits?.length);
    const lastChange = lastOperation?.fileChange ?? null;
    const firstTexts = changes[0] ? usableTexts(changes[0]) : null;
    const lastTexts = lastChange ? usableTexts(lastChange) : null;
    const snapshot = snapshots[path];

    // 基线 = 会话开始时该文件的内容。字符串快照最权威。
    // 否则用第一笔 apply_patch 的完整 oldText；它被截断时从当前全文按 hunks 倒推。
    // 再倒推第一笔 apply_patch 之前的 edit。中途的 oldText 不能冒充会话初始状态。
    const firstChangeIndex = tools.findIndex((tool) => tool.fileChange);
    const leading = firstChangeIndex === -1 ? tools : tools.slice(0, firstChangeIndex);
    const leadingEdits = leading.flatMap((tool) => tool.edits ?? []);
    const firstOldMissing =
      changes[0] != null && changes[0].type !== 'add' && firstTexts?.oldText == null;
    let anchor = changes[0]
      ? changes[0].type === 'add'
        ? ''
        : (firstTexts?.oldText ?? null)
      : typeof current === 'string'
        ? current
        : null;
    if (firstOldMissing && typeof current === 'string' && firstChangeIndex !== -1) {
      const recovered = revertToAnchor(tools, firstChangeIndex, current);
      if (recovered != null) anchor = recovered;
    }
    const baselineTruncated =
      (firstOldMissing && anchor == null) || leadingEdits.some(blockTruncated);
    let oldText: string | null = typeof snapshot === 'string' ? snapshot : null;
    if (oldText == null && !baselineTruncated) {
      if (leadingEdits.length > 0)
        oldText = anchor == null ? null : reconstructOld(anchor, leadingEdits);
      else if (leading.some((tool) => tool.writeContent != null)) oldText = '';
      // 全新文件的基线就是空文件；截断只让预览变短，不该把这类路径判成基线不可知
      else oldText = anchor;
    }

    const newText: string | null =
      typeof current === 'string'
        ? current
        : (lastTexts?.newText ?? lastOperation?.writeContent ?? null);

    if (oldText != null && newText != null) {
      // 空文件写入：write('') 的基线是假定的 ''，于是 old/new 都是 ''，「新旧相等」只说明这次写进去
      // 的字节是空的，不说明文件没变 —— 会话新建的空文件会在这条判断下从列表里彻底消失，与文件名
      // 语言无关。判定回到记录本身：会话写过这个文件就别吞。反过来也不能把所有空内容都当成变化，
      // 所以只有这条 write('') 记录存在时才列（第一次聚合会把 '' 落成快照，快照字符串也挡不住它）；
      // 没有这条记录时，新旧相等仍按没变化处理。
      if (oldText === newText && changes.length === 0 && !wroteEmptyContent(tools)) continue;
      snapshots[path] = oldText;
      if (firstChangeIndex === 0 && changes[0].type === 'add' && oldText === '') {
        createdPaths.add(path);
      }
      files.push({ path, oldText, newText });
      continue;
    }

    const segments = degradedPatches(tools, path);
    if (segments) {
      patchFiles.push({ path, patches: segments });
      continue;
    }

    // 旧逻辑把「只有新文本被截断」也写成 null；只要这次能算出完整基线就撤销它
    if (oldText == null) {
      if (snapshot === undefined && baselineTruncated) snapshots[path] = null;
      if (snapshot === null || baselineTruncated) incompletePaths.add(path);
      continue;
    }
    if (newText == null) {
      if (lastChange != null && lastTexts?.newText == null) incompletePaths.add(path);
    }
  }

  return {
    files,
    snapshots,
    ...(incompletePaths.size > 0 ? { incompletePaths: [...incompletePaths] } : {}),
    ...(createdPaths.size > 0 ? { createdPaths: [...createdPaths] } : {}),
    ...(patchFiles.length > 0 ? { patchFiles } : {}),
  };
}

/** 从当前全文倒推到第一笔 apply_patch 之前。对不上或遇到 write 就放弃。 */
function revertToAnchor(
  tools: SessionChangeTool[],
  firstChangeIndex: number,
  current: string
): string | null {
  let text = current;
  for (let index = tools.length - 1; index >= firstChangeIndex; index -= 1) {
    const tool = tools[index];
    if (!tool) return null;
    if (tool.writeContent != null) return null;
    if (tool.edits?.length) {
      if (tool.edits.some(blockTruncated)) return null;
      const previous = reconstructOld(text, tool.edits);
      if (previous == null) return null;
      text = previous;
    }
    const change = tool.fileChange;
    if (!change) continue;
    const texts = usableTexts(change);
    if (texts.oldText != null) {
      if (texts.newText != null && texts.newText !== text) return null;
      text = texts.oldText;
      continue;
    }
    if (change.type === 'update' && change.hunks?.length) {
      const previous = revertHunks(text, change.hunks);
      if (previous == null) return null;
      text = previous;
      continue;
    }
    return null;
  }
  return text;
}

/**
 * 只在这条路径全是 apply_patch、且至少一笔带 hunks 时按次分段。
 * 混有 edit 或 write 时分段会漏掉那些改动，返回 null，调用方保持原来的截断提示。
 *
 * 补丁头用调用方已归一化的 `path`，和 files/patchFiles 的行标签同一套判定：
 * 同一份数据不能一处折成相对路径、另一处留原始绝对路径或反斜杠写法。
 */
function degradedPatches(tools: SessionChangeTool[], path: string): string[] | null {
  const fileOnly = tools.every(
    (tool) => tool.fileChange != null && !tool.edits?.length && tool.writeContent == null
  );
  if (!fileOnly || !tools.some((tool) => (tool.fileChange?.hunks?.length ?? 0) > 0)) return null;
  const patches: string[] = [];
  for (const tool of tools) {
    const change = tool.fileChange;
    if (!change) continue;
    if (change.hunks?.length) {
      patches.push(formatHunkPatch(path, change.hunks));
      continue;
    }
    const texts = usableTexts(change);
    if (texts.oldText != null && texts.newText != null) {
      if (texts.oldText === texts.newText) continue;
      const patch = formatTextPatch(path, texts.oldText, texts.newText);
      if (!patch) return null;
      patches.push(patch);
      continue;
    }
    return null;
  }
  return patches.length > 0 ? patches : null;
}
