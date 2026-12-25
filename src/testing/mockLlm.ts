import http from 'node:http';
import type { Socket } from 'node:net';

export type MockLlmProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages';

export interface MockToolCallScript {
  id?: string;
  name: string;
  argChunks: readonly string[];
}

export interface MockUsageScript {
  input?: number;
  output?: number;
}

export type MockLlmTurn =
  | {
      kind: 'stream';
      textChunks?: readonly string[];
      toolCalls?: readonly MockToolCallScript[];
      stopReason?: 'stop' | 'length' | 'tool_calls';
      usage?: MockUsageScript;
      delayMs?: number;
      chunkDelayMs?: number;
    }
  | {
      kind: 'stall';
      textChunks?: readonly string[];
      toolCall?: { id?: string; name: string; argChunks?: readonly string[] };
      /** Milliseconds to hold the stream open before closing; omit to hang until client aborts. */
      hangMs?: number;
    }
  | {
      kind: 'mid-stream-error';
      textChunks?: readonly string[];
      toolCall?: { id?: string; name: string; argChunks?: readonly string[] };
      message?: string;
      /** 'error-event' emits a protocol error SSE event; 'abort' destroys the TCP socket abruptly. */
      mode?: 'error-event' | 'abort';
    }
  | {
      kind: 'tool-arg-repetition';
      toolName?: string;
      toolCallId?: string;
      prefix?: string;
      unit: string;
      /** Defaults to Infinity (streams until client aborts, bounded by an internal safety cap). */
      repeatCount?: number;
      chunkDelayMs?: number;
    }
  | {
      kind: 'image-rejection';
      message?: string;
      status?: number;
    }
  | {
      kind: 'context-window-exceeded';
      maxTokens?: number;
      requestedTokens?: number;
      message?: string;
      status?: number;
    }
  | {
      kind: 'http-error';
      status: number;
      message: string;
      code?: string;
      type?: string;
      headers?: Record<string, string>;
    };

export interface RecordedLlmRequest {
  readonly index: number;
  readonly protocol: MockLlmProtocol;
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly rawBody: string;
  readonly body: Record<string, unknown>;
  readonly hasImage: boolean;
  abortedByClient: boolean;
}

export type MockLlmResponder = (
  request: RecordedLlmRequest,
  index: number
) => MockLlmTurn | Promise<MockLlmTurn>;

export interface MockLlmServerOptions {
  turns?: readonly (MockLlmTurn | MockLlmResponder)[];
  responder?: MockLlmResponder;
}

export interface MockLlmServer {
  readonly port: number;
  readonly url: string;
  /** Base URL for OpenAI Chat Completions and OpenAI Responses (`http://127.0.0.1:<port>/v1`). */
  readonly openaiBaseUrl: string;
  /** Base URL for Anthropic Messages (`http://127.0.0.1:<port>`). */
  readonly anthropicBaseUrl: string;
  readonly requests: RecordedLlmRequest[];
  enqueue(...turns: (MockLlmTurn | MockLlmResponder)[]): void;
  setResponder(responder: MockLlmResponder | undefined): void;
  reset(): void;
  close(): Promise<void>;
}

const DEFAULT_REPETITION_SAFETY_CAP = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function detectProtocol(urlPath: string): MockLlmProtocol {
  const pathOnly = urlPath.split('?')[0] ?? urlPath;
  if (pathOnly.endsWith('/responses')) return 'openai-responses';
  if (pathOnly.endsWith('/messages')) return 'anthropic-messages';
  return 'openai-completions';
}

function contentHasImage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(contentHasImage);
  if (!isRecord(value)) return false;
  const type = value.type;
  if (type === 'image' || type === 'image_url' || type === 'input_image') return true;
  if (value.content !== undefined && contentHasImage(value.content)) return true;
  if (value.input !== undefined && contentHasImage(value.input)) return true;
  return false;
}

