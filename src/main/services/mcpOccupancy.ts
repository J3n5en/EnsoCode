import { mcpHeaders } from '@shared/mcpConfig';
import type { OccupancyTool } from '@shared/occupancy';
import type { McpServerEntry } from '@shared/types';
import { assignMcpToolNames } from '../../agent/mcpNames';
import { getMcpToolCatalog } from './mcpToolCatalog';

const PROBE_TIMEOUT_MS = 8_000;
const CLOSE_TIMEOUT_MS = 1_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function requestInit(server: McpServerEntry) {
  const headers = mcpHeaders(server.headers);
  return headers ? { requestInit: { headers } } : undefined;
}

async function createTransport(server: McpServerEntry) {
  switch (server.transport) {
    case 'stdio': {
      if (!server.command) throw new Error('stdio server missing command');
      const { createStdioTransport } = await import('../../agent/mcpStdio');
      return createStdioTransport({
        command: server.command,
        args: server.args ?? [],
        env: { ...(process.env as Record<string, string>), ...(server.env ?? {}) },
      });
    }
    case 'http': {
      if (!server.url) throw new Error('http server missing url');
      const { StreamableHTTPClientTransport } = await import(
        '@modelcontextprotocol/sdk/client/streamableHttp.js'
      );
      return new StreamableHTTPClientTransport(new URL(server.url), requestInit(server));
    }
    case 'sse': {
      if (!server.url) throw new Error('sse server missing url');
      const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
      return new SSEClientTransport(new URL(server.url), requestInit(server));
    }
    default:
      throw new Error(`unknown transport: ${server.transport}`);
  }
}

type ProbedTool = { name: string; description?: string; inputSchema: unknown };

const MAX_CACHE_ENTRIES = 32;
const PROBE_FAILURE_TTL_MS = 30_000;
const cache = new Map<string, ProbedTool[]>();
/** 探测失败短时缓存：@ 每次打开都触发 listTools，失败的 server 不能每次重连 + 阻塞 8s */
const failures = new Map<string, { at: number; error: unknown }>();
/** 同配置并发探测合并为一次连接 */
const inflight = new Map<string, { token: symbol; promise: Promise<ProbedTool[]> }>();

function setCache(key: string, tools: ProbedTool[]): void {
  cache.delete(key);
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, tools);
}

export function clearMcpOccupancyCache(): void {
  cache.clear();
  failures.clear();
  inflight.clear();
}

export function getMcpOccupancyCacheSize(): number {
  return cache.size;
}

function cacheKey(server: McpServerEntry): string {
  return JSON.stringify([
    server.transport,
    server.command,
    server.args,
    server.env,
    server.url,
    ...(server.headers ? [server.headers] : []),
  ]);
}

export async function listMcpOccupancyTools(server: McpServerEntry): Promise<OccupancyTool[]> {
  const key = cacheKey(server);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return occupancies(server, hit);
  }
  const failed = failures.get(key);
  if (failed && Date.now() - failed.at < PROBE_FAILURE_TTL_MS) throw failed.error;
  let pending = inflight.get(key);
  if (!pending) {
    const token = Symbol();
    const promise = (async (): Promise<ProbedTool[]> => {
      try {
        const tools = await probeMcpTools(server);
        if (inflight.get(key)?.token === token) {
          failures.delete(key);
          if (tools.length > 0) {
            setCache(key, tools);
            getMcpToolCatalog().record(
              server,
              tools.map((tool) => tool.name)
            );
          }
        }
        return tools;
      } catch (error) {
        if (inflight.get(key)?.token === token) failures.set(key, { at: Date.now(), error });
        throw error;
      } finally {
        if (inflight.get(key)?.token === token) inflight.delete(key);
      }
    })();
    pending = { token, promise };
    inflight.set(key, pending);
  }
  return occupancies(server, await pending.promise);
}

function occupancies(server: McpServerEntry, tools: ProbedTool[]): OccupancyTool[] {
  const names = assignMcpToolNames(
    server.name,
    tools.map((tool) => tool.name)
  );
  return tools.map((tool, index) => ({
    name: names[index],
    description: tool.description,
    parameters: tool.inputSchema,
  }));
}

async function probeMcpTools(server: McpServerEntry): Promise<ProbedTool[]> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const client = new Client({ name: 'enso-code', version: '0.1.0' });
  try {
    return await withTimeout(
      (async () => {
        await client.connect(await createTransport(server));
        return (await client.listTools()).tools;
      })(),
      PROBE_TIMEOUT_MS,
      `probe ${server.name}`
    );
  } finally {
    await withTimeout(client.close(), CLOSE_TIMEOUT_MS, `close ${server.name}`).catch(
      () => undefined
    );
  }
}
