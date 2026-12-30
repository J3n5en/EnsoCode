import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { supportsPersistentReasoning } from '@shared/modelThinking';

export const PERSISTENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const persistentStream = Symbol('persistentStream');

const guidance = [
  'Persistent mode is active for this task. Work toward the requested outcome, not just a plan.',
  'Test assumptions, try alternatives when blocked, and verify the result before finishing.',
  'Share progress and usable results as you go. Follow new user directions and respect approvals.',
  'For requested monitoring use one-time reminders in this chat, not recurring automations.',
  'Stop when the task is complete, the user stops you, or you need a decision only the user can make.',
].join(' ');

type Item = Record<string, unknown>;
const timing = new Set([
  'reasoning_deadline',
  'current_time_reminder',
  'clock_call',
  'clock_call_output',
]);

function record(value: unknown): value is Item {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Pi replays reasoning, text and tool calls, but drops hosted clock items. Keep just
// those items next to their original output IDs for stateless Responses requests.
class TimingHistory {
  private readonly before = new Map<string, Item[]>();
  private readonly after = new Map<string, Item[]>();
  private deadline?: Item;

  remember(output: unknown[]) {
    let anchor: string | undefined;
    let pending: Item[] = [];
    for (const item of output) {
      if (!record(item)) continue;
      if (typeof item.type === 'string' && timing.has(item.type)) {
        if (item.type === 'reasoning_deadline') this.deadline = item;
        pending.push(item);
      } else if (typeof item.id === 'string') {
        anchor = item.id;
        if (pending.length) this.before.set(anchor, pending);
        pending = [];
      }
    }
    if (anchor && pending.length) this.after.set(anchor, pending);
  }

  replay(input: unknown[]) {
    const result: unknown[] = [];
    for (const item of input) {
      const id = record(item) ? item.id : undefined;
      if (typeof id === 'string') result.push(...(this.before.get(id) ?? []));
      result.push(item);
      if (typeof id === 'string') result.push(...(this.after.get(id) ?? []));
    }
    // Compaction can remove the message that originally anchored the cutoff.
    if (this.deadline && !result.includes(this.deadline)) result.push(this.deadline);
    return result;
  }
}

function codexDeadline(startedAt: number) {
  const refresh = PERSISTENT_WINDOW_MS / 2;
  const elapsed = Math.max(0, Date.now() - startedAt);
  const cutoff = startedAt + Math.floor(elapsed / refresh) * refresh + PERSISTENT_WINDOW_MS;
  return `${new Date(cutoff).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

type PersistentOptions = SimpleStreamOptions & { [persistentStream]?: true };

export function isPersistentStream(options: unknown): options is PersistentOptions {
  return typeof options === 'object' && options !== null && persistentStream in options;
}

export function createPersistentReasoning() {
  let active:
    | { id: string; model: Model<Api>; startedAt: number; history: TimingHistory }
    | undefined;
  return (
    turnId: string | undefined,
    model: Model<Api>,
    options: SimpleStreamOptions
  ): PersistentOptions => {
    if (!turnId || !model.reasoning || !supportsPersistentReasoning(model.api, model.id)) {
      active = undefined;
      return options;
    }
    if (
      active?.id !== turnId ||
      active.model.provider !== model.provider ||
      active.model.api !== model.api ||
      active.model.id !== model.id
    )
      active = { id: turnId, model, startedAt: Date.now(), history: new TimingHistory() };
    const { history, startedAt } = active;
    const codex = model.api === 'openai-codex-responses';
    const streamed: unknown[] = [];
    return {
      ...options,
      [persistentStream]: true,
      reasoning: undefined,
      onPayload: async (original, requestModel) => {
        const replacement = await options.onPayload?.(original, requestModel);
        const body = replacement === undefined ? original : replacement;
        if (!record(body) || !Array.isArray(body.input))
          throw new Error('Expected a Responses request with input items');
        const input = history.replay(body.input);
        const user = input.findLastIndex((item) => record(item) && item.role === 'user');
        input.splice(user < 0 ? 0 : user, 0, {
          role: 'developer',
          content: codex
            ? `${guidance} The task deadline is ${codexDeadline(startedAt)}.`
            : guidance,
        });
        if (codex)
          return { ...body, input, reasoning: { effort: 'disabled', context: 'all_turns' } };
        const tools = Array.isArray(body.tools) ? body.tools : [];
        const include = Array.isArray(body.include) ? body.include : [];
        const { truncation: _, ...request } = body;
        return {
          ...request,
          input,
          reasoning: { experimental: { persistent: { deadline: '24h' } } },
          include: [...new Set([...include, 'reasoning.encrypted_content'])],
          tools: tools.some((tool) => tool?.type === 'clock')
            ? tools
            : [...tools, { type: 'clock' }],
        };
      },
      onProviderStreamEvent: async (event, eventModel) => {
        if (!codex && record(event)) {
          if (event.type === 'response.created') streamed.length = 0;
          if (event.type === 'response.output_item.done') streamed.push(event.item);
          if (event.type === 'response.completed') {
            const output = record(event.response) && event.response.output;
            history.remember(Array.isArray(output) && output.length ? output : streamed);
            streamed.length = 0;
          }
        }
        await options.onProviderStreamEvent?.(event, eventModel);
      },
    };
  };
}