function detectHasImage(protocol: MockLlmProtocol, body: Record<string, unknown>): boolean {
  if (protocol === 'openai-responses') return contentHasImage(body.input);
  return contentHasImage(body.messages);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return new Promise((resolve) => setImmediate(resolve));
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function writeSseData(res: http.ServerResponse, data: unknown): boolean {
  if (res.destroyed || res.writableEnded) return false;
  return res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function writeSseEvent(res: http.ServerResponse, event: string, data: unknown): boolean {
  if (res.destroyed || res.writableEnded) return false;
  return res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendJsonError(
  res: http.ServerResponse,
  protocol: MockLlmProtocol,
  status: number,
  message: string,
  opts?: { code?: string; type?: string; headers?: Record<string, string> }
): void {
  const payload =
    protocol === 'anthropic-messages'
      ? {
          type: 'error',
          error: {
            type: opts?.type ?? 'invalid_request_error',
            message,
          },
        }
      : {
          error: {
            message,
            type: opts?.type ?? 'invalid_request_error',
            ...(opts?.code ? { code: opts.code } : {}),
          },
        };
  res.writeHead(status, {
    'content-type': 'application/json',
    ...opts?.headers,
  });
  res.end(JSON.stringify(payload));
}

function startSse(res: http.ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  res.flushHeaders?.();
}

function requestedModel(body: Record<string, unknown>): string {
  return typeof body.model === 'string' && body.model.length > 0 ? body.model : 'mock-model';
}

async function streamOpenAICompletions(
  res: http.ServerResponse,
  model: string,
  turn: Extract<MockLlmTurn, { kind: 'stream' }>,
  signal: AbortSignal
): Promise<void> {
  startSse(res);
  const id = `chatcmpl_mock_${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const textChunks = turn.textChunks ?? [];
  const toolCalls = turn.toolCalls ?? [];
  const delay = turn.chunkDelayMs ?? 0;

  let roleSent = false;
  for (const chunk of textChunks) {
    if (signal.aborted || res.destroyed) return;
    writeSseData(res, {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: roleSent ? { content: chunk } : { role: 'assistant', content: chunk },
          finish_reason: null,
        },
      ],
    });
    roleSent = true;
    if (delay > 0) await sleep(delay, signal);
  }

  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i]!;
    const callId = call.id ?? `call_mock_${i + 1}`;
    if (signal.aborted || res.destroyed) return;
    writeSseData(res, {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {
            ...(roleSent ? {} : { role: 'assistant' }),
            tool_calls: [
              {
                index: i,
                id: callId,
                type: 'function',
                function: { name: call.name, arguments: '' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    roleSent = true;
    for (const argChunk of call.argChunks) {
      if (signal.aborted || res.destroyed) return;
      writeSseData(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: i, function: { arguments: argChunk } }],
            },
            finish_reason: null,
          },
        ],
      });
      if (delay > 0) await sleep(delay, signal);
    }
  }

  if (signal.aborted || res.destroyed) return;
  const finishReason = turn.stopReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');
  const promptTokens = turn.usage?.input ?? 16;
  const completionTokens = turn.usage?.output ?? 8;
  writeSseData(res, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  });
  writeSseData(res, '[DONE]');
  res.end();
}

async function streamOpenAIResponses(
  res: http.ServerResponse,
  model: string,
  turn: Extract<MockLlmTurn, { kind: 'stream' }>,
  signal: AbortSignal
): Promise<void> {
  startSse(res);
  const respId = `resp_mock_${Date.now()}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const textChunks = turn.textChunks ?? [];
  const toolCalls = turn.toolCalls ?? [];
  const delay = turn.chunkDelayMs ?? 0;
  let seq = 0;

  const emit = (type: string, payload: Record<string, unknown>) => {
    writeSseEvent(res, type, { type, sequence_number: seq++, ...payload });
  };

  emit('response.created', {
    response: {
      id: respId,
      object: 'response',
      created_at: createdAt,
      model,
      status: 'in_progress',
      output: [],
      usage: null,
    },
  });

  const outputItems: unknown[] = [];
  let outputIndex = 0;

  if (textChunks.length > 0 || toolCalls.length === 0) {
    const itemId = `msg_mock_${outputIndex}`;
    const fullText = textChunks.join('');
    emit('response.output_item.added', {
      output_index: outputIndex,
      item: {
        id: itemId,
        type: 'message',
        role: 'assistant',
        status: 'in_progress',
        content: [],
      },
    });
    emit('response.content_part.added', {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    for (const chunk of textChunks) {
      if (signal.aborted || res.destroyed) return;
      emit('response.output_text.delta', {
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        delta: chunk,
      });
      if (delay > 0) await sleep(delay, signal);
    }
    const finalPart = { type: 'output_text', text: fullText, annotations: [] };
    const finalItem = {
      id: itemId,
      type: 'message',
      role: 'assistant',
      status: turn.stopReason === 'length' ? 'incomplete' : 'completed',
      content: [finalPart],
    };
    emit('response.output_text.done', {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      text: fullText,
    });
    emit('response.content_part.done', {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: finalPart,
    });
    emit('response.output_item.done', { output_index: outputIndex, item: finalItem });
    outputItems.push(finalItem);
    outputIndex++;
  }

  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i]!;
    const itemId = `fc_mock_${i + 1}`;
    const callId = call.id ?? `call_mock_${i + 1}`;
    if (signal.aborted || res.destroyed) return;
    emit('response.output_item.added', {
      output_index: outputIndex,
      item: {
        id: itemId,
        type: 'function_call',
        call_id: callId,
        name: call.name,
        arguments: '',
        status: 'in_progress',
      },
    });
    for (const argChunk of call.argChunks) {
      if (signal.aborted || res.destroyed) return;
      emit('response.function_call_arguments.delta', {
        item_id: itemId,
        output_index: outputIndex,
        delta: argChunk,
      });
      if (delay > 0) await sleep(delay, signal);
    }
    const fullArgs = call.argChunks.join('');
    const finalItem = {
      id: itemId,
      type: 'function_call',
      call_id: callId,
      name: call.name,
      arguments: fullArgs,
      status: turn.stopReason === 'length' ? 'incomplete' : 'completed',
    };
    emit('response.function_call_arguments.done', {
      item_id: itemId,
      output_index: outputIndex,
      arguments: fullArgs,
    });
    emit('response.output_item.done', { output_index: outputIndex, item: finalItem });
    outputItems.push(finalItem);
    outputIndex++;
  }

  if (signal.aborted || res.destroyed) return;
  const inputTokens = turn.usage?.input ?? 16;
  const outputTokens = turn.usage?.output ?? 8;
  const isLength = turn.stopReason === 'length';
  emit(isLength ? 'response.incomplete' : 'response.completed', {
    response: {
      id: respId,
      object: 'response',
      created_at: createdAt,
      model,
      status: isLength ? 'incomplete' : 'completed',
      incomplete_details: isLength ? { reason: 'max_output_tokens' } : null,
      output: outputItems,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });
  res.end();
}

async function streamAnthropicMessages(
  res: http.ServerResponse,
  model: string,
  turn: Extract<MockLlmTurn, { kind: 'stream' }>,
  signal: AbortSignal
): Promise<void> {
  startSse(res);
  const msgId = `msg_mock_${Date.now()}`;
  const textChunks = turn.textChunks ?? [];
  const toolCalls = turn.toolCalls ?? [];
  const delay = turn.chunkDelayMs ?? 0;
  const inputTokens = turn.usage?.input ?? 16;
  const outputTokens = turn.usage?.output ?? 8;

  writeSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  });

  let blockIndex = 0;
  if (textChunks.length > 0 || toolCalls.length === 0) {
    writeSseEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'text', text: '' },
    });
    for (const chunk of textChunks) {
      if (signal.aborted || res.destroyed) return;
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: chunk },
      });
      if (delay > 0) await sleep(delay, signal);
    }
    writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    blockIndex++;
  }

  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i]!;
    const callId = call.id ?? `toolu_mock_${i + 1}`;
    if (signal.aborted || res.destroyed) return;
    writeSseEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'tool_use', id: callId, name: call.name, input: {} },
    });
    for (const argChunk of call.argChunks) {
      if (signal.aborted || res.destroyed) return;
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: argChunk },
      });
      if (delay > 0) await sleep(delay, signal);
    }
    writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    blockIndex++;
  }

  if (signal.aborted || res.destroyed) return;
  const stopReason =
    turn.stopReason === 'length'
      ? 'max_tokens'
      : turn.stopReason === 'tool_calls' || toolCalls.length > 0
        ? 'tool_use'
        : 'end_turn';
  writeSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  writeSseEvent(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

async function emitPrefixChunks(
  res: http.ServerResponse,
  protocol: MockLlmProtocol,
  model: string,
  textChunks: readonly string[] | undefined,
  toolCall: { id?: string; name: string; argChunks?: readonly string[] } | undefined,
  signal: AbortSignal
): Promise<{ seq: number; itemId: string; blockIndex: number }> {
  startSse(res);
  const now = Math.floor(Date.now() / 1000);
  let seq = 0;
  let blockIndex = 0;
  const itemId = 'fc_mock_1';

  if (protocol === 'openai-completions') {
    const id = `chatcmpl_mock_${Date.now()}`;
    let roleSent = false;
    for (const chunk of textChunks ?? []) {
      if (signal.aborted || res.destroyed) break;
      writeSseData(res, {
        id,
        object: 'chat.completion.chunk',
        created: now,
        model,
        choices: [
          {
            index: 0,
            delta: roleSent ? { content: chunk } : { role: 'assistant', content: chunk },
            finish_reason: null,
          },
        ],
      });
      roleSent = true;
    }
    if (toolCall && !signal.aborted && !res.destroyed) {
      writeSseData(res, {
        id,
        object: 'chat.completion.chunk',
        created: now,
        model,
        choices: [
          {
            index: 0,
            delta: {
              ...(roleSent ? {} : { role: 'assistant' }),
              tool_calls: [
                {
                  index: 0,
                  id: toolCall.id ?? 'call_mock_1',
                  type: 'function',
                  function: { name: toolCall.name, arguments: '' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      for (const arg of toolCall.argChunks ?? []) {
        if (signal.aborted || res.destroyed) break;
        writeSseData(res, {
          id,
          object: 'chat.completion.chunk',
          created: now,
          model,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: arg } }] },
              finish_reason: null,
            },
          ],
        });
      }
    }
    return { seq, itemId, blockIndex };
  }

  if (protocol === 'openai-responses') {
    const respId = `resp_mock_${Date.now()}`;
    const emit = (type: string, payload: Record<string, unknown>) => {
      writeSseEvent(res, type, { type, sequence_number: seq++, ...payload });
    };
    emit('response.created', {
      response: {
        id: respId,
        object: 'response',
        created_at: now,
        model,
        status: 'in_progress',
        output: [],
        usage: null,
      },
    });
    if (textChunks && textChunks.length > 0) {
      emit('response.output_item.added', {
        output_index: blockIndex,
        item: {
          id: 'msg_mock_0',
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [],
        },
      });
      emit('response.content_part.added', {
        item_id: 'msg_mock_0',
        output_index: blockIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      for (const chunk of textChunks) {
        if (signal.aborted || res.destroyed) break;
        emit('response.output_text.delta', {
          item_id: 'msg_mock_0',
          output_index: blockIndex,
          content_index: 0,
          delta: chunk,
        });
      }
      blockIndex++;
    }
    if (toolCall && !signal.aborted && !res.destroyed) {
      emit('response.output_item.added', {
        output_index: blockIndex,
        item: {
          id: itemId,
          type: 'function_call',
          call_id: toolCall.id ?? 'call_mock_1',
          name: toolCall.name,
          arguments: '',
          status: 'in_progress',
        },
      });
      for (const arg of toolCall.argChunks ?? []) {
        if (signal.aborted || res.destroyed) break;
        emit('response.function_call_arguments.delta', {
          item_id: itemId,
          output_index: blockIndex,
          delta: arg,
        });
      }
    }
    return { seq, itemId, blockIndex };
  }

  // anthropic-messages
  writeSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `msg_mock_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 16, output_tokens: 0 },
    },
  });
  if (textChunks && textChunks.length > 0) {
    writeSseEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'text', text: '' },
    });
    for (const chunk of textChunks) {
      if (signal.aborted || res.destroyed) break;
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: chunk },
      });
    }
    blockIndex++;
  }
  if (toolCall && !signal.aborted && !res.destroyed) {
    writeSseEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: {
        type: 'tool_use',
        id: toolCall.id ?? 'toolu_mock_1',
        name: toolCall.name,
        input: {},
      },
    });
    for (const arg of toolCall.argChunks ?? []) {
      if (signal.aborted || res.destroyed) break;
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: arg },
      });
    }
  }
  return { seq, itemId, blockIndex };
}

async function streamToolArgRepetition(
  res: http.ServerResponse,
  protocol: MockLlmProtocol,
  model: string,
  turn: Extract<MockLlmTurn, { kind: 'tool-arg-repetition' }>,
  signal: AbortSignal
): Promise<void> {
  const toolName = turn.toolName ?? 'write';
  const toolCallId =
    turn.toolCallId ?? (protocol === 'anthropic-messages' ? 'toolu_loop_1' : 'call_loop_1');
  const prefix = turn.prefix ?? '{"path":"demo.txt","content":"';
  const limit =
    turn.repeatCount === undefined || !Number.isFinite(turn.repeatCount)
      ? DEFAULT_REPETITION_SAFETY_CAP
      : Math.max(0, Math.floor(turn.repeatCount));
  const chunkDelayMs = turn.chunkDelayMs ?? 0;

  const state = await emitPrefixChunks(
    res,
    protocol,
    model,
    undefined,
    { id: toolCallId, name: toolName, argChunks: prefix ? [prefix] : [] },
    signal
  );

  let seq = state.seq;
  const chatId = `chatcmpl_loop_${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  for (let i = 0; i < limit; i++) {
    if (signal.aborted || res.destroyed || res.writableEnded) return;
    if (protocol === 'openai-completions') {
      writeSseData(res, {
        id: chatId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: turn.unit } }] },
            finish_reason: null,
          },
        ],
      });
    } else if (protocol === 'openai-responses') {
      writeSseEvent(res, 'response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        sequence_number: seq++,
        item_id: state.itemId,
        output_index: state.blockIndex,
        delta: turn.unit,
      });
    } else {
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: state.blockIndex,
        delta: { type: 'input_json_delta', partial_json: turn.unit },
      });
    }
    // Yield periodically so client-side abort propagates without saturating the event loop.
    if (chunkDelayMs > 0 || i % 16 === 15) {
      await sleep(chunkDelayMs, signal);
    }
  }

  if (!signal.aborted && !res.destroyed && !res.writableEnded) {
    res.end();
  }
}

