import { type Api, type Context, type Model, normalizeContext } from '@earendil-works/pi-ai';
import { streamSimple as anthropicStreamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as completionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responsesStreamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { afterEach, describe, expect, it } from 'vitest';
import { type MockLlmServer, startMockLlmServer } from './mockLlm';

const servers: MockLlmServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

async function createServer(): Promise<MockLlmServer> {
  const server = await startMockLlmServer();
  servers.push(server);
  return server;
}

const RATES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function makeModel(api: Api, baseUrl: string): Model<Api> {
  return {
    id: 'mock-model',
    name: 'mock-model',
    api,
    provider: api === 'anthropic-messages' ? 'anthropic' : 'openai',
    baseUrl,
    reasoning: false,
    input: ['text', 'image'],
    cost: RATES,
    contextWindow: 128_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

const simpleContext = (text = 'hello') =>
  normalizeContext({
    messages: [{ role: 'user', content: text, timestamp: 1 }],
  });

describe('MockLlmServer multi-protocol wire formats', () => {
  it('streams normal text and tool calls over OpenAI Chat Completions', async () => {
    const server = await createServer();
    server.enqueue({
      kind: 'stream',
      textChunks: ['Hello ', 'world'],
      toolCalls: [{ id: 'call_1', name: 'read', argChunks: ['{"path":', '"a.ts"}'] }],
      stopReason: 'tool_calls',
      usage: { input: 42, output: 12 },
    });

    const msg = await completionsStreamSimple(
      makeModel('openai-completions', server.openaiBaseUrl) as Model<'openai-completions'>,
      simpleContext(),
      { apiKey: 'test-key' }
    ).result();

    expect(msg.stopReason).toBe('toolUse');
    expect(msg.content).toEqual([
      { type: 'text', text: 'Hello world' },
      { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a.ts' } },
    ]);
    expect(msg.usage.input).toBe(42);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.protocol).toBe('openai-completions');
    expect(server.requests[0]?.hasImage).toBe(false);
  });

  it('streams normal text and tool calls over OpenAI Responses', async () => {
    const server = await createServer();
    server.enqueue({
      kind: 'stream',
      textChunks: ['Checking ', 'file.'],
      toolCalls: [{ id: 'call_r1', name: 'read', argChunks: ['{"path":"b.ts"}'] }],
      usage: { input: 30, output: 9 },
    });

    const msg = await responsesStreamSimple(
      makeModel('openai-responses', server.openaiBaseUrl) as Model<'openai-responses'>,
      simpleContext(),
      { apiKey: 'test-key' }
    ).result();

    expect(msg.stopReason).toBe('toolUse');
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'Checking file.' });
    expect(msg.content[1]).toMatchObject({
      type: 'toolCall',
      name: 'read',
      arguments: { path: 'b.ts' },
    });
    expect(server.requests[0]?.protocol).toBe('openai-responses');
  });

  it('streams normal text and tool calls over Anthropic Messages', async () => {
    const server = await createServer();
    server.enqueue({
      kind: 'stream',
      textChunks: ['Hi ', 'there'],
      toolCalls: [{ id: 'toolu_1', name: 'read', argChunks: ['{"path":', '"c.ts"}'] }],
      usage: { input: 25, output: 7 },
    });

    const msg = await anthropicStreamSimple(
      makeModel('anthropic-messages', server.anthropicBaseUrl) as Model<'anthropic-messages'>,
      simpleContext(),
      { apiKey: 'test-key' }
    ).result();

    expect(msg.stopReason).toBe('toolUse');
    expect(msg.content).toEqual([
      { type: 'text', text: 'Hi there' },
      { type: 'toolCall', id: 'toolu_1', name: 'read', arguments: { path: 'c.ts' } },
    ]);
    expect(server.requests[0]?.protocol).toBe('anthropic-messages');
  });

  it('scripts stalls that unblock cleanly when aborted by caller', async () => {
    const server = await createServer();
    server.enqueue({ kind: 'stall', textChunks: ['partial'] });

    const controller = new AbortController();
    const stream = completionsStreamSimple(
      makeModel('openai-completions', server.openaiBaseUrl) as Model<'openai-completions'>,
      simpleContext(),
      { apiKey: 'test-key', signal: controller.signal }
    );

    const seen: string[] = [];
    for await (const event of stream) {
      seen.push(event.type);
      if (event.type === 'text_delta') {
        controller.abort();
      }
    }
    const final = await stream.result();
    expect(seen).toContain('text_delta');
    expect(final.stopReason).toBe('aborted');
  });

  it('scripts mid-stream errors, image-rejection errors, and context-window rejections', async () => {
    const server = await createServer();
    server.enqueue(
      { kind: 'mid-stream-error', textChunks: ['half'], message: 'gateway broke mid-stream' },
      { kind: 'image-rejection' },
      { kind: 'context-window-exceeded', maxTokens: 32_768, requestedTokens: 50_000 }
    );

    const midErr = await anthropicStreamSimple(
      makeModel('anthropic-messages', server.anthropicBaseUrl) as Model<'anthropic-messages'>,
      simpleContext(),
      { apiKey: 'test-key', maxRetries: 0 }
    ).result();
    expect(midErr.stopReason).toBe('error');
    expect(midErr.errorMessage).toContain('gateway broke mid-stream');

    const imgErr = await completionsStreamSimple(
      makeModel('openai-completions', server.openaiBaseUrl) as Model<'openai-completions'>,
      normalizeContext({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe' },
              { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
            ],
            timestamp: 1,
          },
        ],
      } as Context),
      { apiKey: 'test-key', maxRetries: 0 }
    ).result();
    expect(imgErr.stopReason).toBe('error');
    expect(imgErr.errorMessage).toMatch(/image_url is not supported/i);
    expect(server.requests[1]?.hasImage).toBe(true);

    const ctxErr = await responsesStreamSimple(
      makeModel('openai-responses', server.openaiBaseUrl) as Model<'openai-responses'>,
      simpleContext(),
      { apiKey: 'test-key', maxRetries: 0 }
    ).result();
    expect(ctxErr.stopReason).toBe('error');
    expect(ctxErr.errorMessage).toMatch(/50000 tokens/);
  });
});
