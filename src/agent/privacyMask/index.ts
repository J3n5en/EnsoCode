import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Message,
  type Model,
  type Tool,
} from '@earendil-works/pi-ai';
import { type MaskReport, MaskReportBuilder, type MaskWhere } from '@shared/privacyMask/report';
import { isLargeBase64Payload } from '@shared/privacyMask/rules';
import type { MaskOptions, PrivacyVault } from '@shared/privacyMask/vault';

type Text = { type: 'text'; text: string };

export function maskDeep(
  v: PrivacyVault,
  value: unknown,
  report: MaskReportBuilder,
  where: MaskWhere = 'tool_args',
  options?: MaskOptions
): unknown {
  if (typeof value === 'string') {
    return isLargeBase64Payload(value) ? value : v.mask(value, where, report, options);
  }
  const scopePrefix = options?.scopeKey;
  if (Array.isArray(value))
    return value.map((x, idx) =>
      maskDeep(
        v,
        x,
        report,
        where,
        scopePrefix !== undefined ? { ...options, scopeKey: `${scopePrefix}[${idx}]` } : options
      )
    );
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, x]) => [
        k,
        maskDeep(
          v,
          x,
          report,
          where,
          scopePrefix !== undefined ? { ...options, scopeKey: `${scopePrefix}.${k}` } : options
        ),
      ])
    );
  return value;
}

function restoreDeep(v: PrivacyVault, value: unknown, report?: MaskReportBuilder): unknown {
  if (typeof value === 'string')
    return isLargeBase64Payload(value) ? value : v.restore(value, report);
  if (Array.isArray(value)) return value.map((x) => restoreDeep(v, x, report));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, x]) => [k, restoreDeep(v, x, report)])
    );
  return value;
}

const maskTexts = <T extends { type: string }>(
  v: PrivacyVault,
  parts: T[],
  where: MaskWhere,
  report: MaskReportBuilder,
  options: MaskOptions,
  scopePrefix: string
): T[] =>
  parts.map((p, idx) =>
    p.type === 'text'
      ? {
          ...p,
          text: v.mask((p as unknown as Text).text, where, report, {
            ...options,
            scopeKey: `${scopePrefix}:p:${idx}`,
          }),
        }
      : p
  );

const maskTools = (
  v: PrivacyVault,
  tools: Tool[],
  report: MaskReportBuilder,
  scopePrefix: string
): Tool[] =>
  tools.map((t, idx) => ({
    ...t,
    description: v.mask(t.description, 'tools', report, {
      allowBlock: false,
      freezeHistory: true,
      scopeKey: `${scopePrefix}:${idx}:${t.name}`,
    }),
  }));

function maskMessage(
  v: PrivacyVault,
  m: Message,
  report: MaskReportBuilder,
  fresh: boolean,
  index: number
): Message {
  const prefix = `m:${index}`;
  const historyOptions: MaskOptions = { allowBlock: false, freezeHistory: true };
  const turnOptions: MaskOptions = { allowBlock: fresh, freezeHistory: !fresh };
  switch (m.role) {
    case 'system':
      return {
        ...m,
        content:
          typeof m.content === 'string'
            ? v.mask(m.content, 'system', report, { ...historyOptions, scopeKey: prefix })
            : maskTexts(v, m.content, 'system', report, historyOptions, prefix),
        ...(m.sections && {
          sections: Object.fromEntries(
            Object.entries(m.sections).map(([k, s]) => [
              k,
              typeof s === 'string'
                ? v.mask(s, 'system', report, { ...historyOptions, scopeKey: `${prefix}:s:${k}` })
                : s,
            ])
          ),
        }),
        ...(m.toolsAdded && { toolsAdded: maskTools(v, m.toolsAdded, report, `${prefix}:t`) }),
      };
    case 'user':
      return {
        ...m,
        content:
          typeof m.content === 'string'
            ? v.mask(m.content, 'user', report, { ...turnOptions, scopeKey: prefix })
            : maskTexts(v, m.content, 'user', report, turnOptions, prefix),
      };
    case 'toolResult':
      return { ...m, content: maskTexts(v, m.content, 'tool_result', report, turnOptions, prefix) };
    case 'assistant':
      return {
        ...m,
        content: m.content.map((b, bi) => {
          if (b.type === 'text')
            return {
              ...b,
              text: v.mask(b.text, 'assistant', report, {
                ...historyOptions,
                scopeKey: `${prefix}:p:${bi}`,
              }),
            };
          if (b.type === 'toolCall')
            return {
              ...b,
              arguments: maskDeep(v, b.arguments, report, 'tool_args', {
                ...historyOptions,
                scopeKey: `${prefix}:tc:${bi}`,
              }) as typeof b.arguments,
            };
          // 签名 / 加密的 thinking 按厂商原文回传，改一个字都会失效
          if (b.redacted || b.thinkingSignature) return b;
          return { ...b, thinking: v.maskKnown(b.thinking) };
        }),
      };
    default:
      return m;
  }
}

