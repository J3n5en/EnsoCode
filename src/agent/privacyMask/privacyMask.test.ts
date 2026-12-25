import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  DEFAULT_PRIVACY_MASK_SETTINGS,
  type PrivacyMaskSettings,
} from '@shared/privacyMask/settings';
import { MaskReportBuilder, PrivacyVault } from '@shared/privacyMask/vault';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { maskContext, maskDeep, restoreStream, wrapStreamFn } from './index';
import {
  configurePrivacyMasking,
  currentPrivacyVault,
  installPrivacyMasking,
  releasePrivacyVault,
  runWithPrivacyScope,
} from './runtime';

const KEY = 'sk-proj-AbCdEfGh1234567890IjKlMnOp';
const settings = (patch: Partial<PrivacyMaskSettings> = {}): PrivacyMaskSettings => ({
  ...DEFAULT_PRIVACY_MASK_SETTINGS,
  enabled: true,
  personal: { enabled: true, action: 'mask', kinds: ['email'] },
  ...patch,
});
const makeVault = (patch?: Partial<PrivacyMaskSettings>) => {
  const v = new PrivacyVault({
    digest: (d) => new Uint8Array(createHmac('sha256', 'k').update(d).digest()),
  });
  v.configure(settings(patch));
  return v;
};
const model = { id: 'm', api: 'anthropic-messages', provider: 'p' } as Model<Api>;
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content: AssistantMessage['content']): AssistantMessage => ({
  role: 'assistant',
  api: model.api,
  provider: model.provider,
  model: model.id,
  content,
  usage,
  stopReason: 'stop',
  timestamp: 1,
});

