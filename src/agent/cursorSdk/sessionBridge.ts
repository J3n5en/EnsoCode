import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { type AgentToolResult, runToolCall } from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  getCurrentSystemPrompt,
  type JsonObject,
  type ToolCall,
} from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { type EnsoAppendSkill, ensoSystemAppend } from '@shared/agy/systemAppend';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import {
  buildCursorSdkPrompt,
  type CursorSdkPromptMessage,
  countPriorAssistantTurns,
  textOfContent,
} from '@shared/cursorSdk/promptBuilder';
import { buildCursorSdkToolSpecs, type ExposableCursorSdkTool } from '@shared/cursorSdk/tools';
import { emptyUsage } from '@shared/providers/piProviderTypes';
import { type ContextRecoveryStore, slicePriorHistoryMessages } from '../contextRecovery';
import {
  type CursorSdkCustomTool,
  type CursorSdkCustomToolContent,
  type CursorSdkModule,
  type CursorSdkRun,
  type CursorSdkTokenUsage,
  loadCursorSdkModule,
} from './sdkLoader';
import {
  cursorSdkSessionMapPath,
  cursorSdkSessionStoreDir,
  fingerprintCursorApiKey,
  readCursorSdkSession,
  writeCursorSdkSession,
} from './sessionStore';

type SessionEvent = { type: string; [key: string]: unknown };
type SessionListener = (event: SessionEvent) => void;
type Part = { type: string; id?: string; [key: string]: unknown };
type AssistantLike = { role: string; content: Part[]; [key: string]: unknown };

interface ToolCard {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'in_progress' | 'completed' | 'failed';
  result?: AgentToolResult<unknown>;
  isError?: boolean;
}

export interface CursorSdkTurnHooks {
  messages: readonly CursorSdkPromptMessage[];
  modelId: string;
  providerId: string;
  apiKey: string;
  signal?: AbortSignal;
  onText: (delta: string) => void;
  onThinking: (delta: string) => void;
  onTool: (tool: { id: string; name: string; args: Record<string, unknown> }) => void;
}

export interface CursorSdkTurnResult {
  stopReason: 'stop' | 'aborted' | 'error';
  errorMessage?: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
  };
}

export interface CursorSdkSessionBridge {
  runTurn(input: CursorSdkTurnHooks): Promise<CursorSdkTurnResult>;
}

const boundBridge = new AsyncLocalStorage<CursorSdkSessionBridge>();
const configuredSdks = new WeakSet<object>();

export function getCursorSdkBridge(): CursorSdkSessionBridge | undefined {
  return boundBridge.getStore();
}

/**
 * 每个 EnsoCode 会话一个 store 目录：删除会话时整目录删掉即可，不必改写别的会话共用的 ndjson。
 * JsonlLocalAgentStore 只记 rootDir、写入按进程串行，每轮新建一个实例即可；store 显式传给
 * create/resume，不设全局默认 store。
 */
function openSessionStore(sdk: CursorSdkModule, agentDataDir: string, ensoSessionId: string) {
  if (!configuredSdks.has(sdk)) {
    // 走 HTTP/1.1 SSE，使流请求经过 Node 全局 fetch / undici 代理路由器（兼容全局代理与单渠道自定义代理）
    sdk.configureCursorSdk({ local: { useHttp1ForAgent: true } });
    configuredSdks.add(sdk);
  }
  const storeDir = cursorSdkSessionStoreDir(agentDataDir, ensoSessionId);
  fs.mkdirSync(storeDir, { recursive: true });
  return new sdk.JsonlLocalAgentStore(storeDir);
}

