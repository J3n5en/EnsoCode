import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { buildFrozenMemorySnapshot, renderIndexMarkdown } from '@shared/memory/v2';
import { describe, expect, it, vi } from 'vitest';
import {
  createMemoryTurnRecallExtension,
  formatMemoryTurnRecallBlock,
  type MemoryTurnRecallHit,
  normalizeRecallQuery,
  selectRecallPointers,
} from './memoryTurnRecall';
import { TurnContextReplayChannel } from './turnContextReplay';

function mountExtensions(extensions: InlineExtension[]) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  for (const ext of extensions) {
    const factory = typeof ext === 'function' ? ext : ext.factory;
    factory({
      on: (name: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
    } as unknown as Parameters<typeof factory>[0]);
  }
  return {
    emitInput(source: string) {
      for (const fn of handlers.get('input') ?? []) fn({ type: 'input', source });
    },
    async emitBeforeAgentStart(event: Record<string, unknown>) {
      for (const fn of handlers.get('before_agent_start') ?? []) {
        await fn(event, {});
      }
    },
    emitContext(messages: unknown[]) {
      let current = messages;
      for (const fn of handlers.get('context') ?? []) {
        const res = fn({ type: 'context', messages: current }, {}) as
          | { messages?: unknown[] }
          | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
  };
}

describe('memoryTurnRecall pure helpers (Memory B4)', () => {
  it('skips trivial acknowledgements and short queries', () => {
    expect(normalizeRecallQuery('ok')).toBeNull();
    expect(normalizeRecallQuery('好的')).toBeNull();
    expect(normalizeRecallQuery('  hi  ')).toBeNull();
    expect(normalizeRecallQuery('ab')).toBeNull();
    expect(normalizeRecallQuery('How do we configure macOS notarization?')).toBe(
      'How do we configure macOS notarization?'
    );
  });

  it('filters low scores, strips bodies/abstracts, and deduplicates against snapshot & previous turns', () => {
    const hits: MemoryTurnRecallHit[] = [
      {
        spaceId: 'proj:app',
        path: 'decisions/already-in-snapshot.md',
        title: 'In snapshot',
        score: 5.0,
        body: 'BODY_SHOULD_NEVER_LEAK',
      },
      {
        spaceId: 'proj:app',
        path: 'experiences/previously-injected.md',
        title: 'Already injected',
        score: 4.5,
        body: 'BODY_2',
      },
      {
        spaceId: 'proj:app',
        path: 'experiences/low-score.md',
        title: 'Weak match',
        score: 0.4,
        body: 'WEAK_BODY',
      },
      {
        spaceId: 'proj:app',
        path: 'release/notarization.md',
        title: 'macOS Notarization Pipeline',
        score: 3.2,
        abstract: 'ABSTRACT_MUST_NOT_APPEAR',
        body: 'SECRET_FULL_BODY_MUST_NOT_APPEAR',
      },
    ];

    const pointers = selectRecallPointers(hits, {
      alreadyInSnapshot: new Set(['proj:app/decisions/already-in-snapshot.md']),
      previouslyInjected: new Set(['proj:app/experiences/previously-injected.md']),
      minScore: 1.0,
      limit: 5,
    });
    expect(pointers).toEqual([
      {
        spaceId: 'proj:app',
        path: 'release/notarization.md',
        title: 'macOS Notarization Pipeline',
      },
    ]);

    const rendered = formatMemoryTurnRecallBlock(pointers);
    expect(rendered).toContain('<memory_turn_recall>');
    expect(rendered).toContain('`release/notarization.md` (proj:app): macOS Notarization Pipeline');
    expect(rendered).not.toContain('SECRET_FULL_BODY_MUST_NOT_APPEAR');
    expect(rendered).not.toContain('ABSTRACT_MUST_NOT_APPEAR');
  });
});

describe('createMemoryTurnRecallExtension (Memory B4)', () => {
  it('is OFF by default and never calls search unless explicitly enabled', async () => {
    const search = vi.fn(async () => [
      { spaceId: 'proj:p1', path: 'decisions/auth.md', title: 'Auth flow', score: 4.0 },
    ]);
    const replay = new TurnContextReplayChannel({ includeCurrentTime: false });
    const ext = createMemoryTurnRecallExtension({ search, replay });
    const h = mountExtensions([ext]);

    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Check the authentication token refresh flow',
      systemPrompt: 'SYS',
      systemPromptOptions: {},
    });
    expect(search).not.toHaveBeenCalled();

    const out = replay.applyContextMessages([
      { role: 'user', content: 'Check the authentication token refresh flow', timestamp: 1 },
    ]);
    expect(out[0]?.content).toBe('Check the authentication token refresh flow');
  });

  it('gates strictly on real human messages and skips extension/custom turns even when enabled', async () => {
    const search = vi.fn(async () => [
      { spaceId: 'proj:p1', path: 'decisions/auth.md', title: 'Auth flow', score: 4.0 },
    ]);
    const replay = new TurnContextReplayChannel({ includeCurrentTime: false });
    const ext = createMemoryTurnRecallExtension({
      isEnabled: () => true,
      search,
      replay,
    });
    const h = mountExtensions([ext]);

    // Extension-originated prompt
    h.emitInput('extension');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Continue checking authentication token refresh',
      systemPrompt: 'SYS',
      systemPromptOptions: {},
    });
    expect(search).not.toHaveBeenCalled();

    // Custom trigger
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'custom',
      message: { role: 'custom', customType: 'reminder', content: 'Auth reminder' },
      systemPrompt: 'SYS',
      systemPromptOptions: {},
    });
    expect(search).not.toHaveBeenCalled();
  });

  it('injects title+path-only block via replay channel, dedups across turns, and re-allows after compaction', async () => {
    const snapshot = buildFrozenMemorySnapshot([
      {
        spaceId: 'proj:p1',
        label: 'P1',
        indexMarkdown: renderIndexMarkdown('proj:p1', [
          {
            relPath: 'decisions/in-snapshot.md',
            category: 'decisions',
            title: 'Already Indexed',
            abstract: 'Visible in system prompt',
            updatedAt: '2026-12-20T00:00:00Z',
            usageCount: 2,
          },
        ]),
      },
    ]);

    const search = vi.fn(async () => [
      {
        spaceId: 'proj:p1',
        path: 'decisions/in-snapshot.md',
        title: 'Already Indexed',
        score: 6.0,
        body: 'BODY_SNAPSHOT',
      },
      {
        spaceId: 'proj:p1',
        path: 'experiences/proxy-tls.md',
        title: 'Proxy TLS Troubleshooting',
        score: 3.5,
        body: 'FULL_BODY_NEVER_INJECTED',
        abstract: 'ABSTRACT_NEVER_INJECTED',
      },
    ]);

    let liveMessages: Array<{ role: string; content: unknown; timestamp?: number }> = [];
    const replay = new TurnContextReplayChannel({ includeCurrentTime: false });
    const ext = createMemoryTurnRecallExtension({
      isEnabled: () => true,
      search,
      replay,
      getSnapshotText: () => snapshot,
      getMessages: () => liveMessages,
    });
    const h = mountExtensions([ext]);

    // Turn 1: injects ONLY proxy-tls title+path (in-snapshot deduped, body stripped)
    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Debug proxy TLS handshake failure',
      systemPrompt: snapshot,
      systemPromptOptions: {},
    });
    const u1 = { role: 'user', content: 'Debug proxy TLS handshake failure', timestamp: 100 };
    liveMessages = [u1];
    const ctx1 = replay.applyContextMessages(liveMessages);
    expect(ctx1[0]?.content).toContain('<memory_turn_recall>');
    expect(ctx1[0]?.content).toContain(
      '`experiences/proxy-tls.md` (proj:p1): Proxy TLS Troubleshooting'
    );
    expect(ctx1[0]?.content).not.toContain('decisions/in-snapshot.md');
    expect(ctx1[0]?.content).not.toContain('FULL_BODY_NEVER_INJECTED');
    expect(ctx1[0]?.content).not.toContain('ABSTRACT_NEVER_INJECTED');

    // Turn 2 (U1 still present): proxy-tls is already injected in surviving history -> skipped
    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Check proxy TLS certs again',
      systemPrompt: snapshot,
      systemPromptOptions: {},
    });
    const a1 = { role: 'assistant', content: [{ type: 'text', text: 'checked' }] };
    const u2 = { role: 'user', content: 'Check proxy TLS certs again', timestamp: 200 };
    liveMessages = [u1, a1, u2];
    const ctx2 = replay.applyContextMessages(liveMessages);
    expect(ctx2[0]?.content).toContain('<memory_turn_recall>');
    expect(ctx2[2]?.content).toBe('Check proxy TLS certs again');

    // Compaction drops U1 -> proxy-tls is eligible for recall again on Turn 3
    liveMessages = [{ role: 'compactionSummary', content: 'compacted' }, u2];
    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Revisit proxy TLS certs after compaction',
      systemPrompt: snapshot,
      systemPromptOptions: {},
    });
    const u3 = {
      role: 'user',
      content: 'Revisit proxy TLS certs after compaction',
      timestamp: 300,
    };
    liveMessages = [...liveMessages, u3];
    const ctx3 = replay.applyContextMessages(liveMessages);
    expect(ctx3[2]?.content).toContain(
      '`experiences/proxy-tls.md` (proj:p1): Proxy TLS Troubleshooting'
    );
  });
});
