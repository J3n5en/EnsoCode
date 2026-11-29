import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import {
  createEventStream,
  emptyUsage,
  type PiAssistantMessage,
  type PiContext,
  type PiModel,
  type PiStreamOptions,
  type PiTextContent,
  type PiThinkingContent,
  type PiToolCall,
} from '@shared/providers/piProviderTypes';
import { getCursorSdkBridge } from './sessionBridge';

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
    stopReason: 'stop',
    timestamp: Date.now(),
  };

  void (async () => {
    try {
      const bridge = getCursorSdkBridge();
      if (!bridge) {
        throw new Error(
          'cursor-sdk only serves chat turns of an attached session; compaction and summary requests are not sent to cursor-sdk'
        );
      }
      const apiKey = options?.apiKey?.trim() ?? '';
      if (!apiKey) {
        throw new Error('Cursor SDK API Key is missing.');
      }

      stream.push({ type: 'start', partial: output });
      const result = await bridge.runTurn({
        messages: context.messages,
        modelId: model.id,
        providerId: model.provider,
        apiKey,
        signal: options?.signal,
        onText: (delta) => appendText(stream, output, delta),
        onThinking: (delta) => appendThinking(stream, output, delta),
        onTool: (tool) => appendToolCall(stream, output, tool),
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