describe('maskContext', () => {
  it('masks text, tool args and tool results without mutating the input', () => {
    const v = makeVault();
    const context: Context = {
      systemPrompt: `owner bob@corp.io`,
      tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } as never }],
      messages: [
        { role: 'user', content: `my key ${KEY}`, timestamp: 1 },
        assistant([
          { type: 'thinking', thinking: `saw ${KEY}`, thinkingSignature: 'sig' },
          { type: 'text', text: `ok ${KEY}` },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { cmd: `curl -H ${KEY}`, n: 1 } },
        ]),
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          isError: false,
          timestamp: 2,
          content: [
            { type: 'text', text: `{"email":"bob@corp.io"}` },
            { type: 'image', data: 'AAA', mimeType: 'image/png' },
          ],
        },
      ],
    };
    const snapshot = structuredClone(context);
    const report = new MaskReportBuilder();
    const out = maskContext(v, context, report);
    expect(context).toEqual(snapshot);
    const json = JSON.stringify(out);
    expect(json).not.toContain('bob@corp.io');
    // 带签名的 thinking 原样保留，避免签名失效
    expect((out.messages[1] as AssistantMessage).content[0]).toEqual(
      snapshot.messages[1].content[0]
    );
    const call = (out.messages[1] as AssistantMessage).content[2];
    expect(call).toMatchObject({ id: 'c1', name: 'bash', arguments: { n: 1 } });
    expect(JSON.stringify(call)).not.toContain(KEY);
    expect(out.messages[2]).toMatchObject({ toolCallId: 'c1', content: [{}, { data: 'AAA' }] });
    expect(
      report
        .build()
        .hits.map((h) => h.where)
        .sort()
    ).toEqual(['assistant', 'system', 'tool_args', 'tool_result', 'user'].sort());
  });

  it('masks unsigned thinking with known values only', () => {
    const v = makeVault();
    const report = new MaskReportBuilder();
    const out = maskContext(
      v,
      {
        messages: [
          { role: 'user', content: KEY, timestamp: 1 },
          assistant([{ type: 'thinking', thinking: `saw ${KEY} and joe@corp.io` }]),
        ],
      },
      report
    );
    const thinking = (out.messages[1] as AssistantMessage).content[0] as { thinking: string };
    expect(thinking.thinking).not.toContain(KEY);
    expect(thinking.thinking).toContain('joe@corp.io');
  });

  it('freezes Turn 1 tool_result and systemPrompt when Turn 2 learns a matching secret', () => {
    const v = makeVault();
    const systemPrompt = 'repo fixture tag: Zx9kq77abc';
    const toolResultText = 'export function demo() { return "Zx9kq77abc"; }';

    const turn1: Context = {
      systemPrompt,
      messages: [
        { role: 'user', content: 'read demo.ts', timestamp: 1 },
        assistant([{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'demo.ts' } }]),
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'read',
          isError: false,
          timestamp: 2,
          content: [{ type: 'text', text: toolResultText }],
        },
      ],
    };
    const out1 = maskContext(v, turn1, new MaskReportBuilder());
    expect(out1.systemPrompt).toBe(systemPrompt);
    expect((out1.messages[2] as { content: Array<{ text: string }> }).content[0].text).toBe(
      toolResultText
    );

    const turn2: Context = {
      systemPrompt,
      messages: [
        ...turn1.messages,
        assistant([{ type: 'text', text: 'I read demo.ts.' }]),
        { role: 'user', content: 'my password="Zx9kq77abc"', timestamp: 3 },
      ],
    };
    const out2 = maskContext(v, turn2, new MaskReportBuilder());
    expect(out2.systemPrompt).toBe(systemPrompt);
    expect((out2.messages[2] as { content: Array<{ text: string }> }).content[0].text).toBe(
      toolResultText
    );
    expect((out2.messages[4] as { content: string }).content).toMatch(
      /^my password="\{\{PASSWORD_[a-z2-7]{8}\}\}"$/
    );

    const turn3: Context = {
      systemPrompt,
      messages: [
        ...turn2.messages,
        assistant([{ type: 'text', text: 'noted Zx9kq77abc' }]),
        { role: 'user', content: 'use Zx9kq77abc now', timestamp: 4 },
      ],
    };
    const out3 = maskContext(v, turn3, new MaskReportBuilder());
    expect(out3.systemPrompt).toBe(systemPrompt);
    expect((out3.messages[2] as { content: Array<{ text: string }> }).content[0].text).toBe(
      toolResultText
    );
    expect((out3.messages[5] as AssistantMessage).content[0]).toMatchObject({
      type: 'text',
      text: expect.stringMatching(/^noted \{\{PASSWORD_[a-z2-7]{8}\}\}$/),
    });
    expect((out3.messages[6] as { content: string }).content).toMatch(
      /^use \{\{PASSWORD_[a-z2-7]{8}\}\} now$/
    );
  });

  it('keeps Turn 1 plaintext frozen while Turn 3 identical text stays masked on Turn 4', () => {
    const v = makeVault();
    const repeated = 'note Zx9kq77abc';

    const turn1: Context = {
      messages: [{ role: 'user', content: repeated, timestamp: 1 }],
    };
    const out1 = maskContext(v, turn1, new MaskReportBuilder());
    expect((out1.messages[0] as { content: string }).content).toBe(repeated);

    const turn2: Context = {
      messages: [
        ...turn1.messages,
        assistant([{ type: 'text', text: 'ok' }]),
        { role: 'user', content: 'password="Zx9kq77abc"', timestamp: 2 },
      ],
    };
    maskContext(v, turn2, new MaskReportBuilder());

    const turn3: Context = {
      messages: [
        ...turn2.messages,
        assistant([{ type: 'text', text: 'saved' }]),
        { role: 'user', content: repeated, timestamp: 3 },
      ],
    };
    const out3 = maskContext(v, turn3, new MaskReportBuilder());
    expect((out3.messages[0] as { content: string }).content).toBe(repeated);
    const maskedTurn3 = (out3.messages[4] as { content: string }).content;
    expect(maskedTurn3).toMatch(/^note \{\{PASSWORD_[a-z2-7]{8}\}\}$/);

    const turn4: Context = {
      messages: [
        ...turn3.messages,
        assistant([{ type: 'text', text: 'noted' }]),
        { role: 'user', content: 'continue', timestamp: 4 },
      ],
    };
    const out4 = maskContext(v, turn4, new MaskReportBuilder());
    expect((out4.messages[0] as { content: string }).content).toBe(repeated);
    expect((out4.messages[4] as { content: string }).content).toBe(maskedTurn3);
  });
});

