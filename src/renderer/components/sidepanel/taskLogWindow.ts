import type { TaskLogReadResult } from '@shared/taskLog';
import { formatTerminalOutput } from '@/lib/terminalText';

/** 渲染层日志滑动窗口内存上限（字节） */
export const TASK_LOG_WINDOW_MAX_BYTES = 4 * 1024 * 1024;
/** 单行视觉折叠阈值（字符），防止超长压缩输出拖垮布局 */
export const TASK_LOG_LINE_FOLD_CHARS = 2_000;

export type TaskLogSuccessPage = Extract<TaskLogReadResult, { ok: true }>;

export interface TaskLogChunk {
  startOffset: number;
  endOffset: number;
  rawText: string;
  startLine: number | null;
}

export interface TaskLogWindowState {
  chunks: TaskLogChunk[];
  windowStart: number;
  windowEnd: number;
  fileSize: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  capped: boolean;
}

export interface TaskLogDisplayLine {
  index: number;
  lineNumber: number | null;
  text: string;
}

export const EMPTY_TASK_LOG_WINDOW: TaskLogWindowState = {
  chunks: [],
  windowStart: 0,
  windowEnd: 0,
  fileSize: 0,
  hasMoreBefore: false,
  hasMoreAfter: false,
  capped: false,
};

function chunkFromPage(page: TaskLogSuccessPage): TaskLogChunk {
  return {
    startOffset: page.startOffset,
    endOffset: page.endOffset,
    rawText: page.text,
    startLine: page.startLine,
  };
}

/** 用单页结果重置整个窗口（首次加载、跳头、跳尾、搜索跳转） */
export function replaceTaskLogWindow(page: TaskLogSuccessPage): TaskLogWindowState {
  const chunk = chunkFromPage(page);
  return {
    chunks: page.text.length > 0 || page.fileSize === 0 ? [chunk] : [],
    windowStart: page.startOffset,
    windowEnd: page.endOffset,
    fileSize: page.fileSize,
    hasMoreBefore: page.hasMoreBefore,
    hasMoreAfter: page.hasMoreAfter,
    capped: page.capped,
  };
}

/** 向前拼接更早日志（仅在 page.endOffset === state.windowStart 时合并），超上限裁剪尾部 */
export function prependTaskLogPage(
  state: TaskLogWindowState,
  page: TaskLogSuccessPage,
  maxBytes: number = TASK_LOG_WINDOW_MAX_BYTES
): TaskLogWindowState {
  if (state.chunks.length === 0) return replaceTaskLogWindow(page);
  if (page.endOffset !== state.windowStart) return state;
  const chunks = [chunkFromPage(page), ...state.chunks];
  let windowEnd = state.windowEnd;
  let hasMoreAfter = state.hasMoreAfter || page.fileSize > windowEnd;
  while (chunks.length > 1 && windowEnd - page.startOffset > maxBytes) {
    chunks.pop();
    windowEnd = chunks[chunks.length - 1].endOffset;
    hasMoreAfter = true;
  }
  return {
    chunks,
    windowStart: page.startOffset,
    windowEnd,
    fileSize: Math.max(state.fileSize, page.fileSize),
    hasMoreBefore: page.hasMoreBefore,
    hasMoreAfter,
    capped: state.capped || page.capped,
  };
}

/** 向后追加更新日志（仅在 page.startOffset === state.windowEnd 时合并），超上限裁剪头部 */
export function appendTaskLogPage(
  state: TaskLogWindowState,
  page: TaskLogSuccessPage,
  maxBytes: number = TASK_LOG_WINDOW_MAX_BYTES
): TaskLogWindowState {
  if (state.chunks.length === 0) return replaceTaskLogWindow(page);
  if (page.startOffset !== state.windowEnd) {
    // 若文件被截断重写导致旧偏移失效，直接重置
    if (page.fileSize < state.windowEnd) return replaceTaskLogWindow(page);
    return state;
  }
  if (page.endOffset === page.startOffset) {
    return {
      ...state,
      fileSize: Math.max(state.fileSize, page.fileSize),
      hasMoreAfter: page.hasMoreAfter,
      capped: state.capped || page.capped,
    };
  }
  const chunks = [...state.chunks, chunkFromPage(page)];
  let windowStart = state.windowStart;
  let hasMoreBefore = state.hasMoreBefore;
  while (chunks.length > 1 && page.endOffset - windowStart > maxBytes) {
    chunks.shift();
    windowStart = chunks[0].startOffset;
    hasMoreBefore = windowStart > 0;
  }
  return {
    chunks,
    windowStart,
    windowEnd: page.endOffset,
    fileSize: Math.max(state.fileSize, page.fileSize),
    hasMoreBefore,
    hasMoreAfter: page.hasMoreAfter,
    capped: state.capped || page.capped,
  };
}

/**
 * 把窗口内的连续块拼成展示行：
 * 拼接原始字节解码文本后再剥 ANSI + 折叠裸 \r，跨 chunk 的流式进度行也能干净折叠。
 */
export function buildTaskLogLines(state: TaskLogWindowState): TaskLogDisplayLine[] {
  if (state.chunks.length === 0) return [];
  const raw = state.chunks.map((chunk) => chunk.rawText).join('');
  if (raw.length === 0) return [];
  const formatted = formatTerminalOutput(raw);
  const parts = formatted.split('\n');
  if (formatted.endsWith('\n') && parts.length > 0) parts.pop();
  const baseLine = state.chunks[0].startLine;
  return parts.map((text, index) => ({
    index,
    lineNumber: baseLine === null ? null : baseLine + index,
    text,
  }));
}

/**
 * 日志分页拉取的单飞闸：同一时刻只有一个读请求在飞。
 * 忙时到来的静默跟读记一笔，本次成功后补拉一次；本次失败则清掉待补，不连环重试，
 * 等下一次输出增长再触发。
 */
export class TaskLogFetchGate {
  private busy = false;
  private pendingFollow = false;

  get inFlight(): boolean {
    return this.busy;
  }

  tryAcquire(followWhenBusy: boolean): boolean {
    if (this.busy) {
      if (followWhenBusy) this.pendingFollow = true;
      return false;
    }
    this.busy = true;
    return true;
  }

  /** 释放闸；返回是否需要补一次静默跟读 */
  release(succeeded: boolean): boolean {
    this.busy = false;
    const again = succeeded && this.pendingFollow;
    this.pendingFollow = false;
    return again;
  }
}
