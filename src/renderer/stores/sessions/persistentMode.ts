import { supportsPersistentReasoning } from '@shared/modelThinking';
import { isCodexAccountKey } from '@shared/oauthAccountPool';
import type { ModelProvider, SessionThinkingLevel, ThinkingLevel } from '@shared/types';
import type { Conversation } from './index';

export const PERSISTENT_RE = /^\/persistent(?:\s+([\s\S]+))?$/i;

export function canUsePersistentMode(chat: Conversation | undefined): boolean {
  return Boolean(
    chat && !chat.parentId && !chat.btwParentId && !chat.driver && !chat.queuedStart && !chat.goal
  );
}

export function isPersistentModel(provider: ModelProvider | undefined, modelId: string): boolean {
  if (!provider?.enabled) return false;
  const api = isCodexAccountKey(provider.oauthAccountKey) ? 'openai-codex-responses' : provider.api;
  if (!supportsPersistentReasoning(api, modelId)) return false;
  const row = provider.models.find((entry) => entry.id === modelId);
  return !!row && row.enabled !== false && row.reasoning !== 'off';
}

/** 支线只继承具体档位，不继承主会话的运行模式。 */
export function sideQuestionThinking(
  level: SessionThinkingLevel | undefined,
  resolved?: ThinkingLevel
): ThinkingLevel | undefined {
  if (level === 'persistent') return 'medium';
  return level === 'auto' ? (resolved ?? 'medium') : level;
}
