import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import {
  buildCursorSdkOneShotPrompt,
  type CursorSdkPromptMessage,
} from '@shared/cursorSdk/promptBuilder';
import {
  createEventStream,
  currentSystemPrompt,
  emptyUsage,
  type PiAssistantMessage,
  type PiContext,
  type PiModel,
  type PiStreamOptions,
  type PiTextContent,
  type PiThinkingContent,
  type PiToolCall,
} from '@shared/providers/piProviderTypes';
import { type CursorSdkModule, type CursorSdkTokenUsage, loadCursorSdkModule } from './sdkLoader';
import { type CursorSdkTurnResult, getCursorSdkBridge } from './sessionBridge';

let defaultAgentDataDir: string | undefined;
let testOneShotSdkLoader: (() => Promise<CursorSdkModule>) | undefined;

/** Worker 启动时注入 agentDataDir，使无会话的一次性补全也能加载已安装的 Cursor SDK。 */
export function configureCursorSdkAgentDataDir(agentDataDir: string | undefined): void {
  defaultAgentDataDir = agentDataDir;
}

/** 仅单测使用：替换一次性补全路径的 SDK 加载器，传 undefined 恢复默认行为。 */
export function setCursorSdkOneShotLoaderForTests(
  loader: (() => Promise<CursorSdkModule>) | undefined
): void {
  testOneShotSdkLoader = loader;
}

export function isCursorSdkModel(model: { api?: string }): boolean {
  return model.api === CURSOR_SDK_API_ID;
}

export function streamCursorSdk(model: PiModel, context: PiContext, options?: PiStreamOptions) {
  const stream = createEventStream();
  const output: PiAssistantMessage = {
    role: 'assistant',
    content: [],
    api: CURSOR_SDK_API_ID,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: 'pending',
    timestamp: Date.now(),
  };

  void (async () => {
    try {
      const apiKey = options?.apiKey?.trim() ?? '';
      if (!apiKey) {
        throw new Error('Cursor SDK API Key is missing.');
      }

      const bridge = getCursorSdkBridge();
      stream.push({ type: 'start', partial: output });
      const result = bridge
        ? await bridge.runTurn({
            messages: context.messages,
            modelId: model.id,
            providerId: model.provider,
            apiKey,
            signal: options?.signal,
            onText: (delta) => appendText(stream, output, delta),
            onThinking: (delta) => appendThinking(stream, output, delta),
            onTool: (tool) => appendToolCall(stream, output, tool),
          })
        : await runCursorSdkOneShot({
            context,
            modelId: model.id,
            apiKey,
            signal: options?.signal,
            onText: (delta) => appendText(stream, output, delta),
            onThinking: (delta) => appendThinking(stream, output, delta),
          });

      endBlocks(stream, output);
      output.usage = {
        ...emptyUsage(),
        input: result.usage.input,
        output: result.usage.output,
        cacheRead: result.usage.cacheRead,
        cacheWrite: result.usage.cacheWrite,
        totalTokens: result.usage.totalTokens,
      };
      if (result.stopReason === 'aborted' || result.stopReason === 'error') {
        output.stopReason = result.stopReason;
        output.errorMessage =
          result.errorMessage ??
          (result.stopReason === 'aborted' ? 'aborted' : 'cursor-sdk turn failed');
        stream.push({ type: 'error', reason: result.stopReason, error: output });
      } else {
        output.stopReason = 'stop';
        stream.push({ type: 'done', reason: 'stop', message: output });
      }
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({
        type: 'error',
        reason: output.stopReason as 'aborted' | 'error',
        error: output,
      });
      stream.end();
    }
  })();

  return stream;
}

/**
 * 无会话 bridge 的一次性纯文本补全：禁用所有工具（tools: []），使用独立临时空目录和
 * JsonlLocalAgentStore（跑完即删），避免污染聊天会话存储或扫描用户工作区。
 */