async function handleTurn(
  res: http.ServerResponse,
  protocol: MockLlmProtocol,
  model: string,
  turn: MockLlmTurn,
  signal: AbortSignal
): Promise<void> {
  switch (turn.kind) {
    case 'stream': {
      if (turn.delayMs && turn.delayMs > 0) await sleep(turn.delayMs, signal);
      if (signal.aborted || res.destroyed) return;
      if (protocol === 'openai-completions') {
        await streamOpenAICompletions(res, model, turn, signal);
      } else if (protocol === 'openai-responses') {
        await streamOpenAIResponses(res, model, turn, signal);
      } else {
        await streamAnthropicMessages(res, model, turn, signal);
      }
      return;
    }
    case 'stall': {
      await emitPrefixChunks(res, protocol, model, turn.textChunks, turn.toolCall, signal);
      if (turn.hangMs !== undefined) {
        await sleep(turn.hangMs, signal);
        if (!res.destroyed && !res.writableEnded) res.end();
      } else {
        await new Promise<void>((resolve) => {
          if (signal.aborted || res.destroyed) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      return;
    }
    case 'mid-stream-error': {
      const state = await emitPrefixChunks(
        res,
        protocol,
        model,
        turn.textChunks,
        turn.toolCall,
        signal
      );
      if (signal.aborted || res.destroyed) return;
      const errMsg = turn.message ?? 'Upstream stream failed mid-response';
      if (turn.mode === 'abort') {
        res.socket?.destroy();
        return;
      }
      if (protocol === 'anthropic-messages') {
        writeSseEvent(res, 'error', {
          type: 'error',
          error: { type: 'api_error', message: errMsg },
        });
      } else if (protocol === 'openai-responses') {
        writeSseEvent(res, 'response.failed', {
          type: 'response.failed',
          sequence_number: state.seq,
          response: {
            id: `resp_err_${Date.now()}`,
            object: 'response',
            created_at: Math.floor(Date.now() / 1000),
            model,
            status: 'failed',
            error: { code: 'server_error', message: errMsg },
            output: [],
          },
        });
      } else {
        writeSseData(res, { error: { message: errMsg, type: 'server_error' } });
      }
      res.end();
      return;
    }
    case 'tool-arg-repetition': {
      await streamToolArgRepetition(res, protocol, model, turn, signal);
      return;
    }
    case 'image-rejection': {
      const defaultMsg =
        protocol === 'anthropic-messages'
          ? 'This model does not support image blocks in messages.'
          : 'Invalid content type: image_url is not supported by this model.';
      sendJsonError(res, protocol, turn.status ?? 400, turn.message ?? defaultMsg, {
        code: 'unsupported_image_input',
        type: 'invalid_request_error',
      });
      return;
    }
    case 'context-window-exceeded': {
      const maxTokens = turn.maxTokens ?? 32_768;
      const requestedTokens = turn.requestedTokens ?? 48_000;
      const defaultMsg =
        protocol === 'anthropic-messages'
          ? `prompt is too long: ${requestedTokens} tokens > ${maxTokens} maximum`
          : `This model's maximum context length is ${maxTokens} tokens. However, your messages resulted in ${requestedTokens} tokens.`;
      sendJsonError(res, protocol, turn.status ?? 400, turn.message ?? defaultMsg, {
        code: 'context_length_exceeded',
        type: 'invalid_request_error',
      });
      return;
    }
    case 'http-error': {
      sendJsonError(res, protocol, turn.status, turn.message, {
        code: turn.code,
        type: turn.type,
        headers: turn.headers,
      });
      return;
    }
  }
}

export async function startMockLlmServer(
  options: MockLlmServerOptions = {}
): Promise<MockLlmServer> {
  const queue: (MockLlmTurn | MockLlmResponder)[] = [...(options.turns ?? [])];
  let fallbackResponder: MockLlmResponder | undefined = options.responder;
  const requests: RecordedLlmRequest[] = [];
  const sockets = new Set<Socket>();
  const activeControllers = new Set<AbortController>();

  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    activeControllers.add(controller);

    const url = req.url ?? '/';
    const protocol = detectProtocol(url);
    let rawBody = '';
    try {
      rawBody = await readBody(req);
    } catch {
      activeControllers.delete(controller);
      return;
    }

    let body: Record<string, unknown> = {};
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody);
        if (isRecord(parsed)) body = parsed;
      } catch {
        // Keep empty body record if non-JSON
      }
    }

    const index = requests.length;
    const record: RecordedLlmRequest = {
      index,
      protocol,
      method: req.method ?? 'POST',
      url,
      headers: { ...req.headers },
      rawBody,
      body,
      hasImage: detectHasImage(protocol, body),
      abortedByClient: false,
    };
    requests.push(record);

    const onClose = () => {
      if (!res.writableEnded) record.abortedByClient = true;
      controller.abort();
    };
    req.on('close', onClose);
    res.on('close', onClose);

    try {
      const next = queue.shift();
      let turn: MockLlmTurn | undefined;
      if (typeof next === 'function') {
        turn = await next(record, index);
      } else if (next) {
        turn = next;
      } else if (fallbackResponder) {
        turn = await fallbackResponder(record, index);
      }

      if (!turn) {
        sendJsonError(
          res,
          protocol,
          500,
          `MockLlmServer has no scripted turn for request #${index}`
        );
        return;
      }
      await handleTurn(res, protocol, requestedModel(body), turn, controller.signal);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        sendJsonError(res, protocol, 500, error instanceof Error ? error.message : String(error));
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } finally {
      activeControllers.delete(controller);
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('MockLlmServer failed to bind an ephemeral TCP port');
  }
  const port = address.port;
  const url = `http://127.0.0.1:${port}`;

  return {
    port,
    url,
    openaiBaseUrl: `${url}/v1`,
    anthropicBaseUrl: url,
    requests,
    enqueue(...turns) {
      queue.push(...turns);
    },
    setResponder(responder) {
      fallbackResponder = responder;
    },
    reset() {
      queue.length = 0;
      requests.length = 0;
      fallbackResponder = undefined;
    },
    async close() {
      for (const controller of activeControllers) controller.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