export function attachCursorSdkBridgeToSession(
  session: AgentSession,
  options: {
    ensoSessionId: string;
    cwd: string;
    sessionDir: string;
    agentDataDir: string;
    planActive: () => boolean;
    resumable?: boolean;
    loadSdk?: () => Promise<CursorSdkModule>;
    /** 当轮技能。不从 pi 的 skills 段拆，每轮现取，重载后下一轮跟上 */
    skills?: () => readonly EnsoAppendSkill[];
    /** 可选：跨 Harness / 跨账号切换时的幂等上下文恢复存储 */
    contextRecovery?: ContextRecoveryStore;
  }
): CursorSdkSessionBridge {
  const tools = new Map<string, ToolCard>();
  const storeFile = cursorSdkSessionMapPath(options.sessionDir);
  const resumable = options.resumable !== false;
  let activeTurn: CursorSdkTurnHooks | undefined;
  let activeRun: CursorSdkRun | undefined;
  let hookedSteer = false;

  const emit: SessionListener = (event) => {
    (session as unknown as { _emit?: SessionListener })._emit?.call(session, event);
  };

  const ensureSteerHooked = () => {
    if (hookedSteer) return;
    hookedSteer = true;
    const agent = session.agent as { steer?: (message: unknown) => void } | undefined;
    const origSteer = agent?.steer;
    if (agent && typeof origSteer === 'function') {
      agent.steer = (message: unknown) => {
        origSteer.call(agent, message);
        const row = message as CursorSdkPromptMessage | undefined;
        if (row?.role === 'user' && activeRun?.steer) {
          const text = textOfContent(row.content).trim();
          if (text) void activeRun.steer(text).catch(() => {});
        }
      };
    }
  };

  const callEnsoTool = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<{ content: CursorSdkCustomToolContent[]; isError?: boolean }> => {
    const hooks = activeTurn;
    if (!hooks) {
      return { content: [{ type: 'text', text: 'No EnsoCode turn is running.' }], isError: true };
    }
    // Cursor SDK 原始 toolCallId 中可能含换行符 \n，这里统一铸造干净的 enso_<uuid>
    const id = `enso_${randomUUID()}`;
    tools.set(id, { id, name, args, status: 'in_progress' });
    hooks.onTool({ id, name, args });
    emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });

    const toolCall: ToolCall = { type: 'toolCall', id, name, arguments: args as JsonObject };
    const outcome = await runToolCall(toolCall, {
      tools: session.agent.state.tools,
      assistantMessage: issuingMessage(toolCall, hooks.providerId, hooks.modelId),
      context: { messages: session.agent.state.messages, tools: session.agent.state.tools },
      beforeToolCall: session.agent.beforeToolCall,
      afterToolCall: session.agent.afterToolCall,
      signal: hooks.signal,
      onUpdate: (partialResult) =>
        emit({
          type: 'tool_execution_update',
          toolCallId: id,
          toolName: name,
          args,
          partialResult,
        }),
    });

    const card = tools.get(id);
    if (card) {
      card.status = outcome.isError ? 'failed' : 'completed';
      card.result = outcome.result;
      card.isError = outcome.isError;
    }
    emit({
      type: 'tool_execution_end',
      toolCallId: id,
      toolName: name,
      result: outcome.result,
      isError: outcome.isError,
    });

    return {
      content: toCustomToolContent(outcome.result.content),
      ...(outcome.isError ? { isError: true } : {}),
    };
  };

  const buildCustomToolsMap = (): Record<string, CursorSdkCustomTool> => {
    const specs = buildCursorSdkToolSpecs(
      session.agent.state.tools as unknown as readonly ExposableCursorSdkTool[]
    );
    const map: Record<string, CursorSdkCustomTool> = {};
    for (const spec of specs) {
      map[spec.name] = {
        description: spec.description,
        inputSchema: spec.inputSchema,
        ...(spec.annotations ? { annotations: spec.annotations } : {}),
        execute: (args) => callEnsoTool(spec.name, args ?? {}),
      };
    }
    return map;
  };

  const bridge: CursorSdkSessionBridge = {
    async runTurn(input) {
      const sdk = await (options.loadSdk
        ? options.loadSdk()
        : loadCursorSdkModule(options.agentDataDir));
      const store = openSessionStore(sdk, options.agentDataDir, options.ensoSessionId);
      const planMode = options.planActive();
      const mode: 'agent' | 'plan' = planMode ? 'plan' : 'agent';
      const systemAppend = ensoSystemAppend(
        getCurrentSystemPrompt(input.messages as never),
        '',
        options.skills?.()
      );
      const keyFingerprint = fingerprintCursorApiKey(input.apiKey);
      const priorTurns = countPriorAssistantTurns(input.messages);
      const saved = resumable ? readCursorSdkSession(storeFile, options.ensoSessionId) : undefined;
      const trailingUser = [...input.messages].reverse().find((msg) => msg.role === 'user');
      const isSlashCommand = trailingUser
        ? textOfContent(trailingUser.content).trimStart().startsWith('/')
        : false;
      const recovery = !isSlashCommand
        ? options.contextRecovery?.preparePayload(
            options.ensoSessionId,
            slicePriorHistoryMessages(input.messages),
            { toHarness: 'cursorSdk' }
          )
        : undefined;

      // 满足同一 API Key、无待恢复上下文边界且会话未发生回滚（当前前置轮数 >= 已存轮数）时才复用 SDK agentId
      const canResume =
        !recovery &&
        Boolean(saved) &&
        saved!.keyFingerprint === keyFingerprint &&
        priorTurns >= saved!.assistantTurns;

      const customTools = buildCustomToolsMap();
      let sdkAgent: Awaited<ReturnType<CursorSdkModule['Agent']['create']>> | undefined;
      let resumedExisting = false;

      if (canResume && saved) {
        try {
          sdkAgent = await sdk.Agent.resume(saved.agentId, {
            apiKey: input.apiKey,
            model: { id: input.modelId },
            tools: ['mcp'],
            mode,
            local: {
              cwd: options.cwd,
              store,
              settingSources: [],
              customTools,
            },
          });
          resumedExisting = true;
        } catch {
          sdkAgent = undefined;
          resumedExisting = false;
        }
      }

      if (!sdkAgent) {
        sdkAgent = await sdk.Agent.create({
          apiKey: input.apiKey,
          model: { id: input.modelId },
          tools: ['mcp'],
          mode,
          local: {
            cwd: options.cwd,
            store,
            settingSources: [],
            customTools,
          },
        });
      }

      const includeInstructions =
        !resumedExisting ||
        saved?.needsInstructionsReinject === true ||
        saved?.sentMode !== mode ||
        saved?.sentAppend !== systemAppend;
      const includePriorHistory = !resumedExisting && priorTurns > 0 && !recovery?.promptBlock;
      const builtPrompt = buildCursorSdkPrompt({
        messages: input.messages,
        planMode,
        includeInstructions,
        includePriorHistory,
        systemAppend,
      });
      const promptText =
        !builtPrompt.passthrough && recovery?.promptBlock
          ? injectRecoveryBlock(builtPrompt.text, recovery.promptBlock)
          : builtPrompt.text;

      ensureSteerHooked();
      activeTurn = input;
      let latestUsage: CursorSdkTokenUsage | undefined;
      let emittedText = false;
      let sdkCompacted = false;

      try {
        const payload =
          builtPrompt.images.length > 0
            ? { text: promptText, images: builtPrompt.images }
            : promptText;

        const run = await sdkAgent.send(payload, {
          model: { id: input.modelId },
          mode,
          onDelta: ({ update }) => {
            if (
              update.type === 'thinking-delta' &&
              typeof update.text === 'string' &&
              update.text
            ) {
              input.onThinking(update.text);
            } else if (
              update.type === 'text-delta' &&
              typeof update.text === 'string' &&
              update.text
            ) {
              emittedText = true;
              input.onText(update.text);
            } else if (update.type === 'turn-ended' && update.usage) {
              latestUsage = update.usage;
            } else if (
              (update.type === 'summary-completed' && update.failed !== true) ||
              update.type === 'summary'
            ) {
              sdkCompacted = true;
            }
          },
          local: {
            force: true,
            customTools,
          },
        });
        activeRun = run;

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
            } else if (msg.type === 'summary' && msg.status === 'completed') {
              sdkCompacted = true;
            }
          }
          const final = await run.wait();
          if (final.usage) latestUsage = final.usage;
          if (!emittedText && typeof final.result === 'string' && final.result) {
            input.onText(final.result);
          }

          const usage = normalizeUsage(latestUsage);
          if (final.status === 'cancelled' || input.signal?.aborted) {
            if (resumable && sdkCompacted && saved) {
              writeCursorSdkSession(storeFile, options.ensoSessionId, {
                ...saved,
                needsInstructionsReinject: true,
              });
            }
            return { stopReason: 'aborted', usage };
          }
          if (final.status === 'error') {
            if (resumable && sdkCompacted && saved) {
              writeCursorSdkSession(storeFile, options.ensoSessionId, {
                ...saved,
                needsInstructionsReinject: true,
              });
            }
            return {
              stopReason: 'error',
              errorMessage: final.error?.message || 'Cursor SDK run failed',
              usage,
            };
          }

          // 斜杠命令透传时 instructions / 历史都没发：新建的 agent 不记映射（下一轮重建并补发历史），
          // 续接的 agent 保留上次记下的已发送状态（含待重注入标记），下一轮照样补发 instructions
          if (resumable && !(builtPrompt.passthrough && !resumedExisting)) {
            const sent = builtPrompt.passthrough && saved ? saved : undefined;
            const needsReinject =
              sdkCompacted ||
              (builtPrompt.passthrough === true && saved?.needsInstructionsReinject === true);
            writeCursorSdkSession(storeFile, options.ensoSessionId, {
              agentId: sdkAgent.agentId,
              assistantTurns: priorTurns + 1,
              keyFingerprint,
              sentMode: sent ? sent.sentMode : mode,
              sentAppend: sent ? sent.sentAppend : systemAppend,
              ...(needsReinject ? { needsInstructionsReinject: true } : {}),
            });
          }
          if (recovery && !builtPrompt.passthrough && sdkAgent.agentId) {
            options.contextRecovery?.ack(options.ensoSessionId, sdkAgent.agentId);
          }
          return { stopReason: 'stop', usage };
        } finally {
          input.signal?.removeEventListener('abort', onAbort);
        }
      } finally {
        activeRun = undefined;
        activeTurn = undefined;
        try {
          sdkAgent.close();
        } catch {
          // 忽略关闭异常
        }
      }
    },
  };

  session.subscribe(((event: SessionEvent) => {
    if (event.type === 'message_end') settleCursorSdkTools(session, event.message, tools);
  }) as Parameters<AgentSession['subscribe']>[0]);

  const agent = session.agent as { streamFunction?: (...args: unknown[]) => unknown } | undefined;
  const origStream = agent?.streamFunction;
  if (agent && typeof origStream === 'function') {
    agent.streamFunction = (...args: unknown[]) =>
      isAgentLoopRequest(args[2])
        ? boundBridge.run(bridge, () => origStream.apply(agent, args))
        : origStream.apply(agent, args);
  }

  return bridge;
}

