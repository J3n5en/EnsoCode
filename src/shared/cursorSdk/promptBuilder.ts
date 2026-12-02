export interface CursorSdkPromptMessage {
  role: string;
  content?: unknown;
}

export interface CursorSdkPromptImage {
  data: string;
  mimeType: string;
}

export interface BuiltCursorSdkPrompt {
  text: string;
  images: CursorSdkPromptImage[];
  /** 斜杠命令原样透传：这一轮没带 instructions 和 prior_conversation，调用方不能把它们记成已发送 */
  passthrough?: true;
}

const DEFAULT_MODE_INSTRUCTIONS = `## EnsoCode interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. All workspace, shell, browser, and workflow tools in this session are provided through the custom-user-tools MCP server — call those tools directly.`;

const PLAN_MODE_INSTRUCTIONS = `## EnsoCode interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it.`;

const PRIOR_HISTORY_MAX_CHARS = 12_000;

export function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const record = block as { type?: string; text?: string };
      return record.type === 'text' && typeof record.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function imagesOfContent(content: unknown): CursorSdkPromptImage[] {
  if (!Array.isArray(content)) return [];
  const images: CursorSdkPromptImage[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as { type?: string; mimeType?: string; data?: string };
    if (record.type !== 'image' || typeof record.data !== 'string' || !record.data) continue;
    images.push({
      data: record.data,
      mimeType:
        typeof record.mimeType === 'string' && record.mimeType ? record.mimeType : 'image/png',
    });
  }
  return images;
}

function splitPriorAndTrailingUsers(messages: readonly CursorSdkPromptMessage[]): {
  prior: CursorSdkPromptMessage[];
  trailingUsers: CursorSdkPromptMessage[];
} {
  let splitAt = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === 'assistant' || role === 'toolResult') {
      splitAt = i + 1;
      break;
    }
    if (role === 'user') {
      splitAt = i;
    }
  }
  return {
    prior: messages.slice(0, splitAt),
    trailingUsers: messages.slice(splitAt).filter((msg) => msg.role === 'user'),
  };
}

export function countPriorAssistantTurns(messages: readonly CursorSdkPromptMessage[]): number {
  const { prior } = splitPriorAndTrailingUsers(messages);
  let count = 0;
  for (const msg of prior) {
    if (msg.role !== 'assistant') continue;
    if (textOfContent(msg.content).trim().length > 0) count += 1;
  }
  return count;
}

function formatPriorHistory(prior: readonly CursorSdkPromptMessage[]): string {
  const lines: string[] = [];
  for (const msg of prior) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const text = textOfContent(msg.content).trim();
    if (!text) continue;
    const speaker = msg.role === 'user' ? 'User' : 'Assistant';
    lines.push(`${speaker}:\n${text}`);
  }
  if (lines.length === 0) return '';
  const joined = lines.join('\n\n');
  if (joined.length <= PRIOR_HISTORY_MAX_CHARS) return joined;
  return `...[earlier conversation truncated]...\n\n${joined.slice(-PRIOR_HISTORY_MAX_CHARS)}`;
}

export function buildCursorSdkPrompt(input: {
  messages: readonly CursorSdkPromptMessage[];
  planMode: boolean;
  includeInstructions: boolean;
  includePriorHistory: boolean;
  systemAppend?: string;
}): BuiltCursorSdkPrompt {
  const { prior, trailingUsers } = splitPriorAndTrailingUsers(input.messages);
  const text = trailingUsers
    .map((msg) => textOfContent(msg.content))
    .filter(Boolean)
    .join('\n\n');
  const images = trailingUsers.flatMap((msg) => imagesOfContent(msg.content));

  if (text.trimStart().startsWith('/')) {
    return { text, images, passthrough: true };
  }

  const sections: string[] = [];
  if (input.includeInstructions) {
    const instructions = [
      input.planMode ? PLAN_MODE_INSTRUCTIONS : DEFAULT_MODE_INSTRUCTIONS,
      input.systemAppend?.trim(),
    ]
      .filter(Boolean)
      .join('\n\n');
    sections.push(`<enso_instructions>\n${instructions}\n</enso_instructions>`);
  }

  if (input.includePriorHistory) {
    const priorBlock = formatPriorHistory(prior);
    if (priorBlock) {
      sections.push(`<prior_conversation>\n${priorBlock}\n</prior_conversation>`);
    }
  }

  if (sections.length === 0) {
    return { text, images };
  }

  sections.push(`<user_request>\n${text}\n</user_request>`);
  return { text: sections.join('\n\n'), images };
}

/**
 * 一次性纯文本补全（标题总结、提交信息、代审、压缩摘要、记忆等）的 prompt 组装。
 * Cursor SDK 的 `Agent.create({ systemPrompt })` 需要账号开通服务端白名单，普通账号会报
 * InvalidArgument，因此将 systemPrompt 内联进消息开头并明确禁止工具和多余解释。
 */
export function buildCursorSdkOneShotPrompt(input: {
  systemPrompt?: string;
  messages: readonly CursorSdkPromptMessage[];
}): BuiltCursorSdkPrompt {
  const { prior, trailingUsers } = splitPriorAndTrailingUsers(input.messages);
  const userText = trailingUsers
    .map((msg) => textOfContent(msg.content))
    .filter(Boolean)
    .join('\n\n')
    .trim();
  const images = input.messages
    .filter((msg) => msg.role === 'user')
    .flatMap((msg) => imagesOfContent(msg.content));
  const systemPrompt = input.systemPrompt?.trim() ?? '';
  const priorBlock = formatPriorHistory(prior);

  const sections: string[] = [];
  if (systemPrompt) {
    sections.push(
      [
        `<system_instructions>\n${systemPrompt}\n</system_instructions>`,
        'Follow the instructions in <system_instructions> strictly and reply directly with the requested output only. Do not use tools or add extra commentary.',
      ].join('\n\n')
    );
  }
  if (priorBlock) {
    sections.push(`<prior_conversation>\n${priorBlock}\n</prior_conversation>`);
  }
  if (userText) {
    sections.push(sections.length > 0 ? `<user_input>\n${userText}\n</user_input>` : userText);
  }

  return { text: sections.join('\n\n'), images };
}