async function collect(stream: AsyncIterable<AssistantMessageEvent>) {
  const events: AssistantMessageEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
}

/** 模拟 provider：复用同一个 partial 对象逐段推送 */
function fakeProvider(chunks: string[], args?: Record<string, string>) {
  const input = createAssistantMessageEventStream();
  const partial = assistant([]);
  queueMicrotask(() => {
    input.push({ type: 'start', partial });
    partial.content.push({ type: 'text', text: '' });
    input.push({ type: 'text_start', contentIndex: 0, partial });
    for (const c of chunks) {
      (partial.content[0] as { text: string }).text += c;
      input.push({ type: 'text_delta', contentIndex: 0, delta: c, partial });
    }
    const text = (partial.content[0] as { text: string }).text;
    input.push({ type: 'text_end', contentIndex: 0, content: text, partial });
    if (args) {
      const toolCall = { type: 'toolCall' as const, id: 't', name: 'write', arguments: args };
      partial.content.push(toolCall);
      input.push({ type: 'toolcall_end', contentIndex: 1, toolCall, partial });
    }
    input.push({ type: 'done', reason: args ? 'toolUse' : 'stop', message: partial });
    input.end();
  });
  return input;
}

describe('restoreStream', () => {
  it('restores placeholders split across deltas with append-only deltas', async () => {
    const v = makeVault();
    const masked = v.mask(`key ${KEY}`, 'user', new MaskReportBuilder());
    const placeholder = masked.slice(4);
    const chunks = [
      'use ',
      placeholder.slice(0, 5),
      placeholder.slice(5, 13),
      placeholder.slice(13),
      ' now',
    ];
    const report = new MaskReportBuilder();
    const onDone = vi.fn();
    const out = restoreStream(v, fakeProvider(chunks, { content: placeholder }), report, onDone);
    const events = await collect(out);
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : []));
    expect(deltas.join('')).toBe(`use ${KEY} now`);
    expect(deltas.some((d) => d.includes('{{'))).toBe(false);
    for (const e of events)
      if ('partial' in e && e.partial.content[0]?.type === 'text')
        expect(e.partial.content[0].text).not.toContain('{{');
    const end = events.find((e) => e.type === 'text_end');
    expect(end).toMatchObject({ content: `use ${KEY} now` });
    expect(events.find((e) => e.type === 'toolcall_end')).toMatchObject({
      toolCall: { arguments: { content: KEY } },
    });
    const final = await out.result();
    expect(final.content).toMatchObject([
      { text: `use ${KEY} now` },
      { arguments: { content: KEY } },
    ]);
    expect(onDone).toHaveBeenCalledOnce();
    expect(report.build().restored).toBe(2);
  });

  it('restores shape fakes split across deltas', async () => {
    const v = makeVault({ secrets: { enabled: true, action: 'mask', shape: true } });
    const fake = v.mask(KEY, 'user', new MaskReportBuilder());
    const out = restoreStream(
      v,
      fakeProvider(['k=', fake.slice(0, 10), fake.slice(10), '\n']),
      new MaskReportBuilder(),
      () => {}
    );
    const events = await collect(out);
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : []));
    expect(deltas.join('')).toBe(`k=${KEY}\n`);
    expect(deltas.some((d) => d.includes(fake.slice(0, 10)))).toBe(false);
  });

  it('does not freeze stream when a chunk ends at an exact shape fake followed by alphanumeric chars', async () => {
    const v = makeVault({ secrets: { enabled: true, action: 'mask', shape: true } });
    const fake = v.mask(KEY, 'user', new MaskReportBuilder());
    const out = restoreStream(
      v,
      fakeProvider(['k=', fake.slice(0, 10), fake.slice(10), 'X', ' after']),
      new MaskReportBuilder(),
      () => {}
    );
    const events = await collect(out);
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : []));
    expect(deltas.join('')).toBe(`k=${fake}X after`);
    expect(events.find((e) => e.type === 'text_end')).toMatchObject({
      content: `k=${fake}X after`,
    });
  });

  it('flushes shape fake cleanly at text_end when no trailing delimiter follows', async () => {
    const v = makeVault({ secrets: { enabled: true, action: 'mask', shape: true } });
    const fake = v.mask(KEY, 'user', new MaskReportBuilder());
    const out = restoreStream(
      v,
      fakeProvider(['k=', fake.slice(0, 10), fake.slice(10)]),
      new MaskReportBuilder(),
      () => {}
    );
    const events = await collect(out);
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : []));
    expect(deltas.join('')).toBe(`k=${KEY}`);
    expect(events.find((e) => e.type === 'text_end')).toMatchObject({ content: `k=${KEY}` });
  });

  it('restores bare placeholders split across deltas without desync', async () => {
    const v = makeVault();
    const placeholder = v.mask(KEY, 'user', new MaskReportBuilder());
    const bare = placeholder.slice(2, -2);
    const out = restoreStream(
      v,
      fakeProvider(['use ', bare.slice(0, 10), bare.slice(10), ' ok']),
      new MaskReportBuilder(),
      () => {}
    );
    const events = await collect(out);
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : []));
    expect(deltas.join('')).toBe(`use ${KEY} ok`);
    expect(events.find((e) => e.type === 'text_end')).toMatchObject({ content: `use ${KEY} ok` });
  });

  it('preserves sanitized upstream error details without leaking secrets', async () => {
    const v = makeVault();
    v.mask(KEY, 'user', new MaskReportBuilder());
    const failing = createAssistantMessageEventStream();
    vi.spyOn(failing, Symbol.asyncIterator).mockImplementation(() => ({
      next: () => Promise.reject(new Error(`upstream 502 with ${KEY}`)),
    }));
    const out = restoreStream(v, failing, new MaskReportBuilder(), () => {}, model);
    const result = await out.result();
    expect(result.stopReason).toBe('error');
    expect(result.provider).toBe(model.provider);
    expect(result.errorMessage).toContain('upstream 502');
    expect(result.errorMessage).not.toContain(KEY);
  });
});

