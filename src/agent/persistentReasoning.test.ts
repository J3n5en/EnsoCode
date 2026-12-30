import { zstdDecompressSync } from 'node:zlib';
import { type Model, normalizeContext, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { streamSimple as streamCodex } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPersistentReasoning } from './persistentReasoning';

const model: Model<'openai-responses'> = {
  id: 'gpt-6.3-astra',
  name: 'Astra',
  api: 'openai-responses',
  provider: 'fixture',
  baseUrl: 'https://fixture.invalid/v1',
  reasoning: true,
  input: ['text'],
  contextWindow: 128_000,
  maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: { supportsMidConvoEffort: true },
};
const user = { role: 'user', content: 'Check the results.', timestamp: 1 } as const;
const deadline = {
  type: 'reasoning_deadline',
  id: 'rd_1',
  deadline: '2026-12-31T12:00:00Z',
  reason: 'activated',
};
const clock = [
  { type: 'current_time_reminder', id: 'ctr_1', current_time: '2026-12-30T12:00:00Z' },
  { type: 'clock_call', id: 'cc_1', call_id: 'clock_1' },
  { type: 'clock_call_output', id: 'cco_1', call_id: 'clock_1', output: '2026-12-30T12:02:00Z' },
];
const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] };
const call = {
  type: 'function_call',
  id: 'fc_1',
  status: 'completed',
  call_id: 'call_1',
  name: 'probe',
  arguments: '{}',
};

function sse(output: object[], status = 'completed') {
  const events = [
    ...output.map((item, output_index) => ({
      type: 'response.output_item.done',
      output_index,
      item,
    })),
    {
      type: `response.${status}`,
      response: {
        id: 'resp_1',
        status,
        output,
        ...(status === 'incomplete'
          ? { incomplete_details: { reason: 'reasoning_deadline_exceeded' } }
          : {}),
      },
    },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    }
  );
}

afterEach(() => vi.useRealTimers());

