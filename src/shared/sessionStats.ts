import type { ProjectedMessage, SessionUsageTotals, TokenUsage } from '@shared/types/agent';

/** 输出不足这个数的步不进峰值/最近/曲线：尾部几个 token 的突发会把速率算得虚高 */
export const MIN_RATE_OUTPUT_TOKENS = 32;
/** 速率曲线保留的最近步数 */
export const THROUGHPUT_SAMPLE_LIMIT = 30;

/** 出字速率（tok/s），分母只算首 token 到完成的流式时长，不含首 token 等待 */
export interface StreamThroughput {
  /** Σ输出 / Σ流式时长，所有可测步 */
  avg?: number;
  /** 输出达到 MIN_RATE_OUTPUT_TOKENS 的步里的最高速率 */
  peak?: number;
  /** 输出达到 MIN_RATE_OUTPUT_TOKENS 的最近一步速率 */
  latest?: number;
  /** 最近 THROUGHPUT_SAMPLE_LIMIT 个达标步的速率，旧→新 */
  samples: number[];
}

export interface SessionStats {
  /** 轮数 = user 消息数（每次 prompt 一轮） */
  turns: number;
  /** 步数 = assistant 消息数（一轮可含多步：文本↔工具交替） */
  steps: number;
  /** LLM 墙钟 = Σ(step 完成 − step 开始) */
  llmMs: number;
  /** 工具墙钟 = 同一轮内相邻 step 之间的间隙之和 */
  toolMs: number;
  /** 计费输入 = 未命中输入 + 缓存读 + 缓存写 */
  inputTokens: number;
  outputTokens: number;
  /** 缓存读占计费输入的百分比；无计费输入时为 null */
  cacheHitPercent: number | null;
  /** 首 token 平均延迟（ms）；无采样步时为 null */
  ttftAvgMs: number | null;
  /** 解码吞吐（tok/s）：有可测流式时长时等于 throughput.avg，否则按整段请求墙钟；都无则为 null */
  tokensPerSecond: number | null;
  throughput: StreamThroughput;
  /** 有费用的步之和（USD）；没有任何一步带费用时缺省 */
  costUsd?: number;
}

function stepTtftMs(message: ProjectedMessage): number | undefined {
  if (typeof message.ttft === 'number' && message.ttft > 0) return message.ttft;
  const timing = message.timing;
  if (!timing || timing.firstTokenMs === undefined) return undefined;
  return Math.max(0, timing.firstTokenMs - timing.stepStartMs);
}

function stepGenMs(message: ProjectedMessage): number | undefined {
  if (typeof message.duration === 'number' && message.duration > 0) return message.duration;
  const timing = message.timing;
  if (!timing || timing.completedMs === undefined) return undefined;
  return Math.max(0, timing.completedMs - timing.stepStartMs);
}

/** 首 token 到完成的流式时长；时刻缺失时退回 pi 的 duration − ttft，都没有则不可测 */
function stepStreamMs(message: ProjectedMessage): number | undefined {
  const timing = message.timing;
  if (timing?.firstTokenMs !== undefined && timing.completedMs !== undefined)
    return timing.completedMs - timing.firstTokenMs;
  if (typeof message.duration === 'number' && typeof message.ttft === 'number')
    return message.duration - message.ttft;
  return undefined;
}

const roundRate = (tokens: number, ms: number): number =>
  Math.round((tokens / (ms / 1000)) * 10) / 10;

export interface InputSplit {
  /** 缓存读：复用的前缀 */
  reused: number;
  /** 未命中输入 + 缓存写：本步按全价处理的新内容 */
  fresh: number;
  reusedPercent: number;
  freshPercent: number;
}

/** 最近一步（输入非零）的缓存复用/新增拆分；没有这样的步时为 undefined */
export function lastStepInputSplit(messages: readonly ProjectedMessage[]): InputSplit | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || !message.usage) continue;
    const split = inputSplit(message.usage);
    if (split) return split;
  }
  return undefined;
}