describe('wrapStreamFn', () => {
  const context: Context = { messages: [{ role: 'user', content: `k ${KEY}`, timestamp: 1 }] };

  it('sends masked context and reports', async () => {
    const v = makeVault();
    const inner = vi.fn((_m: Model<Api>, c: Context) => {
      expect(JSON.stringify(c)).not.toContain(KEY);
      return fakeProvider(['ok']);
    });
    const onReport = vi.fn();
    const wrapped = wrapStreamFn(() => v, inner, onReport);
    await wrapped(model, context, {}).result();
    expect(inner).toHaveBeenCalledOnce();
    expect(onReport.mock.calls[0][0]).toMatchObject({
      blocked: false,
      hits: [{ kind: 'API_KEY' }],
    });
  });

  it('passes through when inactive or for virtual models', async () => {
    const inner = vi.fn((_m: Model<Api>, _c: Context) => fakeProvider(['ok']));
    const off = new PrivacyVault({ digest: () => new Uint8Array(32) });
    await wrapStreamFn(() => off, inner, vi.fn())(model, context, {}).result();
    expect(inner.mock.calls[0][1]).toBe(context);
    const v = makeVault();
    const virtual = { ...model, api: 'pi-virtual' } as Model<Api>;
    await wrapStreamFn(() => v, inner, vi.fn())(virtual, context, {}).result();
    expect(inner.mock.calls[1][1]).toBe(context);
  });

  it('blocks without calling the provider, with a non-retryable error, then masks next time', async () => {
    const v = makeVault({ secrets: { enabled: true, action: 'block', shape: false } });
    const inner = vi.fn(() => fakeProvider(['ok']));
    const onReport = vi.fn();
    const wrapped = wrapStreamFn(() => v, inner, onReport);
    const result = await wrapped(model, context, {}).result();
    expect(inner).not.toHaveBeenCalled();
    expect(result.stopReason).toBe('error');
    const { isRetryableAssistantError } = await import('@earendil-works/pi-ai');
    expect(isRetryableAssistantError(result)).toBe(false);
    expect(onReport.mock.calls[0][0]).toMatchObject({ blocked: true });
    await wrapped(model, context, {}).result();
    expect(inner).toHaveBeenCalledOnce();
  });

  it('only blocks values in content added since the last assistant reply', async () => {
    const v = makeVault({ personal: { enabled: true, action: 'block', kinds: ['email'] } });
    const inner = vi.fn((_m: Model<Api>, _c: Context) => fakeProvider(['ok']));
    const history: Context = {
      messages: [
        { role: 'user', content: 'old bob@corp.io', timestamp: 1 },
        assistant([{ type: 'text', text: 'noted' }]),
        { role: 'user', content: 'go on', timestamp: 2 },
      ],
    };
    const ok = await wrapStreamFn(() => v, inner, vi.fn())(model, history, {}).result();
    expect(ok.stopReason).toBe('stop');
    expect(JSON.stringify(inner.mock.calls[0][1])).not.toContain('bob@corp.io');
    const fresh: Context = {
      messages: [...history.messages, { role: 'user', content: 'new joe@corp.io', timestamp: 3 }],
    };
    const blocked = await wrapStreamFn(() => v, inner, vi.fn())(model, fresh, {}).result();
    expect(blocked.stopReason).toBe('error');
  });

  it('does not pollute sentKnown on a blocked request: retry masks and Turn 2 history stays masked', async () => {
    const v = makeVault({ secrets: { enabled: true, action: 'block', shape: false } });
    const sent: Context[] = [];
    const inner = vi.fn((_m: Model<Api>, c: Context) => {
      sent.push(c);
      return fakeProvider(['ok']);
    });
    const wrapped = wrapStreamFn(() => v, inner, vi.fn());

    const turn1: Context = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'note Zx9kq77abc' },
            { type: 'text', text: 'password="Zx9kq77abc"' },
          ],
          timestamp: 1,
        },
      ],
    };

    const blocked = await wrapped(model, turn1, {}).result();
    expect(blocked.stopReason).toBe('error');
    expect(inner).not.toHaveBeenCalled();

    const retried = await wrapped(model, turn1, {}).result();
    expect(retried.stopReason).toBe('stop');
    expect(inner).toHaveBeenCalledTimes(1);
    const attempt2Parts = (sent[0].messages[0] as { content: Array<{ text: string }> }).content;
    expect(attempt2Parts[0].text).toMatch(/^note \{\{PASSWORD_[a-z2-7]{8}\}\}$/);
    expect(attempt2Parts[1].text).toMatch(/^password="\{\{PASSWORD_[a-z2-7]{8}\}\}"$/);

    const turn2: Context = {
      messages: [
        ...turn1.messages,
        assistant([{ type: 'text', text: 'ok' }]),
        { role: 'user', content: 'next step', timestamp: 2 },
      ],
    };
    const next = await wrapped(model, turn2, {}).result();
    expect(next.stopReason).toBe('stop');
    const turn2HistParts = (sent[1].messages[0] as { content: Array<{ text: string }> }).content;
    expect(turn2HistParts[0].text).toBe(attempt2Parts[0].text);
    expect(turn2HistParts[1].text).toBe(attempt2Parts[1].text);
  });

  it('fails closed when masking throws', async () => {
    const v = makeVault();
    vi.spyOn(v, 'mask').mockImplementation(() => {
      throw new Error('boom 503');
    });
    const inner = vi.fn(() => fakeProvider(['ok']));
    const result = await wrapStreamFn(() => v, inner, vi.fn())(model, context, {}).result();
    expect(inner).not.toHaveBeenCalled();
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).not.toContain('503');
  });
});

