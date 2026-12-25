import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSkipReply } from '../../../shared/bots/router';
import { NO_OUTPUT_PROMPT_INSTRUCTION, NO_OUTPUT_SENTINEL } from '../../../shared/noOutputSentinel';
import type { AgentWorkerEvent } from '../../../shared/types/agent';
import { SourceAuthorityRegistry } from '../sourceAuthorityRegistry';
import {
  type BotRuntimePort,
  BotSessionHost,
  type BotSpawnSpec,
  type BotTurnFinished,
} from './botSessionHost';
import { BotStore } from './botStore';
import { BotChatStore } from './chatStore';

let root: string;
let registry: SourceAuthorityRegistry;
let bots: BotStore;
let chats: BotChatStore;
let runtime: FakeRuntime;
let host: BotSessionHost;

class FakeRuntime implements BotRuntimePort {
  spawns: BotSpawnSpec[] = [];
  prompts: Array<{ id: string; text: string }> = [];
  steers: Array<{ id: string; text: string }> = [];
  async spawn(spec: BotSpawnSpec) {
    this.spawns.push(spec);
    return { ok: true };
  }
  prompt(id: string, text: string) {
    this.prompts.push({ id, text });
    return { ok: true };
  }
  steer(id: string, text: string) {
    this.steers.push({ id, text });
    return { ok: true };
  }
  async release() {}
  abort() {}
  removeSessionFiles() {}
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bot-nooutput-')));
  registry = new SourceAuthorityRegistry({ registryFile: join(root, 'registry.json') });
  bots = new BotStore(join(root, 'bots'));
  chats = new BotChatStore(join(root, 'bot-chats'));
  runtime = new FakeRuntime();
  host = new BotSessionHost({
    bots,
    chats,
    authority: registry,
    runtime,
    emit: () => {},
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function createDirectChat(name = 'Watcher') {
  const created = bots.create({ name, title: 'Ops', scope: 'Health checks', persona: '' }, []);
  if (!created.ok) throw new Error(created.reason);
  const chat = chats.create({
    kind: 'direct',
    title: '',
    members: [created.bot.id],
    bossBotId: null,
    workspace: { kind: 'member-home' },
  });
  if (!chat) throw new Error('chat');
  return { chatId: chat.id, botId: created.bot.id };
}

const ev = (event: Record<string, unknown>, sessionId: string) =>
  ({ seq: 1, identity: { sessionId, generation: 'g' }, ...event }) as AgentWorkerEvent;

describe('BotSessionHost background routine no-output suppression', () => {
  it('injects NO_OUTPUT_PROMPT_INSTRUCTION into spawn instructions and <routine> background prompts', async () => {
    const { chatId, botId } = createDirectChat();
    const sent = await host.deliver(
      chatId,
      botId,
      '<routine title="Disk check">Check free space</routine>',
      { deliveryId: 'run-1', queueIfBusy: true, source: 'background' }
    );
    expect(sent.ok).toBe(true);
    expect(runtime.spawns[0]?.instructionText).toContain(NO_OUTPUT_PROMPT_INSTRUCTION);
    expect(runtime.prompts[0]?.text).toBe(
      `<routine title="Disk check">Check free space\n\n${NO_OUTPUT_PROMPT_INSTRUCTION}</routine>`
    );

    // Idempotent when the sentinel is already present in the prompt
    if (sent.ok) host.observe(ev({ type: 'turn-completed', turnId: 't1' }, sent.conversationId));
    const already = `<routine title="Disk">Check (${NO_OUTPUT_SENTINEL})</routine>`;
    await host.deliver(chatId, botId, already, {
      deliveryId: 'run-2',
      queueIfBusy: true,
      source: 'background',
    });
    expect(runtime.prompts[1]?.text).toBe(already);
  });

  it.each([
    '(no output)',
    '**(no output).**',
    'Nothing to report.',
    '无输出',
    '無輸出',
    '没有输出',
    '沒有輸出',
    '无内容',
    '「出力なし。」',
  ])('quietly suppresses background routine sentinel reply: %s', async (reply) => {
    const finished: BotTurnFinished[] = [];
    host.onTurnFinished((event) => finished.push(event));
    const { chatId, botId } = createDirectChat();
    const sent = await host.deliver(
      chatId,
      botId,
      '<routine title="Health">Check services</routine>',
      { deliveryId: 'run-quiet', queueIfBusy: true, source: 'background' }
    );
    if (!sent.ok) throw new Error(sent.error);

    host.observe(ev({ type: 'status', status: 'running' }, sent.conversationId));
    host.observe(
      ev(
        {
          type: 'turn-completed',
          turnId: 't-quiet',
          digest: { firstUserText: '', userText: '', assistantText: reply },
        },
        sent.conversationId
      )
    );

    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      ok: true,
      deliveryId: 'run-quiet',
      suppressed: 'no-output',
      text: '[skip]',
    });
    expect(isSkipReply(finished[0]!.text)).toBe(true);
  });

  it('preserves substantive background routine replies without suppression', async () => {
    const finished: BotTurnFinished[] = [];
    host.onTurnFinished((event) => finished.push(event));
    const { chatId, botId } = createDirectChat();
    const sent = await host.deliver(chatId, botId, '<routine title="Health">Check disk</routine>', {
      deliveryId: 'run-alert',
      queueIfBusy: true,
      source: 'background',
    });
    if (!sent.ok) throw new Error(sent.error);

    host.observe(ev({ type: 'status', status: 'running' }, sent.conversationId));
    host.observe(
      ev(
        {
          type: 'turn-completed',
          turnId: 't-alert',
          digest: {
            firstUserText: '',
            userText: '',
            assistantText: '无输出，但是磁盘快满了',
          },
        },
        sent.conversationId
      )
    );

    expect(finished).toHaveLength(1);
    expect(finished[0]?.ok).toBe(true);
    expect(finished[0]?.suppressed).toBeUndefined();
    expect(finished[0]?.text).toBe('无输出，但是磁盘快满了');
  });

  it('never suppresses human-initiated turns even when the bot replies with (no output)', async () => {
    const finished: BotTurnFinished[] = [];
    host.onTurnFinished((event) => finished.push(event));
    const { chatId, botId } = createDirectChat();
    const sent = await host.deliver(chatId, botId, 'Reply with (no output)', {
      deliveryId: 'human-1',
      source: 'human',
    });
    if (!sent.ok) throw new Error(sent.error);

    host.observe(ev({ type: 'status', status: 'running' }, sent.conversationId));
    host.observe(
      ev(
        {
          type: 'turn-completed',
          turnId: 't-human',
          digest: { firstUserText: '', userText: '', assistantText: '(no output)' },
        },
        sent.conversationId
      )
    );

    expect(finished).toHaveLength(1);
    expect(finished[0]?.ok).toBe(true);
    expect(finished[0]?.suppressed).toBeUndefined();
    expect(finished[0]?.text).toBe('(no output)');
  });

  it('delivers the reply when the user speaks up in the middle of a routine', async () => {
    const finished: BotTurnFinished[] = [];
    host.onTurnFinished((event) => finished.push(event));
    const { chatId, botId } = createDirectChat();
    const sent = await host.deliver(chatId, botId, '<routine title="Health">Check</routine>', {
      deliveryId: 'run-mixed',
      queueIfBusy: true,
      source: 'background',
    });
    if (!sent.ok) throw new Error(sent.error);
    host.observe(ev({ type: 'status', status: 'running' }, sent.conversationId));
    await host.deliver(chatId, botId, 'What did that command print?', {
      deliveryId: 'human-steer',
      source: 'human',
    });
    expect(runtime.steers).toHaveLength(1);
    host.observe(ev({ type: 'delivery-settled', deliveryId: 'human-steer' }, sent.conversationId));
    host.observe(
      ev(
        {
          type: 'turn-completed',
          turnId: 't-mixed',
          digest: { firstUserText: '', userText: '', assistantText: 'No output.' },
        },
        sent.conversationId
      )
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ ok: true, text: 'No output.' });
    expect(finished[0]?.suppressed).toBeUndefined();
  });
});
