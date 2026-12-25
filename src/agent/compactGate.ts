import {
  computeCompactionThreshold,
  DEFAULT_COMPACTION_OUTPUT_RESERVE,
  MAX_COMPACTION_OUTPUT_RESERVE,
} from '@shared/backgroundCompaction';

export { computeCompactionThreshold, MAX_COMPACTION_OUTPUT_RESERVE };

export type CompactGatePhase = 'idle' | 'verify' | 'suspended';

export type CompactTriggerReason = 'threshold' | 'manual' | 'overflow';

export interface ModelIdentity {
  provider?: string;
  id?: string;
  api?: string;
}

export interface CompactGateConfig {
  /** 窗口占比阈值，默认 0.85；与 window - min(outputReserve, 32k) 取较小值 */
  thresholdRatio?: number;
  /** 模型输出预留 tokens（会被封顶在 32k），默认 16_384 */
  outputReserve?: number;
  /** wire/estimate 校准平滑系数 (0, 1]，默认 0.35 */
  emaAlpha?: number;
  /** 参与校准的最小估算 tokens，过小样本噪声大，默认 200 */
  minCalibrationEstimateTokens?: number;
  /** 校准倍率下限，默认 0.5 */
  minWireRatio?: number;
  /** 校准倍率上限，默认 3.0 */
  maxWireRatio?: number;
  /** 压后健康水位系数（相对阈值）：<= threshold * resumeWatermarkRatio 视为留出有效余量，默认 0.9 */
  resumeWatermarkRatio?: number;
  /** 至少削减多少比例才认为一次压缩具备有效收益，默认 0.1 */
  minEffectiveReductionRatio?: number;
  /** 挂起态逃逸所需的新增上下文比例（相对阈值），默认 0.15 */
  suspendEscapeGrowthRatio?: number;
  /** 挂起态至少保持的轮数，避免立刻回弹再压，默认 3 */
  minSuspendedTurns?: number;
}

export interface CompactGateState {
  modelFamily: string | undefined;
  wireToEstimateRatio: number;
  calibrationSamples: number;
  phase: CompactGatePhase;
  turnCount: number;
  lastCompactionTurn: number | undefined;
  lastTokensBefore: number | undefined;
  lastTokensAfter: number | undefined;
  lastThreshold: number | undefined;
  suspendedAtTurn: number | undefined;
  suspendedAtTokens: number | undefined;
}

export interface CompactGateDecision {
  allow: boolean;
  phase: CompactGatePhase;
  reason:
    | 'manual_bypass'
    | 'overflow_bypass'
    | 'invalid_window'
    | 'below_threshold'
    | 'threshold_reached'
    | 'thrash_suspended'
    | 'escape_retry';
  threshold: number;
  effectiveTokens: number;
  wireToEstimateRatio: number;
  modelFamilyReset: boolean;
  nextState: CompactGateState;
}

export interface CompactEvaluateInput {
  reason: CompactTriggerReason;
  contextWindow: number;
  /** 当前本地估算 tokens */
  estimatedTokens: number;
  /** 可选的供应商实测 tokens；给出时优先作为当前水位，并默认用于校准 */
  measuredTokens?: number;
  /** 设为 false 时仅使用 measuredTokens 作为当前水位，不更新 wireToEstimateRatio */
  calibrate?: boolean;
  model?: ModelIdentity | string;
  thresholdRatio?: number;
  outputReserve?: number;
}

export interface CompactOutcomeInput {
  succeeded: boolean;
  tokensBefore: number;
  tokensAfter?: number;
  threshold?: number;
}

const DEFAULTS: Required<CompactGateConfig> = {
  thresholdRatio: 0.85,
  outputReserve: DEFAULT_COMPACTION_OUTPUT_RESERVE,
  emaAlpha: 0.35,
  minCalibrationEstimateTokens: 200,
  minWireRatio: 0.5,
  maxWireRatio: 3.0,
  resumeWatermarkRatio: 0.9,
  minEffectiveReductionRatio: 0.1,
  suspendEscapeGrowthRatio: 0.15,
  minSuspendedTurns: 3,
};