function isAgentLoopRequest(options: unknown): boolean {
  return (
    typeof options === 'object' &&
    options !== null &&
    typeof (options as { convertToLlm?: unknown }).convertToLlm === 'function'
  );
}

function normalizeUsage(raw: CursorSdkTokenUsage | undefined) {
  const input = raw?.inputTokens ?? 0;
  const output = raw?.outputTokens ?? 0;
  const cacheRead = raw?.cacheReadTokens ?? 0;
  const cacheWrite = raw?.cacheWriteTokens ?? 0;
  const totalTokens = raw?.totalTokens ?? input + output;
  return { input, output, cacheRead, cacheWrite, totalTokens };
}

function toCustomToolContent(content: unknown): CursorSdkCustomToolContent[] {
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const out: CursorSdkCustomToolContent[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { type?: string; text?: string; data?: string; mimeType?: string };
    if (rec.type === 'text' && typeof rec.text === 'string') {
      out.push({ type: 'text', text: rec.text });
    } else if (rec.type === 'image' && typeof rec.data === 'string') {
      out.push({
        type: 'image',
        data: rec.data,
        mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : 'image/png',
      });
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }];
}

function issuingMessage(toolCall: ToolCall, provider: string, model: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [toolCall],
    api: CURSOR_SDK_API_ID,
    provider,
    model,
    usage: emptyUsage(),
    stopReason: 'toolUse',
    timestamp: Date.now(),
  } as AssistantMessage;
}