async function runCursorSdkOneShot(input: {
  context: PiContext;
  modelId: string;
  apiKey: string;
  signal?: AbortSignal;
  onText: (delta: string) => void;
  onThinking: (delta: string) => void;
}): Promise<CursorSdkTurnResult> {
  if (input.signal?.aborted) {
    return { stopReason: 'aborted', usage: zeroUsage() };
  }
  const sdk = await loadOneShotSdk();
  // 走 HTTP/1.1 SSE，兼容全局代理与单渠道自定义代理（不传 store，不覆盖会话默认存储）
  sdk.configureCursorSdk({ local: { useHttp1ForAgent: true } });

  const legacySystemPrompt = (input.context as { systemPrompt?: unknown }).systemPrompt;
  const systemPrompt =
    currentSystemPrompt(input.context) ||
    (typeof legacySystemPrompt === 'string' ? legacySystemPrompt : '');
  const built = buildCursorSdkOneShotPrompt({
    systemPrompt,
    messages: input.context.messages as readonly CursorSdkPromptMessage[],
  });
  const payload = built.images.length > 0 ? { text: built.text, images: built.images } : built.text;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-cursor-sdk-oneshot-'));
  let sdkAgent: Awaited<ReturnType<CursorSdkModule['Agent']['create']>> | undefined;
  try {
    const store = new sdk.JsonlLocalAgentStore(tmpDir);
    sdkAgent = await sdk.Agent.create({
      apiKey: input.apiKey,
      model: { id: input.modelId },
      tools: [],
      mode: 'agent',
      local: {
        cwd: tmpDir,
        store,
        settingSources: [],
      },
    });
    if (input.signal?.aborted) {
      return { stopReason: 'aborted', usage: zeroUsage() };
    }

    let latestUsage: CursorSdkTokenUsage | undefined;
    let emittedText = false;
    const run = await sdkAgent.send(payload, {
      model: { id: input.modelId },
      mode: 'agent',
      onDelta: ({ update }) => {
        if (update.type === 'thinking-delta' && typeof update.text === 'string' && update.text) {
          input.onThinking(update.text);
        } else if (update.type === 'text-delta' && typeof update.text === 'string' && update.text) {
          emittedText = true;
          input.onText(update.text);
        } else if (update.type === 'turn-ended' && update.usage) {
          latestUsage = update.usage;
        }
      },
      local: { force: true },
    });

    const onAbort = () => {
      void run.cancel().catch(() => {});
    };
    if (input.signal?.aborted) {
      onAbort();
    } else {
      input.signal?.addEventListener('abort', onAbort, { once: true });
    }

    try {
      for await (const msg of run.stream()) {
        if (msg.type === 'usage' && msg.usage) {
          latestUsage = msg.usage;
        }
      }
      const final = await run.wait();
      if (final.usage) latestUsage = final.usage;
      if (!emittedText && typeof final.result === 'string' && final.result) {
        input.onText(final.result);
      }

      const usage = normalizeUsage(latestUsage);
      if (final.status === 'cancelled' || input.signal?.aborted) {
        return { stopReason: 'aborted', usage };
      }
      if (final.status === 'error') {
        return {
          stopReason: 'error',
          errorMessage: final.error?.message || 'Cursor SDK one-shot run failed',
          usage,
        };
      }
      return { stopReason: 'stop', usage };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    if (sdkAgent) {
      try {
        sdkAgent.close();
      } catch {
        // 忽略关闭异常
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // 忽略临时目录清理异常（如 Windows 文件句柄延迟释放）
    }
  }
}

async function loadOneShotSdk(): Promise<CursorSdkModule> {
  if (testOneShotSdkLoader) return testOneShotSdkLoader();
  if (!defaultAgentDataDir) {
    throw new Error('Cursor SDK agent data directory is not configured.');
  }
  return loadCursorSdkModule(defaultAgentDataDir);
}

function zeroUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

function normalizeUsage(raw: CursorSdkTokenUsage | undefined) {
  const input = raw?.inputTokens ?? 0;
  const output = raw?.outputTokens ?? 0;
  const cacheRead = raw?.cacheReadTokens ?? 0;
  const cacheWrite = raw?.cacheWriteTokens ?? 0;
  const totalTokens = raw?.totalTokens ?? input + output;
  return { input, output, cacheRead, cacheWrite, totalTokens };
}

function appendText(
  stream: ReturnType<typeof createEventStream>,
  output: PiAssistantMessage,
  delta: string
) {
  let block = output.content.at(-1);
  if (block?.type !== 'text') {
    block = { type: 'text', text: '' };
    output.content.push(block);
    stream.push({ type: 'text_start', contentIndex: output.content.length - 1, partial: output });
  }
  (block as PiTextContent).text += delta;
  stream.push({
    type: 'text_delta',
    contentIndex: output.content.indexOf(block),
    delta,
    partial: output,
  });
}

function appendThinking(
  stream: ReturnType<typeof createEventStream>,
  output: PiAssistantMessage,
  delta: string
) {
  let block = output.content.at(-1);
  if (block?.type !== 'thinking') {
    block = { type: 'thinking', thinking: '' };
    output.content.push(block);
    stream.push({
      type: 'thinking_start',
      contentIndex: output.content.length - 1,
      partial: output,
    });
  }
  (block as PiThinkingContent).thinking += delta;
  stream.push({
    type: 'thinking_delta',
    contentIndex: output.content.indexOf(block),
    delta,
    partial: output,
  });
}

function appendToolCall(
  stream: ReturnType<typeof createEventStream>,
  output: PiAssistantMessage,
  tool: { id: string; name: string; args: Record<string, unknown> }
) {
  const toolCall: PiToolCall = {
    type: 'toolCall',
    id: tool.id,
    name: tool.name,
    arguments: tool.args as PiToolCall['arguments'],
  };
  output.content.push(toolCall);
  const contentIndex = output.content.length - 1;
  stream.push({ type: 'toolcall_start', contentIndex, partial: output });
  stream.push({ type: 'toolcall_end', contentIndex, toolCall, partial: output });
}

function endBlocks(stream: ReturnType<typeof createEventStream>, output: PiAssistantMessage) {
  for (const block of output.content) {
    const contentIndex = output.content.indexOf(block);
    if (block.type === 'text') {
      stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output });
    } else if (block.type === 'thinking') {
      stream.push({
        type: 'thinking_end',
        contentIndex,
        content: block.thinking,
        partial: output,
      });
    }
  }
}