describe('per-session vault isolation (runtime)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    releasePrivacyVault('session-a');
    releasePrivacyVault('session-b');
    releasePrivacyVault('root-1');
    for (const dir of tempDirs.splice(0)) {
      configurePrivacyMasking(dir, DEFAULT_PRIVACY_MASK_SETTINGS);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates known secrets between sessions and frees vaults on release', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-privacy-vault-'));
    tempDirs.push(dir);
    configurePrivacyMasking(dir, settings());

    let vaultA: PrivacyVault | undefined;
    runWithPrivacyScope(
      () => {},
      () => {
        vaultA = currentPrivacyVault();
        const masked = vaultA.mask('password="Zx9kq77abc"', 'user', new MaskReportBuilder());
        expect(masked).toMatch(/^password="\{\{PASSWORD_[a-z2-7]{8}\}\}"$/);
        expect(vaultA.maskKnown('saw Zx9kq77abc')).toMatch(/^saw \{\{PASSWORD_[a-z2-7]{8}\}\}$/);
      },
      'session-a'
    );

    runWithPrivacyScope(
      () => {},
      () => {
        const vaultB = currentPrivacyVault();
        expect(vaultB).not.toBe(vaultA);
        expect(vaultB.mask('saw Zx9kq77abc', 'user', new MaskReportBuilder())).toBe(
          'saw Zx9kq77abc'
        );
        expect(vaultB.maskKnown('saw Zx9kq77abc')).toBe('saw Zx9kq77abc');
      },
      'session-b'
    );

    releasePrivacyVault('session-a');
    runWithPrivacyScope(
      () => {},
      () => {
        const freshA = currentPrivacyVault();
        expect(freshA).not.toBe(vaultA);
        expect(freshA.maskKnown('saw Zx9kq77abc')).toBe('saw Zx9kq77abc');
      },
      'session-a'
    );
  });

  it('routes installPrivacyMasking streams to per-session vaults via AsyncLocalStorage or options.sessionId', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-privacy-runtime-'));
    tempDirs.push(dir);
    configurePrivacyMasking(dir, settings());

    const seenContexts: Context[] = [];
    const runtime = {
      stream: (_m: Model<Api>, c: Context) => {
        seenContexts.push(c);
        return fakeProvider(['ok']);
      },
    };
    installPrivacyMasking(runtime as unknown as ModelRuntime, () => {});

    await runWithPrivacyScope(
      () => {},
      () =>
        runtime
          .stream(model, {
            messages: [{ role: 'user', content: 'password="Zx9kq77abc"', timestamp: 1 }],
          })
          .result(),
      'session-a'
    );
    expect((seenContexts[0].messages[0] as { content: string }).content).toMatch(
      /\{\{PASSWORD_[a-z2-7]{8}\}\}/
    );

    await (
      runtime.stream as (
        m: Model<Api>,
        c: Context,
        o?: { sessionId?: string }
      ) => AssistantMessageEventStream
    )(
      model,
      { messages: [{ role: 'user', content: 'mention Zx9kq77abc', timestamp: 2 }] },
      { sessionId: 'session-b' }
    ).result();
    expect((seenContexts[1].messages[0] as { content: string }).content).toBe('mention Zx9kq77abc');
  });

  const scopedRuntime = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-privacy-tree-'));
    tempDirs.push(dir);
    configurePrivacyMasking(dir, settings());
    const seen: string[] = [];
    let reply = 'ok';
    const runtime = {
      stream: (_m: Model<Api>, c: Context) => {
        seen.push((c.messages[0] as { content: string }).content);
        return fakeProvider([reply]);
      },
    };
    installPrivacyMasking(runtime as unknown as ModelRuntime, () => {});
    const send = (text: string, sessionId?: string) => {
      const run = () =>
        runtime
          .stream(model, { messages: [{ role: 'user', content: text, timestamp: 1 }] })
          .result();
      return sessionId ? runWithPrivacyScope(() => {}, run, sessionId) : run();
    };
    return { seen, send, setReply: (text: string) => (reply = text) };
  };

  it('不归属任何会话的旁路请求（压缩、goal 核验、btw）认得会话里学到的值，回包也能还原', async () => {
    const { seen, send, setReply } = scopedRuntime();
    await send('password="Zx9kq77abc"', 'session-a');
    const placeholder = seen[0].match(/\{\{PASSWORD_[a-z2-7]{8}\}\}/)?.[0];
    expect(placeholder).toBeDefined();

    setReply(`summary: logged in with ${placeholder}`);
    const result = await send('<conversation>assistant: logged in with Zx9kq77abc</conversation>');
    expect(seen[1]).not.toContain('Zx9kq77abc');
    expect(seen[1]).toContain(placeholder);
    expect((result.content[0] as { text: string }).text).toBe('summary: logged in with Zx9kq77abc');
  });

  it('子代理/coworker 与父会话共用 vault；子会话收尾不丢父会话学到的值', async () => {
    const { seen, send } = scopedRuntime();
    await send('password="Zx9kq77abc"', 'root-1');
    await send('brief: log in with Zx9kq77abc', 'root-1::cw-worker');
    expect(seen[1]).toMatch(/^brief: log in with \{\{PASSWORD_[a-z2-7]{8}\}\}$/);

    releasePrivacyVault('root-1::cw-worker');
    await send('again Zx9kq77abc', 'root-1');
    expect(seen[2]).toMatch(/^again \{\{PASSWORD_[a-z2-7]{8}\}\}$/);
  });

  it('大型 Base64 截图/附件在文本与工具参数中原样跳过，不被脱敏损坏', async () => {
    const { seen, send } = scopedRuntime();
    // 先让 vault 学到一个已知口令，确保既不会命中规则也不会命中 known 复用
    await send('password="Zx9kq77abc"', 'b64-session');
    const screenshotB64 = `iVBORw0KGgoAAAANSUhEUg${'AbCd1234EfGh5678'.repeat(35)}Zx9kq77abc${'IjKl9012MnOp3456'.repeat(20)}==`;
    const dataUri = `data:image/png;base64,${screenshotB64}`;

    // 1. 嵌入 data URI 与真实密钥同句：data URI 原样保留，真实密钥被脱敏
    await send(`img=${dataUri} api_key=sk-RealSecretKey1234567890abcd`, 'b64-session');
    expect(seen[1]).toContain(dataUri);
    expect(seen[1]).not.toContain('sk-RealSecretKey1234567890abcd');
    expect(seen[1]).toMatch(/\{\{API_KEY_[a-z2-7]{8}\}\}/);

    // 2. 独立超长 Base64 载荷原样跳过
    await send(screenshotB64, 'b64-session');
    expect(seen[2]).toBe(screenshotB64);
  });

  it('学到的长密钥单独出现时仍脱敏，回包里单独出现的替身仍还原', async () => {
    const long = Array.from({ length: 80 }, (_, i) => `Ab${i}Cd${i * 7}xZ`).join('');
    const v = makeVault({ secrets: { enabled: true, action: 'mask', shape: true } });
    const report = () => new MaskReportBuilder();
    const fake = v.mask(`client_secret="${long}"`, 'user', report()).slice(15, -1);
    expect(fake).not.toBe(long);
    expect(fake).toHaveLength(long.length);

    // cat secret.txt：整段工具输出就是这个密钥
    expect(v.mask(long, 'tool_result', report())).toBe(fake);
    expect(maskDeep(v, { content: long }, report())).toEqual({ content: fake });
    // 写文件：content 整段就是替身
    expect(v.restore(fake)).toBe(long);
    const call = {
      type: 'toolCall' as const,
      id: 'c',
      name: 'write',
      arguments: { content: fake },
    };
    const message = { ...assistant([call]), stopReason: 'toolUse' as const };
    const input = createAssistantMessageEventStream();
    input.push({ type: 'done', reason: 'toolUse', message });
    const result = await wrapStreamFn(
      () => v,
      () => input,
      () => {}
    )(model, { messages: [] }, {}).result();
    expect((result.content[0] as typeof call).arguments).toEqual({ content: long });
  });
});