/** 返回新对象，绝不改写会话持有的 Context；被拦截或异常时丢弃 sentKnown 暂存 */
export function maskContext(v: PrivacyVault, context: Context, report: MaskReportBuilder): Context {
  // 拦截只针对上次回复之后新进入上下文的内容（新用户消息、新工具输出）
  let lastAssistant = -1;
  context.messages.forEach((m, i) => {
    if (m.role === 'assistant') lastAssistant = i;
  });
  const tx = v.beginSentFreeze();
  let masked: Context;
  try {
    masked = {
      ...context,
      ...(context.systemPrompt !== undefined && {
        systemPrompt: v.mask(context.systemPrompt, 'system', report, {
          allowBlock: false,
          freezeHistory: true,
          scopeKey: 'sys',
        }),
      }),
      ...(context.tools && { tools: maskTools(v, context.tools, report, 'tools') }),
      messages: context.messages.map((m, i) => maskMessage(v, m, report, i > lastAssistant, i)),
    };
  } catch (err) {
    tx.discard();
    throw err;
  }
  if (report.blocked) tx.discard();
  else tx.commit();
  return masked;
}

function shownText(v: PrivacyVault, raw: string): string {
  return v.restore(raw.slice(0, raw.length - v.holdLength(raw)));
}

function restoreMessage(
  v: PrivacyVault,
  m: AssistantMessage,
  final: boolean,
  report?: MaskReportBuilder
): AssistantMessage {
  return {
    ...m,
    content: m.content.map((b) => {
      if (b.type === 'text')
        return { ...b, text: final ? v.restore(b.text, report) : shownText(v, b.text) };
      if (b.type === 'toolCall')
        return {
          ...b,
          arguments: restoreDeep(v, b.arguments, final ? report : undefined) as typeof b.arguments,
        };
      // thinking 保留占位符：下一轮原样回传才能通过签名校验
      return b;
    }),
  };
}

function errorMessage(model: Model<Api>, text: string): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    timestamp: Date.now(),
    stopReason: 'error',
    errorMessage: text,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function errorStream(model: Model<Api>, text: string): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const message = errorMessage(model, text);
  out.push({ type: 'error', reason: 'error', error: message });
  out.end(message);
  return out;
}

function sanitizeErrorDetail(v: PrivacyVault, err: unknown): string {
  if (!(err instanceof Error) || !err.message) return '';
  try {
    const masked = v.active
      ? v.maskKnown(
          v.mask(err.message, 'assistant', new MaskReportBuilder(), { allowBlock: false })
        )
      : v.maskKnown(err.message);
    return masked.trim().slice(0, 500);
  } catch {
    return '';
  }
}