describe('Persistent reasoning', () => {
  it('uses the real Responses serializer and replays the original clock and deadline around a tool call', async () => {
    const persistent = createPersistentReasoning();
    const requests: Record<string, unknown>[] = [];
    const hook = vi.fn();
    const opts: SimpleStreamOptions = {
      apiKey: 'fixture',
      reasoning: 'high',
      sessionId: 'chat',
      onProviderStreamEvent: hook,
      onPayload: (body) => ({ ...Object(body), metadata: { foo: 'ok' } }),
      fetch: async (url, init) => {
        requests.push(await new Request(url, init).json());
        return requests.length === 1
          ? sse([deadline, reasoning, ...clock, call])
          : sse([], 'incomplete');
      },
    };
    const request = () => persistent('turn', model, opts);
    const first = await streamSimple(
      model,
      normalizeContext({ messages: [user] }),
      request()
    ).result();
    expect(first.stopReason, first.errorMessage).toBe('toolUse');
    expect(first.content.map((b) => b.type)).toEqual(['thinking', 'toolCall']);
    expect(hook).toHaveBeenCalled();
    const second = await streamSimple(
      model,
      normalizeContext({
        messages: [
          user,
          first,
          {
            role: 'toolResult',
            toolCallId: 'call_1|fc_1',
            toolName: 'probe',
            isError: false,
            timestamp: 2,
            content: [{ type: 'text', text: 'OK' }],
          },
        ],
      }),
      request()
    ).result();
    expect(second.stopReason).toBe('error');
    expect(second.errorMessage).toContain('reasoning_deadline_exceeded');
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req).toMatchObject({
        store: false,
        metadata: { foo: 'ok' },
        include: ['reasoning.encrypted_content'],
        reasoning: { experimental: { persistent: { deadline: '24h' } } },
        tools: [{ type: 'clock' }],
      });
      expect(req.reasoning).not.toHaveProperty('effort');
      expect(req.input).not.toContainEqual(
        expect.objectContaining({ type: 'configuration_update' })
      );
    }
    expect(requests[1].input).toEqual([
      expect.objectContaining({ role: 'developer' }),
      expect.objectContaining({ role: 'user' }),
      deadline,
      reasoning,
      ...clock,
      call,
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_1' }),
    ]);
  });

  it('retains other tools, avoids duplicate clocks and does not give a compacted turn a fresh budget', async () => {
    const persistent = createPersistentReasoning();
    const body = { input: [user], tools: [{ type: 'clock' }, { type: 'function', name: 'run' }] };
    const first = persistent('a', model, {});
    await first.onProviderStreamEvent?.(
      { type: 'response.completed', response: { output: [deadline, call] } },
      model
    );
    const next = await persistent('a', model, {}).onPayload?.(body, model);
    expect(next).toMatchObject({ tools: body.tools });
    expect(next).toHaveProperty('input', expect.arrayContaining([deadline]));
    expect(await persistent('b', model, {}).onPayload?.(body, model)).not.toHaveProperty(
      'input',
      expect.arrayContaining([deadline])
    );
  });

  it('replays timing events when the final event omits output, but never across providers', async () => {
    const persistent = createPersistentReasoning();
    const first = persistent('turn', model, {});
    for (const [output_index, item] of [deadline, call, ...clock].entries()) {
      await first.onProviderStreamEvent?.(
        { type: 'response.output_item.done', output_index, item },
        model
      );
    }
    await first.onProviderStreamEvent?.(
      { type: 'response.completed', response: { status: 'completed' } },
      model
    );
    const replay = (provider: string) =>
      persistent('turn', { ...model, provider }, {}).onPayload?.({ input: [user, call] }, model);
    expect(await replay('fixture')).toHaveProperty('input', [
      expect.anything(),
      user,
      deadline,
      call,
      ...clock,
    ]);
    expect(await replay('other')).toHaveProperty('input', [expect.anything(), user, call]);
  });

  it('uses the desktop Codex protocol and keeps the same UTC deadline until its 12-hour refresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    const persistent = createPersistentReasoning();
    const codex = { ...model, api: 'openai-codex-responses' as const };
    const send = () => persistent('turn', codex, {}).onPayload?.({ input: [user] }, codex);
    const initial = await send();
    expect(initial).toHaveProperty('reasoning', { effort: 'disabled', context: 'all_turns' });
    expect(JSON.stringify(initial)).toContain('2026-12-31 12:00:00 UTC');
    vi.advanceTimersByTime(11 * 3600_000);
    expect(await send()).toEqual(initial);
    vi.advanceTimersByTime(3600_000);
    expect(JSON.stringify(await send())).toContain('2027-01-01 00:00:00 UTC');
  });

  it('sends the desktop deadline through the Codex serializer without a fixed effort update', async () => {
    const codex: Model<'openai-codex-responses'> = {
      ...model,
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      thinkingLevelMap: { off: null },
    };
    const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
    let sent: unknown;
    const options = createPersistentReasoning()('turn', codex, {
      apiKey: `x.${Buffer.from(JSON.stringify(claims)).toString('base64')}.y`,
      transport: 'sse',
      reasoning: 'high',
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const bytes = Buffer.from(await request.arrayBuffer());
        const raw =
          request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes;
        sent = JSON.parse(raw.toString());
        return sse([call]);
      },
    });
    const response = await streamCodex(
      codex,
      normalizeContext({ messages: [user] }),
      options
    ).result();
    expect(response.stopReason, response.errorMessage).toBe('toolUse');
    expect(sent).toMatchObject({
      reasoning: { effort: 'disabled', context: 'all_turns' },
      input: [{ role: 'developer', content: expect.stringContaining('UTC') }, { role: 'user' }],
    });
  });

  it('leaves normal turns, non-Astra, reasoning off and chat completions untouched', () => {
    const persistent = createPersistentReasoning();
    const opts = { reasoning: 'high' as const };
    expect(persistent(undefined, model, opts)).toBe(opts);
    expect(persistent('t', { ...model, id: 'gpt-6.2' }, opts)).toBe(opts);
    expect(persistent('t', { ...model, reasoning: false }, opts)).toBe(opts);
    expect(persistent('t', { ...model, api: 'openai-completions' }, opts)).toBe(opts);
  });
});
