import {
  isNoOutputReply,
  NO_OUTPUT_PROMPT_INSTRUCTION,
  NO_OUTPUT_SENTINEL,
} from '@shared/noOutputSentinel';
import { patrolStallDetail } from '@shared/secretary/patrol';
import { isPureSessionUpdate } from '@shared/secretary/silence';

export const NO_OUTPUT_SUPPRESSED_REASON = 'no-output' as const;

/**
 * Single-line suffix injection so `<session-updates>` / `<secretary-schedule>` line parsers
 * keep every item on one line while instructing the model to reply with `(no output)` when quiet.
 */
export function appendNoOutputInstruction(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return NO_OUTPUT_PROMPT_INSTRUCTION;
  if (trimmed.includes(NO_OUTPUT_SENTINEL)) return trimmed;
  return `${trimmed} · ${NO_OUTPUT_PROMPT_INSTRUCTION}`;
}

/** Background patrol anomaly prompt with explicit no-output sentinel guidance. */
export function formatPatrolDetail(input: Parameters<typeof patrolStallDetail>[0]): string {
  return appendNoOutputInstruction(patrolStallDetail(input));
}

/**
 * Returns true when a secretary background patrol / scheduled check / system update turn
 * completed with a multilingual no-output sentinel rather than substantive content.
 * Never suppresses replies to user-typed messages.
 */
export function isNoOutputSecretaryTurn(input: {
  userText?: string;
  assistantText?: string;
  delivery?: boolean;
}): boolean {
  const assistantText = input.assistantText ?? '';
  if (!isNoOutputReply(assistantText)) return false;
  const userText = input.userText ?? '';
  if (isPureSessionUpdate(userText)) return true;
  return input.delivery === true && userText.trim().length === 0;
}

/** Structured JSON audit detail (`suppressed: 'no-output'`) for clean patrol/schedule runs. */
export function formatNoOutputAuditDetail(meta?: {
  sessionIds?: readonly string[];
  scheduleId?: string;
}): string {
  return JSON.stringify({
    suppressed: NO_OUTPUT_SUPPRESSED_REASON,
    ...(meta?.sessionIds && meta.sessionIds.length > 0 ? { sessionIds: [...meta.sessionIds] } : {}),
    ...(meta?.scheduleId ? { scheduleId: meta.scheduleId } : {}),
  });
}
