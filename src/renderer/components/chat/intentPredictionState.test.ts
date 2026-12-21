import { describe, expect, it } from 'vitest';
import {
  canDismissGhost,
  createIntentTurnCache,
  extractRecentIntentTurns,
  type IntentSourceMessage,
  isIntentOverlayActive,
} from './intentPredictionState';

const user = (text: string): IntentSourceMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});

const assistant = (text: string, stopReason?: string): IntentSourceMessage => ({
  role: 'assistant',
  stopReason,
  content: [{ type: 'text', text }],
});

describe('extractRecentIntentTurns', () => {
  it('returns null for empty or notice-only conversations', () => {
    expect(extractRecentIntentTurns(undefined)).toBeNull();
    expect(extractRecentIntentTurns({ messages: [] })).toBeNull();
    expect(
      extractRecentIntentTurns({
        messages: [user('<system-reminder>injected</system-reminder>')],
      })
    ).toBeNull();
  });

  it('strips leading notices, ignores error/aborted replies, merges multi-step assistant text, and keeps last 2 turns', () => {
    const result = extractRecentIntentTurns({
      messages: [
        user('Turn 1 question'),
        assistant('Turn 1 answer'),
        user('<background-task-update>done</background-task-update>\nTurn 2 question'),
        assistant('Turn 2 failed', 'error'),
        assistant('Turn 2 intro'),
        { role: 'toolResult', content: [{ type: 'text', text: 'raw tool output' }] },
        assistant('Turn 2 final answer'),
        user('<system-reminder>note</system-reminder>Turn 3 question'),
        assistant('Turn 3 aborted', 'aborted'),
        assistant('Turn 3 answer. Run tests?'),
      ],
    });
    expect(result).not.toBeNull();
    expect(result?.turns).toEqual([
      { user: 'Turn 2 question', assistant: 'Turn 2 intro\n\nTurn 2 final answer' },
      { user: 'Turn 3 question', assistant: 'Turn 3 answer. Run tests?' },
    ]);
    expect(result?.turnId).toMatch(/^t3-[0-9a-f]{16}$/);
  });

  it('produces deterministic turnId for identical history and changes when content changes', () => {
    const first = extractRecentIntentTurns({
      messages: [user('Hi'), assistant('Hello, what next?')],
    });
    const same = extractRecentIntentTurns({
      messages: [user('Hi'), assistant('Hello, what next?')],
    });
    const next = extractRecentIntentTurns({
      messages: [user('Hi'), assistant('Hello, what next?'), user('Run build'), assistant('Done.')],
    });
    expect(first?.turnId).toBe(same?.turnId);
    expect(next?.turnId).not.toBe(first?.turnId);
  });
});

describe('createIntentTurnCache', () => {
  it('stores entries per (conversationId, turnId) with LRU eviction', () => {
    const cache = createIntentTurnCache(2);
    cache.set('c1', 't1', { kind: 'ready', suggestion: 'One' });
    cache.set('c1', 't2', { kind: 'dismissed' });
    expect(cache.get('c1', 't1')).toEqual({ kind: 'ready', suggestion: 'One' });
    cache.set('c2', 't1', { kind: 'cooldown', until: 9999 });
    expect(cache.size()).toBe(2);
    expect(cache.get('c1', 't2')).toBeUndefined();
    expect(cache.get('c1', 't1')).toEqual({ kind: 'ready', suggestion: 'One' });
    expect(cache.get('c2', 't1')).toEqual({ kind: 'cooldown', until: 9999 });
  });
});

describe('ghost phase predicates', () => {
  it('identifies overlay-active and dismissible phases accurately', () => {
    expect(isIntentOverlayActive({ phase: 'idle' })).toBe(false);
    expect(
      isIntentOverlayActive({
        phase: 'pending-grace',
        conversationId: 'c1',
        turnId: 't1',
        requestId: 'r1',
        source: 'user-focus',
      })
    ).toBe(false);
    expect(
      isIntentOverlayActive({
        phase: 'loading',
        conversationId: 'c1',
        turnId: 't1',
        requestId: 'r1',
        source: 'user-focus',
        phraseIndex: 0,
      })
    ).toBe(true);
    expect(
      isIntentOverlayActive({
        phase: 'ready',
        conversationId: 'c1',
        turnId: 't1',
        suggestion: 'Run tests',
      })
    ).toBe(true);

    expect(canDismissGhost({ phase: 'idle' })).toBe(false);
    expect(canDismissGhost({ phase: 'dismissed', conversationId: 'c1', turnId: 't1' })).toBe(false);
    expect(
      canDismissGhost({
        phase: 'pending-grace',
        conversationId: 'c1',
        turnId: 't1',
        requestId: 'r1',
        source: 'turn-end',
      })
    ).toBe(true);
  });
});
