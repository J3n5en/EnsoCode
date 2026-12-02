import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import * as googleApi from '@earendil-works/pi-ai/api/google-generative-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { providerKeyFor } from '@shared/providers/providerKey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerCustomProviderModels } from './customProviderRegistry';
import { withGeminiToolSchema } from './geminiToolSchema';

/** rancher MCP 的真实写法：`""` 是「不过滤」占位，排在 enum 首项 */
const RANCHER_SCHEMA = {
  type: 'object',
  properties: {
    sortBy: { type: 'string', enum: ['', 'name', 'age'] },
    scope: { type: 'string', enum: [''] },
    type: { type: 'string', enum: ['', 'Normal', 'Warning'] },
    selectors: { type: 'array', items: { type: 'string', enum: ['', 'a'] } },
    shape: { anyOf: [{ type: 'string', enum: [''] }, { type: 'number' }] },
    emptyConst: { const: '' },
  },
};

const TOOL = { name: 'kubernetes_capacity', description: '容量', parameters: RANCHER_SCHEMA };

const context = {
  messages: [
    { role: 'system' as const, content: 'sys', toolsAdded: [TOOL], timestamp: 0 },
    { role: 'user' as const, content: 'hi', timestamp: 0 },
  ],
};

const model = {
  id: 'gemini-2.5-pro',
  name: 'gemini-2.5-pro',
  api: 'google-generative-ai',
  provider: 'axonhub',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as Model<Api>;

let server: Server;
let baseUrl: string;
const bodies: Record<string, unknown>[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' },
          ],
        })}\n\n`
      );
    });
  });
  const port = await new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  );
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  bodies.length = 0;
});

/** 走真实 pi-ai google 适配器发一次请求，返回真正发到线上的请求体 */
async function outboundBody(wrap: boolean): Promise<Record<string, unknown>> {
  const provider = {
    id: 'axonhub',
    stream: googleApi.stream as Provider['stream'],
    streamSimple: googleApi.streamSimple as Provider['streamSimple'],
  } as unknown as Provider;
  const target = wrap ? withGeminiToolSchema(provider) : provider;
  const stream = target.stream({ ...model, baseUrl }, context as never, { apiKey: 'k' } as never);
  await stream.result();
  const body = bodies.at(-1);
  if (!body) throw new Error('没有捕获到出站请求体');
  return body;
}

function declarations(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const tools = body.tools as Array<{ functionDeclarations?: Array<Record<string, unknown>> }>;
  return tools.flatMap((tool) => tool.functionDeclarations ?? []);
}

function collectEnums(node: unknown, out: unknown[][] = []): unknown[][] {
  if (Array.isArray(node)) {
    for (const entry of node) collectEnums(entry, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'enum' && Array.isArray(value)) out.push(value);
    else collectEnums(value, out);
  }
  return out;
}

describe('withGeminiToolSchema', () => {
  // 复现用户报的 400：rancher 的 `""` 占位没被清洗就直接进了 functionDeclarations
  it('未套清洗时原生 google 出口原样发出空串 enum', async () => {
    const [declaration] = declarations(await outboundBody(false));
    const schema = declaration?.parametersJsonSchema as {
      properties: { sortBy: { enum: unknown[] } };
    };
    expect(schema.properties.sortBy.enum).toEqual(['', 'name', 'age']);
  });

  it('套上清洗后真实请求体不含任何空串 enum', async () => {
    const body = await outboundBody(true);
    const [declaration] = declarations(body);
    const schema = declaration?.parametersJsonSchema as {
      properties: Record<string, { enum?: unknown[] }>;
    };
    expect(collectEnums(body).filter((values) => values.includes(''))).toEqual([]);
    expect(schema.properties.sortBy.enum).toEqual(['name', 'age']);
    expect(schema.properties.type.enum).toEqual(['Normal', 'Warning']);
    // 全空 enum 与 const: '' 退化成无约束，不留 enum 键
    expect(schema.properties.scope).toEqual({ type: 'string' });
    expect(schema.properties.emptyConst).toEqual({});
    expect(
      (schema.properties.selectors as unknown as { items: { enum?: unknown[] } }).items.enum
    ).toEqual(['a']);
    expect(JSON.stringify(body)).not.toContain('"enum":[""]');
  });

  it('非 Google 协议原样透传 options，不额外包一层 onPayload', () => {
    const seen: unknown[] = [];
    const provider = {
      id: 'x',
      stream: (_model: unknown, _context: unknown, options: unknown) => {
        seen.push(options);
        return { result: async () => undefined };
      },
      streamSimple: () => {
        throw new Error('unused');
      },
    } as unknown as Provider;
    const options = { apiKey: 'k' };
    withGeminiToolSchema(provider).stream(
      { api: 'anthropic-messages' } as Model<Api>,
      context as never,
      options as never
    );
    expect(seen[0]).toBe(options);
  });

  // 真正接线的一环：自定义 provider 注册后必须自己带上这道清洗
  it('自定义 google-generative-ai provider 注册后出口已套清洗', async () => {
    const native = new Map<string, Provider>();
    const runtime = {
      getModels: () => [],
      registerProvider: () => {},
      getProvider: (id: string) =>
        ({
          id,
          stream: googleApi.stream,
          streamSimple: googleApi.streamSimple,
        }) as unknown as Provider,
      registerNativeProvider: (provider: Provider) => native.set(provider.id, provider),
    } as unknown as ModelRuntime;
    const endpoint = { api: 'google-generative-ai' as const, baseUrl, apiKey: 'k' };
    registerCustomProviderModels(runtime, endpoint, [{ id: 'gemini-2.5-pro' }]);
    const registered = native.get(providerKeyFor(endpoint));
    if (!registered) throw new Error('native provider missing');
    await registered
      .stream(
        { ...model, baseUrl, provider: providerKeyFor(endpoint) },
        context as never,
        {
          apiKey: 'k',
        } as never
      )
      .result();
    const body = bodies.at(-1);
    if (!body) throw new Error('没有捕获到出站请求体');
    expect(collectEnums(body).filter((values) => values.includes(''))).toEqual([]);
  });
});
