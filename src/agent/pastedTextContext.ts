import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { PASTED_TEXT_FILE_NAME, splitPastedTextRefs } from '@shared/pastedText';

/** 粘贴门槛是 5 万字符，内联上限取两倍。超出只留头部并写明总长度。 */
const PASTED_TEXT_INLINE_MAX_CHARS = 100_000;
const UNREADABLE_NOTE = '[not inlined: file missing or unreadable]';

export type PastedTextLoad = { ok: true; text: string } | { ok: false; note: string };

type TextMessage = { role?: unknown; content?: unknown };

const failed = (): PastedTextLoad => ({ ok: false, note: UNREADABLE_NOTE });

/** realpath 必须落在 `<sessionsRoot>/pasted-text/` 内，且文件名是 pasted-text.txt。 */
export function loadPastedText(refPath: string, sessionsRoot: string): PastedTextLoad {
  let rootReal: string;
  try {
    rootReal = realpathSync(sessionsRoot);
  } catch {
    return failed();
  }
  let fileReal: string;
  try {
    fileReal = realpathSync(refPath);
  } catch {
    return failed();
  }
  const pastedRoot = path.join(rootReal, 'pasted-text');
  if (!isInsideDir(pastedRoot, fileReal) || path.basename(fileReal) !== PASTED_TEXT_FILE_NAME) {
    return failed();
  }
  try {
    return { ok: true, text: readFileSync(fileReal, 'utf8') };
  } catch {
    return failed();
  }
}

function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel.length === 0 || path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function renderBody(text: string): string {
  if (text.length <= PASTED_TEXT_INLINE_MAX_CHARS) {
    return `The user's pasted text:\n${text}`;
  }
  const head = text.slice(0, PASTED_TEXT_INLINE_MAX_CHARS);
  const marker = `[truncated: showing first ${PASTED_TEXT_INLINE_MAX_CHARS} of ${text.length} chars]`;
  return `The user's pasted text:\n${head}\n${marker}`;
}

function pastedBlock(refPath: string, load: PastedTextLoad): string {
  const body = load.ok ? renderBody(load.text) : load.note;
  return `<pasted-text path="${escapeAttr(refPath)}">\n${body}\n</pasted-text>`;
}

function appendRefs(text: string, load: (refPath: string) => PastedTextLoad): string {
  const refs = splitPastedTextRefs(text).flatMap((part) =>
    part.type === 'file' ? [part.path] : []
  );
  if (refs.length === 0) return text;
  return `${text}\n\n${refs.map((refPath) => pastedBlock(refPath, load(refPath))).join('\n\n')}`;
}

function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  return (
    Boolean(block) &&
    typeof block === 'object' &&
    (block as { type?: unknown }).type === 'text' &&
    typeof (block as { text?: unknown }).text === 'string'
  );
}

/** 只改用户消息的副本。没有粘贴引用时返回原数组。 */
export function inlinePastedTextMessages<T extends TextMessage>(
  messages: readonly T[],
  load: (refPath: string) => PastedTextLoad
): readonly T[] {
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== 'user') return message;
    const content = message.content;
    if (typeof content === 'string') {
      const text = appendRefs(content, load);
      if (text === content) return message;
      changed = true;
      return { ...message, content: text };
    }
    if (!Array.isArray(content)) return message;
    let contentChanged = false;
    const blocks = content.map((block) => {
      if (!isTextBlock(block)) return block;
      const text = appendRefs(block.text, load);
      if (text === block.text) return block;
      contentChanged = true;
      return { ...block, text };
    });
    if (!contentChanged) return message;
    changed = true;
    return { ...message, content: blocks };
  });
  return changed ? next : messages;
}

/**
 * 没有 read 的会话打不开粘贴文件，所以在每次模型调用前把正文附进消息副本。
 * 有 read 时原样返回。jsonl 不写这份副本。
 */
export function pastedTextContextExtension(sessionsRoot: string) {
  return {
    name: 'pasted-text-context',
    hidden: true,
    factory(pi) {
      pi.on('context', (event) => {
        if (pi.getActiveTools().includes('read')) return;
        const messages = inlinePastedTextMessages(event.messages, (refPath) =>
          loadPastedText(refPath, sessionsRoot)
        );
        if (messages === event.messages) return;
        return { messages: messages as unknown as typeof event.messages };
      });
    },
  } satisfies InlineExtension;
}
