import type { IntentTurn } from '@shared/intentPrediction';

const LEADING_NOTICE = /^\s*<(system-reminder|background-task-update)>[\s\S]*?<\/\1>/;

export type GhostTriggerSource = 'turn-end' | 'user-focus' | 'manual-refresh';

export type GhostState =
  | { phase: 'idle' }
  | {
      phase: 'pending-grace';
      conversationId: string;
      turnId: string;
      requestId: string;
      source: GhostTriggerSource;
    }
  | {
      phase: 'loading';
      conversationId: string;
      turnId: string;
      requestId: string;
      source: GhostTriggerSource;
      phraseIndex: number;
    }
  | {
      phase: 'ready';
      conversationId: string;
      turnId: string;
      suggestion: string;
    }
  | {
      phase: 'dismissed';
      conversationId: string;
      turnId: string;
    }
  | {
      phase: 'cooldown';
      conversationId: string;
      turnId: string;
      until: number;
    };

export const IDLE_GHOST_STATE: GhostState = { phase: 'idle' };

export type TurnMemoryEntry =
  | { kind: 'ready'; suggestion: string }
  | { kind: 'dismissed' }
  | { kind: 'cooldown'; until: number };

export interface IntentSourceMessage {
  role: string;
  stopReason?: string;
  content?: readonly { type: string; text?: string }[];
}

export interface IntentTurnsSource {
  messages?: readonly IntentSourceMessage[];
}

export interface ExtractedIntentTurns {
  turns: readonly IntentTurn[];
  turnId: string;
}

export const INTENT_TURN_CACHE_LIMIT = 100;

export function isIntentOverlayActive(state: GhostState): boolean {
  return state.phase === 'loading' || state.phase === 'ready';
}

export function canDismissGhost(state: GhostState): boolean {
  return state.phase === 'ready' || state.phase === 'loading' || state.phase === 'pending-grace';
}

function stripLeadingNotices(raw: string): string {
  let rest = raw.trim();
  if (!rest) return '';
  for (let block = LEADING_NOTICE.exec(rest); block; block = LEADING_NOTICE.exec(rest)) {
    rest = rest.slice(block[0].length).trimStart();
  }
  return rest.trim();
}

function messageText(message: IntentSourceMessage): string {
  return (message.content ?? [])
    .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
    .join('')
    .trim();
}

function hashTurnSignature(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function extractRecentIntentTurns(
  source: IntentTurnsSource | null | undefined
): ExtractedIntentTurns | null {
  const messages = source?.messages;
  if (!messages || messages.length === 0) return null;

  const turns: IntentTurn[] = [];
  let current: { user: string; assistant: string } | null = null;

  const flush = () => {
    if (!current) return;
    if (current.user || current.assistant) {
      turns.push({ user: current.user, assistant: current.assistant });
    }
    current = null;
  };

  for (const message of messages) {
    if (message.role === 'user') {
      const text = stripLeadingNotices(messageText(message));
      if (!text) continue;
      if (current?.assistant) {
        flush();
      }
      if (!current) {
        current = { user: text, assistant: '' };
      } else {
        current.user = current.user ? `${current.user}\n${text}` : text;
      }
      continue;
    }

    if (message.role === 'assistant') {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
      const text = messageText(message);
      if (!text) continue;
      if (!current) {
        current = { user: '', assistant: text };
      } else {
        current.assistant = current.assistant ? `${current.assistant}\n\n${text}` : text;
      }
    }
  }
  flush();

  const recent = turns.slice(-2);
  if (recent.length === 0) return null;

  const signature = JSON.stringify([messages.length, turns.length, recent]);
  return {
    turns: recent,
    turnId: `t${turns.length}-${hashTurnSignature(signature)}`,
  };
}

export interface IntentTurnCache {
  get(conversationId: string, turnId: string): TurnMemoryEntry | undefined;
  set(conversationId: string, turnId: string, entry: TurnMemoryEntry): void;
  delete(conversationId: string, turnId: string): void;
  clear(): void;
  size(): number;
}

export function createIntentTurnCache(limit = INTENT_TURN_CACHE_LIMIT): IntentTurnCache {
  const map = new Map<string, TurnMemoryEntry>();
  const keyOf = (conversationId: string, turnId: string) => `${conversationId}\0${turnId}`;

  return {
    get(conversationId, turnId) {
      const key = keyOf(conversationId, turnId);
      const hit = map.get(key);
      if (hit === undefined) return undefined;
      map.delete(key);
      map.set(key, hit);
      return hit;
    },
    set(conversationId, turnId, entry) {
      const key = keyOf(conversationId, turnId);
      if (map.has(key)) map.delete(key);
      map.set(key, entry);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    delete(conversationId, turnId) {
      map.delete(keyOf(conversationId, turnId));
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}