export function restoreStream(
  v: PrivacyVault,
  input: AssistantMessageEventStream,
  report: MaskReportBuilder,
  onFinish: () => void,
  model?: Model<Api>
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const emitted = new Map<number, string>();
  let final: AssistantMessage | undefined;
  const finish = (message: AssistantMessage) => {
    if (!final) {
      final = restoreMessage(v, message, true, report);
      onFinish();
    }
    return final;
  };
  void (async () => {
    try {
      for await (const event of input) {
        switch (event.type) {
          case 'text_delta': {
            const block = event.partial.content[event.contentIndex];
            const shown = block?.type === 'text' ? shownText(v, block.text) : event.delta;
            const prev = emitted.get(event.contentIndex) ?? '';
            if (!shown.startsWith(prev) || shown.length === prev.length) break;
            emitted.set(event.contentIndex, shown);
            out.push({
              ...event,
              delta: shown.slice(prev.length),
              partial: restoreMessage(v, event.partial, false),
            });
            break;
          }
          case 'text_end': {
            const content = v.restore(event.content);
            const prev = emitted.get(event.contentIndex) ?? '';
            const partial = restoreMessage(v, event.partial, false);
            const block = partial.content[event.contentIndex];
            if (block?.type === 'text') block.text = content;
            // 冲刷扣留的尾巴，保证 delta 拼接与最终正文一致
            if (content.startsWith(prev) && content.length > prev.length)
              out.push({
                type: 'text_delta',
                contentIndex: event.contentIndex,
                delta: content.slice(prev.length),
                partial,
              });
            emitted.set(event.contentIndex, content);
            out.push({ ...event, content, partial });
            break;
          }
          case 'toolcall_end':
            out.push({
              ...event,
              toolCall: {
                ...event.toolCall,
                arguments: restoreDeep(
                  v,
                  event.toolCall.arguments
                ) as typeof event.toolCall.arguments,
              },
              partial: restoreMessage(v, event.partial, false),
            });
            break;
          case 'done':
            out.push({ ...event, message: finish(event.message) });
            break;
          case 'error':
            out.push({ ...event, error: finish(event.error) });
            break;
          default:
            out.push({ ...event, partial: restoreMessage(v, event.partial, false) });
        }
      }
      out.end(final ?? finish(await input.result()));
    } catch (err) {
      const detail = sanitizeErrorDetail(v, err);
      const message = errorMessage(
        model ?? ({ api: 'unknown', provider: 'unknown', id: 'unknown' } as unknown as Model<Api>),
        detail
          ? `Privacy masking could not restore the model response: ${detail}`
          : 'Privacy masking could not restore the model response.'
      );
      out.push({ type: 'error', reason: 'error', error: message });
      out.end(message);
    }
  })();
  return out;
}

function blockedText(report: MaskReport): string {
  const items = [
    ...new Set(
      report.hits.filter((h) => h.action === 'block').map((h) => `${h.kind} in ${h.where}`)
    ),
  ];
  // 文案避开 pi 可重试错误关键词，不带 preview 长度数字
  return (
    `Privacy masking blocked this request (${items.join(', ')}). Nothing was sent to the model. ` +
    'Send again to continue with these values masked, or add them to the allow list.'
  );
}

export const isVirtualModel = (model: Model<Api>) => model.api === 'pi-virtual';

type StreamLike<O> = (
  model: Model<Api>,
  context: Context,
  options?: O
) => AssistantMessageEventStream;

/** 出站脱敏 + 入站还原；任何脱敏异常都 fail closed，不做明文回退 */
export function wrapStreamFn<O>(
  getVault: () => PrivacyVault,
  inner: StreamLike<O>,
  onReport: (report: MaskReport, model: Model<Api>) => void
): StreamLike<O> {
  return (model, context, options) => {
    const v = getVault();
    // 虚拟模型由 runtime 递归到真实模型时再处理，避免两遍脱敏
    if (!v.active || isVirtualModel(model)) return inner(model, context, options);
    const report = new MaskReportBuilder();
    let masked: Context;
    try {
      masked = maskContext(v, context, report);
    } catch {
      return errorStream(model, 'Privacy masking failed, so the request was not sent.');
    }
    const emit = () => {
      if (report.empty) return;
      try {
        onReport(report.build(), model);
      } catch {
        // 记录失败不影响请求
      }
    };
    if (report.blocked) {
      const built = report.build();
      emit();
      return errorStream(model, blockedText(built));
    }
    return restoreStream(v, inner(model, masked, options), report, emit, model);
  };
}