function toolResultContent(tool: ToolCard) {
  if (tool.result) return { ...tool.result, isError: tool.isError === true };
  return {
    content: [{ type: 'text', text: tool.status }],
    isError: tool.status !== 'completed',
  };
}

function settleCursorSdkTools(
  session: AgentSession,
  message: unknown,
  tools: Map<string, ToolCard>
): void {
  const final = message as AssistantLike | undefined;
  if (
    final?.role !== 'assistant' ||
    final.api !== CURSOR_SDK_API_ID ||
    !Array.isArray(final.content)
  ) {
    return;
  }
  if (!final.content.some((part) => part.type === 'toolCall')) return;

  const inserted: unknown[] = [];
  let segment: Part[] = [];
  const flush = () => {
    inserted.push({
      role: 'assistant',
      content: segment,
      api: final.api,
      provider: final.provider,
      model: final.model,
      usage: emptyUsage(),
      stopReason: 'toolUse',
      timestamp: final.timestamp,
    });
    for (const part of segment) {
      if (part.type !== 'toolCall' || !part.id) continue;
      const tool = tools.get(part.id);
      const fallback: ToolCard = {
        id: part.id,
        name: String(part.name ?? 'tool'),
        args: {},
        status: 'completed',
      };
      const body = toolResultContent(tool ?? fallback);
      inserted.push({
        role: 'toolResult',
        toolCallId: part.id,
        toolName: tool?.name ?? fallback.name,
        content: body.content,
        ...('details' in body && body.details !== undefined ? { details: body.details } : {}),
        isError: body.isError,
        timestamp: Date.now(),
      });
      tools.delete(part.id);
    }
    segment = [];
  };

  final.content.forEach((part, index) => {
    segment.push(part);
    const next = final.content[index + 1];
    if (part.type === 'toolCall' && next?.type !== 'toolCall') flush();
  });
  final.content = segment;

  const list = liveMessages(session);
  const at = list ? list.lastIndexOf(final) : -1;
  if (list && at >= 0) list.splice(at, 0, ...inserted);
  for (const entry of inserted) {
    session.sessionManager.appendMessage(
      entry as Parameters<AgentSession['sessionManager']['appendMessage']>[0]
    );
  }
}

function liveMessages(session: AgentSession): unknown[] | undefined {
  const direct = (session as { messages?: unknown }).messages;
  if (Array.isArray(direct)) return direct;
  const nested = (session as { agent?: { state?: { messages?: unknown[] } } }).agent?.state
    ?.messages;
  return Array.isArray(nested) ? nested : undefined;
}

function injectRecoveryBlock(promptText: string, recoveryBlock: string): string {
  const marker = '<user_request>\n';
  const idx = promptText.indexOf(marker);
  if (idx >= 0) {
    return `${promptText.slice(0, idx)}${recoveryBlock}\n\n${promptText.slice(idx)}`;
  }
  return promptText ? `${recoveryBlock}\n\n${promptText}` : recoveryBlock;
}