function resolvedConfig(config?: CompactGateConfig): Required<CompactGateConfig> {
  return { ...DEFAULTS, ...config };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const KNOWN_FAMILIES: ReadonlyArray<{ family: string; pattern: RegExp }> = [
  { family: 'claude', pattern: /\bclaude\b|anthropic/i },
  { family: 'gpt', pattern: /\b(?:gpt|chatgpt|codex|o[134](?:[-.]|$))/i },
  { family: 'gemini', pattern: /\bgemini\b/i },
  { family: 'deepseek', pattern: /\bdeepseek\b/i },
  { family: 'qwen', pattern: /\bqwen\b/i },
  { family: 'llama', pattern: /\bllama\b/i },
  { family: 'mistral', pattern: /\b(?:mistral|codestral|devstral|mixtral)\b/i },
  { family: 'glm', pattern: /\bglm\b|chatglm/i },
  { family: 'minimax', pattern: /\bminimax\b/i },
  { family: 'kimi', pattern: /\b(?:kimi|moonshot)\b/i },
];

/** 归一化模型家族名：同家族内切子型号保留校准，跨家族切换触发校准与迟滞重置 */
export function modelFamilyOf(model: ModelIdentity | string | undefined): string | undefined {
  if (!model) return undefined;
  const raw =
    typeof model === 'string' ? model.trim() : `${model.provider ?? ''}/${model.id ?? ''}`.trim();
  if (!raw || raw === '/') return undefined;
  for (const entry of KNOWN_FAMILIES) {
    if (entry.pattern.test(raw)) return entry.family;
  }
  const normalized = raw.toLowerCase();
  const idPart = typeof model === 'string' ? normalized : (model.id ?? '').toLowerCase();
  const prefix = idPart.split(/[-_./:@]/).find(Boolean) ?? normalized;
  const provider = typeof model === 'string' ? '' : (model.provider ?? '').toLowerCase();
  return provider ? `${provider}:${prefix}` : prefix;
}

export function createCompactGateState(model?: ModelIdentity | string): CompactGateState {
  return {
    modelFamily: modelFamilyOf(model),
    wireToEstimateRatio: 1,
    calibrationSamples: 0,
    phase: 'idle',
    turnCount: 0,
    lastCompactionTurn: undefined,
    lastTokensBefore: undefined,
    lastTokensAfter: undefined,
    lastThreshold: undefined,
    suspendedAtTurn: undefined,
    suspendedAtTokens: undefined,
  };
}

/** 切换模型家族时重置 wireToEstimateRatio 与防抖动状态；同家族内切换无副作用 */
export function syncModelFamily(
  state: CompactGateState,
  model: ModelIdentity | string | undefined
): { state: CompactGateState; reset: boolean } {
  const nextFamily = modelFamilyOf(model);
  if (!nextFamily) return { state, reset: false };
  if (state.modelFamily === undefined) {
    return { state: { ...state, modelFamily: nextFamily }, reset: false };
  }
  if (state.modelFamily === nextFamily) {
    return { state, reset: false };
  }
  return {
    state: {
      ...createCompactGateState(nextFamily),
      turnCount: state.turnCount,
    },
    reset: true,
  };
}

/** 按实测/估算比值校准 wireToEstimateRatio（首样本直落，后续 EMA 平滑，越界钳位） */
export function calibrateWireRatio(
  state: CompactGateState,
  measuredTokens: number,
  estimatedTokens: number,
  config?: CompactGateConfig
): CompactGateState {
  const cfg = resolvedConfig(config);
  if (
    !Number.isFinite(measuredTokens) ||
    !Number.isFinite(estimatedTokens) ||
    measuredTokens <= 0 ||
    estimatedTokens < cfg.minCalibrationEstimateTokens
  ) {
    return state;
  }
  const sample = clamp(measuredTokens / estimatedTokens, cfg.minWireRatio, cfg.maxWireRatio);
  const nextRatio =
    state.calibrationSamples === 0
      ? sample
      : cfg.emaAlpha * sample + (1 - cfg.emaAlpha) * state.wireToEstimateRatio;
  return {
    ...state,
    wireToEstimateRatio: clamp(nextRatio, cfg.minWireRatio, cfg.maxWireRatio),
    calibrationSamples: state.calibrationSamples + 1,
  };
}

export function applyWireEstimate(estimatedTokens: number, wireToEstimateRatio: number): number {
  if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return 0;
  const ratio =
    Number.isFinite(wireToEstimateRatio) && wireToEstimateRatio > 0 ? wireToEstimateRatio : 1;
  return Math.ceil(estimatedTokens * ratio);
}

function resumeIdle(state: CompactGateState): CompactGateState {
  return { ...state, phase: 'idle', suspendedAtTurn: undefined, suspendedAtTokens: undefined };
}

/**
 * 纯函数门控评估：
 * 1. 检测模型家族切换并按需重置估算倍率与状态机；
 * 2. 若给出实测与估算值，顺带校准 wireToEstimateRatio；
 * 3. 按 `min(window * ratio, window - min(outputReserve, 32k))` 计算阈值；
 * 4. 维护 `idle -> verify -> suspended` 迟滞状态机防止近阈值稳态每轮反复压缩；
 *    manual 与 overflow 永远放行。
 */
export function evaluateCompactionGate(
  state: CompactGateState,
  input: CompactEvaluateInput,
  config?: CompactGateConfig
): CompactGateDecision {
  const cfg = resolvedConfig(config);
  const synced = syncModelFamily(state, input.model);
  let next: CompactGateState = {
    ...synced.state,
    turnCount: synced.state.turnCount + 1,
  };

  if (
    input.calibrate !== false &&
    input.measuredTokens !== undefined &&
    input.measuredTokens > 0 &&
    input.estimatedTokens > 0
  ) {
    next = calibrateWireRatio(next, input.measuredTokens, input.estimatedTokens, cfg);
  }

  const threshold = computeCompactionThreshold(
    input.contextWindow,
    input.thresholdRatio ?? cfg.thresholdRatio,
    input.outputReserve ?? cfg.outputReserve
  );
  const effectiveTokens =
    input.measuredTokens !== undefined &&
    Number.isFinite(input.measuredTokens) &&
    input.measuredTokens > 0
      ? Math.ceil(input.measuredTokens)
      : applyWireEstimate(input.estimatedTokens, next.wireToEstimateRatio);

  const decide = (
    allow: boolean,
    reason: CompactGateDecision['reason'],
    finalState: CompactGateState
  ): CompactGateDecision => ({
    allow,
    phase: finalState.phase,
    reason,
    threshold,
    effectiveTokens,
    wireToEstimateRatio: finalState.wireToEstimateRatio,
    modelFamilyReset: synced.reset,
    nextState: finalState,
  });

  if (input.reason === 'manual') {
    return decide(true, 'manual_bypass', next);
  }
  if (input.reason === 'overflow') {
    return decide(true, 'overflow_bypass', next);
  }
  if (threshold <= 0) {
    return decide(false, 'invalid_window', next);
  }

  // 换了窗口或阈值：之前「压不动」的结论不再成立
  if (
    next.phase !== 'idle' &&
    next.lastThreshold !== undefined &&
    next.lastThreshold !== threshold
  ) {
    next = resumeIdle(next);
  }

  const resumeWatermark = Math.floor(threshold * cfg.resumeWatermarkRatio);

  if (next.phase === 'verify') {
    if (effectiveTokens <= resumeWatermark) {
      // 压后真正回落到健康水位以下：恢复 idle
      const recovered: CompactGateState = {
        ...next,
        phase: 'idle',
        suspendedAtTurn: undefined,
        suspendedAtTokens: undefined,
      };
      return decide(false, 'below_threshold', recovered);
    }
    if (effectiveTokens >= threshold) {
      // 在 verify 阶段立刻再次触线：判定为稳态抖动，进入 suspended 抑制自动阈值压缩
      const suspended: CompactGateState = {
        ...next,
        phase: 'suspended',
        suspendedAtTurn: next.turnCount,
        suspendedAtTokens: effectiveTokens,
      };
      return decide(false, 'thrash_suspended', suspended);
    }
    // 仍在 (resumeWatermark, threshold) 区间内，不触发压缩，继续观察
    return decide(false, 'below_threshold', next);
  }

  if (next.phase === 'suspended') {
    if (effectiveTokens <= resumeWatermark) {
      // 上下文已显著回落（例如回退分支或清空）：解除挂起回到 idle
      const recovered: CompactGateState = {
        ...next,
        phase: 'idle',
        suspendedAtTurn: undefined,
        suspendedAtTokens: undefined,
      };
      return decide(false, 'below_threshold', recovered);
    }
    const turnsSinceSuspend =
      next.suspendedAtTurn !== undefined ? next.turnCount - next.suspendedAtTurn : 0;
    const baseTokens = next.suspendedAtTokens ?? threshold;
    const escapeDelta = Math.max(1_024, Math.floor(threshold * cfg.suspendEscapeGrowthRatio));
    if (
      effectiveTokens >= threshold &&
      turnsSinceSuspend >= cfg.minSuspendedTurns &&
      effectiveTokens >= baseTokens + escapeDelta
    ) {
      // 经过冷却且上下文又显著增长：放行一次探测压缩，进入 verify；若依旧无效将重新挂起
      const probing: CompactGateState = {
        ...next,
        phase: 'verify',
        suspendedAtTurn: next.turnCount,
        suspendedAtTokens: effectiveTokens,
      };
      return decide(true, 'escape_retry', probing);
    }
    return decide(false, 'thrash_suspended', next);
  }

  // phase === 'idle'
  if (effectiveTokens < threshold) {
    return decide(false, 'below_threshold', next);
  }
  return decide(true, 'threshold_reached', next);
}

/** 记录一次压缩结果，推进状态机：成功进入 verify 待验证余量；失败/无有效节省直接进入 suspended */
export function recordCompactionOutcome(
  state: CompactGateState,
  outcome: CompactOutcomeInput,
  config?: CompactGateConfig
): CompactGateState {
  const cfg = resolvedConfig(config);
  const tokensBefore = Math.max(0, outcome.tokensBefore);
  const tokensAfter =
    outcome.tokensAfter !== undefined && Number.isFinite(outcome.tokensAfter)
      ? Math.max(0, outcome.tokensAfter)
      : undefined;
  const threshold = outcome.threshold ?? state.lastThreshold;

  if (!outcome.succeeded) {
    return {
      ...state,
      phase: 'suspended',
      lastCompactionTurn: state.turnCount,
      lastTokensBefore: tokensBefore,
      lastTokensAfter: tokensAfter ?? tokensBefore,
      lastThreshold: threshold,
      suspendedAtTurn: state.turnCount,
      suspendedAtTokens: tokensAfter ?? tokensBefore,
    };
  }

  const effectiveReduction =
    tokensBefore > 0 && tokensAfter !== undefined
      ? (tokensBefore - tokensAfter) / tokensBefore
      : undefined;
  const resumeWatermark =
    threshold !== undefined && threshold > 0
      ? Math.floor(threshold * cfg.resumeWatermarkRatio)
      : undefined;

  // 若压后仍高于健康水位且削减不足 10%，说明当前尾巴几乎不可压缩，直接挂起避免下轮再震荡
  const ineffective =
    tokensAfter !== undefined &&
    resumeWatermark !== undefined &&
    tokensAfter > resumeWatermark &&
    effectiveReduction !== undefined &&
    effectiveReduction < cfg.minEffectiveReductionRatio;

  if (ineffective) {
    return {
      ...state,
      phase: 'suspended',
      lastCompactionTurn: state.turnCount,
      lastTokensBefore: tokensBefore,
      lastTokensAfter: tokensAfter,
      lastThreshold: threshold,
      suspendedAtTurn: state.turnCount,
      suspendedAtTokens: tokensAfter,
    };
  }

  return {
    ...state,
    phase: 'verify',
    lastCompactionTurn: state.turnCount,
    lastTokensBefore: tokensBefore,
    lastTokensAfter: tokensAfter,
    lastThreshold: threshold,
  };
}

/** 薄状态容器，便于会话生命周期（turn_end / model_select / session_before_compact）接线 */
export class CompactGate {
  private state: CompactGateState;
  private readonly config: CompactGateConfig;

  constructor(config: CompactGateConfig = {}, initialModel?: ModelIdentity | string) {
    this.config = config;
    this.state = createCompactGateState(initialModel);
  }

  snapshot(): CompactGateState {
    return { ...this.state };
  }

  onModelChange(model: ModelIdentity | string | undefined): boolean {
    const { state, reset } = syncModelFamily(this.state, model);
    this.state = state;
    return reset;
  }

  observeUsage(
    measuredTokens: number,
    estimatedTokens: number,
    model?: ModelIdentity | string
  ): CompactGateState {
    const synced = syncModelFamily(this.state, model);
    this.state = calibrateWireRatio(synced.state, measuredTokens, estimatedTokens, this.config);
    return this.snapshot();
  }

  /** 一轮结束后的实际水位：回落到健康水位以下说明上次压缩有效，下次触线照常压 */
  observeContext(tokens: number): CompactGateState {
    const { phase, lastThreshold } = this.state;
    const ratio = this.config.resumeWatermarkRatio ?? DEFAULTS.resumeWatermarkRatio;
    if (phase !== 'idle' && lastThreshold !== undefined && tokens <= lastThreshold * ratio) {
      this.state = resumeIdle(this.state);
    }
    return this.snapshot();
  }

  evaluate(input: CompactEvaluateInput): CompactGateDecision {
    const decision = evaluateCompactionGate(this.state, input, this.config);
    this.state = decision.nextState;
    return decision;
  }

  recordOutcome(outcome: CompactOutcomeInput): CompactGateState {
    this.state = recordCompactionOutcome(this.state, outcome, this.config);
    return this.snapshot();
  }
}
