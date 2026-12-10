import type { Api, Context, Message, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

type StreamMethod = (model: Model<Api>, context: Context, options?: unknown) => unknown;

function sortByName<T extends { name: string }>(items: T[]): T[] {
  if (items.length < 2) return items;
  if (items.every((item, i) => i === 0 || items[i - 1].name <= item.name)) return items;
  return [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function sortSystemMessageTools(message: Message): Message {
  if (message.role !== 'system') return message;
  const toolsAdded = message.toolsAdded ? sortByName(message.toolsAdded) : message.toolsAdded;
  const toolsRemoved = message.toolsRemoved
    ? sortByName(message.toolsRemoved)
    : message.toolsRemoved;
  if (toolsAdded === message.toolsAdded && toolsRemoved === message.toolsRemoved) return message;
  return {
    ...message,
    ...(toolsAdded !== message.toolsAdded ? { toolsAdded } : {}),
    ...(toolsRemoved !== message.toolsRemoved ? { toolsRemoved } : {}),
  };
}

function sortMessageTools(messages: Message[]): Message[] {
  let next: Message[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const sorted = sortSystemMessageTools(message);
    if (sorted !== message) {
      next ??= messages.slice(0, i);
      next.push(sorted);
    } else if (next) {
      next.push(message);
    }
  }
  return next ?? messages;
}

/**
 * 工具声明按名称稳定排序：同一工具集合不随 MCP 连接先后、重启恢复而换序，
 * 保住 tools → system → messages 前缀的 prompt cache（借鉴 qwen-code global-tool-schema-stable-sort）。
 * 兼容旧形状（context.tools）与 pi 1.9 transcript 形状（system 消息的 toolsAdded / toolsRemoved），
 * 中途变更只在各自 delta 批次内排序，不重排已发过的历史前缀。
 */
export function stableToolOrder(context: Context): Context {
  const tools = context.tools ? sortByName(context.tools) : context.tools;
  const messages = Array.isArray(context.messages)
    ? sortMessageTools(context.messages)
    : context.messages;
  if (tools === context.tools && messages === context.messages) return context;
  return {
    ...context,
    ...(tools !== context.tools ? { tools } : {}),
    ...(messages !== context.messages ? { messages } : {}),
  };
}

/** 包共享 runtime 的两个出口：会话、压缩、辅助补全的请求都经过这里 */
export function installStableToolOrder(runtime: ModelRuntime): void {
  const target = runtime as unknown as Partial<Record<'stream' | 'streamSimple', StreamMethod>>;
  for (const name of ['stream', 'streamSimple'] as const) {
    const method = target[name];
    if (typeof method !== 'function') continue;
    const original = method.bind(runtime);
    target[name] = (model, context, options) => original(model, stableToolOrder(context), options);
  }
}