function inputSplit(usage: TokenUsage): InputSplit | undefined {
  const reused = usage.cacheRead;
  const fresh = usage.input + usage.cacheWrite;
  const total = reused + fresh;
  if (total <= 0) return undefined;
  const reusedPercent = Math.round((reused / total) * 100);
  return { reused, fresh, reusedPercent, freshPercent: 100 - reusedPercent };
}

/** 从消息投影累计会话统计。纯函数。 */
export function computeStats(messages: ProjectedMessage[]): SessionStats {
  let turns = 0;
  let steps = 0;
  let uncached = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let llmMs = 0;
  let toolMs = 0;
  let ttftMs = 0;
  let ttftSteps = 0;
  let decodeMs = 0;
  let decodeTokens = 0;
  let streamMs = 0;
  let streamTokens = 0;
  let peak: number | undefined;
  const samples: number[] = [];
  let costUsd: number | undefined;
  // 工具间隙基准：上一 step 的完成时刻；遇到 user 消息重置（轮尾后的间隙是用户等待，不计）
  let prevStepEndMs: number | null = null;

  for (const message of messages) {
    if (message.role === 'user') {
      turns += 1;
      prevStepEndMs = null;
    }
    if (message.role !== 'assistant') continue;
    steps += 1;
    if (message.usage) {
      uncached += message.usage.input;
      output += message.usage.output;
      cacheRead += message.usage.cacheRead;
      cacheWrite += message.usage.cacheWrite;
    }
    const timing = message.timing;
    const genMs = stepGenMs(message);
    if (genMs !== undefined) llmMs += genMs;
    const ttft = stepTtftMs(message);
    if (ttft !== undefined) {
      ttftMs += ttft;
      ttftSteps += 1;
    }
    const out = message.usage?.output ?? 0;
    if (genMs !== undefined && genMs > 0 && out > 0) {
      decodeMs += genMs;
      decodeTokens += out;
    }
    const stream = stepStreamMs(message);
    if (stream !== undefined && stream > 0 && out > 0) {
      streamMs += stream;
      streamTokens += out;
      if (out >= MIN_RATE_OUTPUT_TOKENS) {
        const rate = roundRate(out, stream);
        peak = peak === undefined ? rate : Math.max(peak, rate);
        samples.push(rate);
        if (samples.length > THROUGHPUT_SAMPLE_LIMIT) samples.shift();
      }
    }
    const cost = message.usage?.cost;
    if (cost !== undefined) costUsd = (costUsd ?? 0) + cost;
    if (timing) {
      if (prevStepEndMs !== null) {
        toolMs += Math.max(0, timing.stepStartMs - prevStepEndMs);
      }
      prevStepEndMs = timing.completedMs ?? null;
    }
  }

  const inputTokens = uncached + cacheRead + cacheWrite;
  const avg = streamMs > 0 ? roundRate(streamTokens, streamMs) : undefined;
  return {
    turns,
    steps,
    llmMs,
    toolMs,
    inputTokens,
    outputTokens: output,
    cacheHitPercent: inputTokens === 0 ? null : Math.round((cacheRead / inputTokens) * 100),
    ttftAvgMs: ttftSteps > 0 ? ttftMs / ttftSteps : null,
    tokensPerSecond:
      avg ?? (decodeMs > 0 && decodeTokens > 0 ? roundRate(decodeTokens, decodeMs) : null),
    throughput: {
      ...(avg !== undefined ? { avg } : {}),
      ...(peak !== undefined ? { peak } : {}),
      ...(samples.length > 0 ? { latest: samples[samples.length - 1] } : {}),
      samples,
    },
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** 状态栏 token/缓存/速度三段所需字段；null（无采样）不输出，便于跨进程传输 */
export function toUsageTotals(stats: SessionStats): SessionUsageTotals {
  return {
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    ...(stats.cacheHitPercent !== null ? { cacheHitPercent: stats.cacheHitPercent } : {}),
    ...(stats.ttftAvgMs !== null ? { ttftAvgMs: stats.ttftAvgMs } : {}),
    ...(stats.tokensPerSecond !== null ? { tokensPerSecond: stats.tokensPerSecond } : {}),
  };
}
