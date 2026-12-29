/**
 * 标题总结的模型解析（Main 侧纯逻辑）。
 * settings.json 是用户机器上的真实文件，可能被手改坏——逐项收窄，坏条目跳过。
 */

import type { DefaultModelRef } from '@shared/defaultModel';

function asModelRef(value: unknown): DefaultModelRef | null {
  if (!value || typeof value !== 'object') return null;
  const { providerId, modelId } = value as { providerId?: unknown; modelId?: unknown };
  if (typeof providerId !== 'string' || providerId.length === 0) return null;
  if (typeof modelId !== 'string' || modelId.length === 0) return null;
  return { providerId, modelId };
}

/** 各功能自己的模型字段。null / 缺省 / 坏值都跳过，接着走全局默认，再走会话模型。 */
export type SummaryFeatureModelKey =
  | 'titleSummaryModel'
  | 'toolBatchLabelModel'
  | 'intentPredictionModel';

/** 回退链：该功能自己的模型 → 全局默认 → 当前会话模型（去重；全空则静默跳过）。
 * 会话模型来自渲染层（不可信），同样走收窄；很多用户从不设全局默认，只在会话里选模，
 * 没有这一级兑底功能对他们永远不生效。 */
export function featureModelCandidates(
  state: Record<string, unknown> | undefined,
  key: SummaryFeatureModelKey,
  sessionModel?: DefaultModelRef
): DefaultModelRef[] {
  const candidates: DefaultModelRef[] = [];
  for (const ref of [
    asModelRef(state?.[key]),
    asModelRef(state?.defaultModel),
    asModelRef(sessionModel),
  ]) {
    if (!ref) continue;
    if (candidates.some((c) => c.providerId === ref.providerId && c.modelId === ref.modelId)) {
      continue;
    }
    candidates.push(ref);
  }
  return candidates;
}

export function titleModelCandidates(
  state: Record<string, unknown> | undefined,
  sessionModel?: DefaultModelRef
): DefaultModelRef[] {
  return featureModelCandidates(state, 'titleSummaryModel', sessionModel);
}

export function toolBatchLabelModelCandidates(
  state: Record<string, unknown> | undefined,
  sessionModel?: DefaultModelRef
): DefaultModelRef[] {
  return featureModelCandidates(state, 'toolBatchLabelModel', sessionModel);
}

export function intentPredictionModelCandidates(
  state: Record<string, unknown> | undefined,
  sessionModel?: DefaultModelRef
): DefaultModelRef[] {
  return featureModelCandidates(state, 'intentPredictionModel', sessionModel);
}

/** Bot 辅助任务（如自动设置能力）：Bot 助理模型 → 全局默认 */
export function botAssistantModelCandidates(
  state: Record<string, unknown> | undefined
): DefaultModelRef[] {
  const refs = [asModelRef(state?.botAssistantModel), asModelRef(state?.defaultModel)];
  return refs.filter(
    (ref, index): ref is DefaultModelRef =>
      ref !== null &&
      refs.findIndex(
        (other) => other?.providerId === ref.providerId && other.modelId === ref.modelId
      ) === index
  );
}

/** 会话回归单行摘要：复用标题总结模型候选链（独立标题模型 → 全局默认 → 当前会话模型） */
export function sessionRecapModelCandidates(
  state: Record<string, unknown> | undefined,
  sessionModel?: DefaultModelRef
): DefaultModelRef[] {
  return titleModelCandidates(state, sessionModel);
}
