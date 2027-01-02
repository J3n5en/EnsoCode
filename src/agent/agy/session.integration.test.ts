import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeAgyAuth } from './probe';
import { type AgySession, type AgyTurnInput, buildAgySessionMeta, openAgySession } from './session';

const fakePath = fileURLToPath(new URL('./fixtures/fakeAgy.mjs', import.meta.url));
const preamble = 'You are a coding assistant running inside pi';
const openSessions: AgySession[] = [];
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-session-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(openSessions.splice(0).map((session) => session.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('agy session against the fake CLI', () => {
  it('streams text, thinking and a native tool, answers permission by policy, then cancels', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'a.ts');
    const log = path.join(dir, 'log');
    writeFileSync(file, 'file body');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_READ: file },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
    });
    openSessions.push(session);
    const events: unknown[] = [];
    const asked: string[] = [];
    const result = await session.turn({
      messages: [
        { role: 'system', content: `${preamble}\n<skills>secret</skills>` },
        { role: 'custom', content: 'injected custom message' },
        { role: 'user', content: 'fix it' },
      ],
      planMode: false,
      approvalMode: 'full',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'off',
      modelLabel: 'default',
      ask: async (request) => {
        asked.push(request.toolCall.toolCallId);
        return 'allow';
      },
      onEvent: (event) => events.push(event),
    });

    expect(result.text).toBe('Hello from agy');
    expect(result.thinking).toBe('thinking');
    // 计费取 PromptResponse.usage（inputTokens 是未缓存输入、cachedReadTokens 是缓存命中），
    // 上下文占用另取 usage_update.used，不取这一轮的累加
    expect(result.usage).toEqual({
      input: 3,
      output: 4,
      cacheRead: 2,
      cacheWrite: 0,
      totalTokens: 7,
      contextTokens: 7,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'text', delta: 'Hello from agy' },
        { type: 'thinking', delta: 'thinking' },
        expect.objectContaining({
          type: 'tool',
          id: 'read-1',
          name: 'read_file',
          status: 'completed',
        }),
      ])
    );
    expect(asked).toEqual([]);
    const transcript = readFileSync(log, 'utf8');
    expect(transcript).not.toContain(preamble);
    expect(transcript).not.toContain('<skills>');
    expect(transcript).not.toContain('injected custom message');
    expect(transcript).toContain('fix it');
    expect(transcript).toContain('"optionId":"allow"');
    expect(transcript).toContain('file body');

    const controller = new AbortController();
    const cancelled = await session.turn({
      messages: [{ role: 'user', content: 'stop' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'high',
      modelLabel: 'default',
      signal: controller.signal,
      ask: () => {
        controller.abort();
        return Promise.resolve('cancel');
      },
      onEvent: () => {},
    });
    expect(cancelled.stopReason).toBe('aborted');
    expect(readFileSync(log, 'utf8')).toContain('"method":"session/cancel"');
  });

  it('sets the thinking level once, not on every turn', async () => {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
    });
    openSessions.push(session);
    const turn = (text: string) =>
      session.turn({
        messages: [{ role: 'user', content: text }],
        planMode: false,
        approvalMode: 'full',
        workspaceRoot: dir,
        modelId: 'default',
        thinkingLevel: 'off',
        modelLabel: 'default',
        ask: async () => 'allow',
      });
    await turn('one');
    await turn('two');
    const sets = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"method":"session/set_config_option"'));
    expect(sets).toHaveLength(1);
    expect(sets[0]).toContain('"value":"low"');
  });

  it('resumes a saved session id and reports signed-out without authenticate', async () => {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      resumeSessionId: 'saved-session',
      timeoutMs: 8_000,
    });
    openSessions.push(session);
    expect(session.resumed).toBe(true);
    expect(session.sessionId()).toBe('saved-session');
    expect(readFileSync(log, 'utf8')).toContain('"method":"session/resume"');

    const status = await probeAgyAuth({
      command: process.execPath,
      args: [fakePath],
      env: { ...process.env, FAKE_AGY_SIGNED_OUT: '1' },
      clientVersion: '0.3.14',
      timeoutMs: 8_000,
    });
    expect(status).toEqual({ status: 'signed-out', version: '1.5.18' });
  });

  it('reports signed-in with models even when the probe cwd cannot be removed', async () => {
    const log = path.join(tempDir(), 'log');
    const status = await probeAgyAuth({
      command: process.execPath,
      args: [fakePath],
      env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_LOCK_CWD: '1' },
      clientVersion: '0.3.14',
      timeoutMs: 8_000,
    }).catch((error: unknown) => error);
    const locked = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method?: string; path?: string })
      .find((entry) => entry.method === 'lock-cwd')?.path;
    if (locked) {
      chmodSync(locked, 0o700);
      rmSync(path.dirname(locked), { recursive: true, force: true });
    }
    expect(status).toEqual({
      status: 'signed-in',
      version: '1.5.18',
      models: [
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        },
      ],
    });
  });

  it('reports a readable startup timeout when session/new never answers', async () => {
    const dir = tempDir();
    const error = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_SESSION_NEW_DELAY_MS: '5000' },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 300,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('agy session startup timed out after');
  });

  it('offers the Enso Host MCP on agy 1.5.18, allows its own tool unasked, and revokes on close', async () => {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    let revoked = 0;
    const server = {
      type: 'http' as const,
      name: 'enso',
      url: 'http://127.0.0.1:1/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer t' }],
    };
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MCP_PERMISSION: 'todo' },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
      hostMcp: { tools: ['todo'], issue: async () => ({ server, revoke: () => (revoked += 1) }) },
    });
    const asked: string[] = [];
    await session.turn({
      messages: [{ role: 'user', content: 'plan' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'off',
      modelLabel: 'default',
      ask: async (request) => {
        asked.push(request.toolCall.toolCallId);
        return 'deny';
      },
    });
    expect(session.ensoTools).toEqual(['todo']);
    await session.turn({
      messages: [{ role: 'user', content: 'again' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'off',
      modelLabel: 'default',
      ask: async () => 'deny',
    });
    const prompts = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"method":"session/prompt"'));
    expect(prompts[0]).toContain('mcp_enso_todo');
    expect(prompts.at(-1)).not.toContain('mcp_enso_todo');
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const opened = lines.find((line) => line.includes('"method":"session/new"'));
    expect(JSON.parse(opened ?? '{}').params.mcpServers).toEqual([server]);
    expect(asked).toEqual([]);
    expect(readFileSync(log, 'utf8')).toContain('"optionId":"allow"');
    await session.close();
    expect(revoked).toBe(1);
  });

  it('offers no MCP server to an agy that cannot take one', async () => {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    let issued = 0;
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_VERSION: '1.5.10' },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
      hostMcp: {
        tools: ['todo'],
        issue: async () => {
          issued += 1;
          throw new Error('should not issue');
        },
      },
    });
    openSessions.push(session);
    const opened = readFileSync(log, 'utf8')
      .split('\n')
      .find((line) => line.includes('"method":"session/new"'));
    expect(JSON.parse(opened ?? '{}').params.mcpServers).toEqual([]);
    expect(issued).toBe(0);
    expect(session.ensoTools).toEqual([]);
  });
});

describe('agy session carries the Enso system append', () => {
  const APPEND = '# Rich visualizations\n- reply with an ```html-viz fenced block';

  async function open(env: Record<string, string>, extra: { resumeSessionId?: string } = {}) {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log, ...env },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
      systemAppend: APPEND,
      ...extra,
    });
    openSessions.push(session);
    const lines = () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> });
    const opened = (method: string) => lines().filter((line) => line.method === method);
    // 假 CLI 对 session/prompt 记两行（收到时、开始回答时）：相邻重复只算一次
    const prompts = () =>
      opened('session/prompt')
        .map((line) =>
          ((line.params?.prompt ?? []) as Array<{ text?: string }>)
            .map((block) => block.text ?? '')
            .join('\n')
        )
        .filter((text, index, all) => index === 0 || all[index - 1] !== text);
    const turn = (text: string, systemAppend: string | undefined = APPEND) =>
      session.turn({
        messages: [{ role: 'user', content: text }],
        planMode: false,
        approvalMode: 'full',
        workspaceRoot: dir,
        modelId: 'default',
        thinkingLevel: 'off',
        modelLabel: 'default',
        ask: async () => 'allow',
        systemAppend,
      });
    return { session, opened, prompts, turn };
  }

  const metaOf = (params: Record<string, unknown> | undefined) => params?._meta;
  const appendMeta = { antigravity: { systemPrompt: { append: APPEND } } };

  it('sends it as session/new _meta when agy can append, and not again in the prompt', async () => {
    const { opened, prompts, turn } = await open({});
    expect(metaOf(opened('session/new')[0]?.params)).toEqual(appendMeta);
    await turn('one');
    await turn('two');
    expect(prompts()[0]).toContain('<enso_instructions>');
    for (const prompt of prompts()) expect(prompt).not.toContain('html-viz');
  });

  it('sends it on session/resume', async () => {
    const { session, opened } = await open({}, { resumeSessionId: 'saved' });
    expect(session.resumed).toBe(true);
    expect(metaOf(opened('session/resume')[0]?.params)).toEqual(appendMeta);
    expect(opened('session/new')).toHaveLength(0);
  });

  it('sends it on the session/new fallback when resume fails', async () => {
    const { session, opened } = await open(
      { FAKE_AGY_RESUME_FAIL: '1' },
      { resumeSessionId: 'gone' }
    );
    expect(session.resumed).toBe(false);
    expect(opened('session/resume')).toHaveLength(1);
    expect(metaOf(opened('session/new')[0]?.params)).toEqual(appendMeta);
  });

  it('falls back to the first prompt instructions when agy cannot append', async () => {
    const { opened, prompts, turn } = await open({ FAKE_AGY_NO_APPEND: '1' });
    expect(metaOf(opened('session/new')[0]?.params)).toBeUndefined();
    await turn('one');
    await turn('two');
    const [first, second] = prompts();
    const start = first?.indexOf('<enso_instructions>') ?? -1;
    expect(start).toBeGreaterThanOrEqual(0);
    expect(first?.indexOf('html-viz')).toBeGreaterThan(start);
    expect(first?.indexOf('html-viz')).toBeLessThan(first?.indexOf('</enso_instructions>') ?? -1);
    expect(second).not.toContain('html-viz');
    expect(second).not.toContain('<enso_instructions>');
  });

  it('sends no _meta when there is nothing to append', async () => {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
      systemAppend: '',
    });
    openSessions.push(session);
    const opened = readFileSync(log, 'utf8')
      .split('\n')
      .find((line) => line.includes('"method":"session/new"'));
    expect(JSON.parse(opened ?? '{}').params._meta).toBeUndefined();
  });

  it('resends a changed append once inside the next prompt instructions, without reopening', async () => {
    const { opened, prompts, turn } = await open({});
    await turn('one');
    const changed = `${APPEND}\n\n<preset_tail>\nnew tail\n</preset_tail>`;
    await turn('two', changed);
    await turn('three', changed);
    const [, second, third] = prompts();
    expect(second).toContain('<enso_instructions>');
    expect(second).toContain('new tail');
    expect(third).not.toContain('new tail');
    expect(opened('session/new')).toHaveLength(1);
  });
});

describe('agy session mid-turn steer and background work', () => {
  async function open(env: Record<string, string>) {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log, ...env },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
    });
    openSessions.push(session);
    const prompts = () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line.includes('"method":"session/prompt"'))
        .map((line) => JSON.parse(line).params.prompt as Array<{ text?: string }>);
    const logged = () => readFileSync(log, 'utf8');
    return { session, dir, prompts, logged };
  }

  const input = (dir: string, messages: AgyTurnInput['messages'], extra = {}): AgyTurnInput => ({
    messages,
    planMode: false,
    approvalMode: 'full',
    workspaceRoot: dir,
    modelId: 'default',
    thinkingLevel: 'high',
    modelLabel: 'default',
    ask: async () => 'allow',
    ...extra,
  });

  it('sends a steer as a raw second prompt, splits the answers at the usage_update, never resends it', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const steer = { role: 'user', content: [{ type: 'text', text: 'Stop. Reply steered' }] };
    const firstEvents: unknown[] = [];
    let steered = false;
    const first = await session.turn(
      input(dir, [{ role: 'user', content: 'Tell a story' }], {
        onEvent: (event: unknown) => {
          firstEvents.push(event);
          if (!steered) steered = session.steer([steer]);
        },
      })
    );
    expect(steered).toBe(true);
    expect(first.stopReason).toBe('stop');
    expect(first.text).toBe('Once upon a time.');
    // 被插话的段没有 PromptResponse.usage，计费数为 0，但以 usage_update(10) 收口保住占用
    expect(first.usage).toMatchObject({ input: 0, output: 0, totalTokens: 10, contextTokens: 10 });

    const secondEvents: unknown[] = [];
    const second = await session.turn(
      input(
        dir,
        [
          { role: 'user', content: 'Tell a story' },
          { role: 'assistant', content: [{ type: 'text', text: 'Once upon a time.' }] },
          steer,
        ],
        { onEvent: (event: unknown) => secondEvents.push(event) }
      )
    );
    expect(second.text).toBe('steered');
    expect(second.usage).toMatchObject({
      input: 30,
      cacheRead: 20,
      output: 40,
      totalTokens: 12,
      contextTokens: 12,
    });
    expect(secondEvents).toEqual([{ type: 'text', delta: 'steered' }]);
    const sent = prompts();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual([{ type: 'text', text: 'Stop. Reply steered' }]);
    expect(session.phase().phase).toBe('session-ready');
  });

  it('adopts a multi-image steer when pi resizes one image and omits another during normalization', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const steer = {
      role: 'user',
      content: [
        { type: 'text', text: '看看这两张图\n' },
        { type: 'image', mimeType: 'image/png', data: 'IMG_1' },
        { type: 'image', mimeType: 'image/tiff', data: 'IMG_UNSUPPORTED' },
      ],
    };
    let steered = false;
    await session.turn(
      input(dir, [{ role: 'user', content: 'Tell a story' }], {
        onEvent: () => {
          if (!steered) steered = session.steer([steer]);
        },
      })
    );
    expect(steered).toBe(true);

    const normalizedDelivered = {
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            '看看这两张图\n\n\n' +
            '[Image: original 3000x2000, displayed at 1500x1000. Multiply coordinates by 2.00 to map to original image.]\n' +
            '[Image omitted: could not be converted to a supported inline image format.]\n\n' +
            '<turn_context>\nCurrent local time: 2026-12-29T18:27:24+08:00 (Asia/Shanghai)\n</turn_context>',
        },
        { type: 'image', mimeType: 'image/png', data: 'IMG_1_RESIZED' },
      ],
    };
    const second = await session.turn(
      input(dir, [
        { role: 'user', content: 'Tell a story' },
        { role: 'assistant', content: [{ type: 'text', text: 'Once upon a time.' }] },
        normalizedDelivered,
      ])
    );
    expect(second.text).toBe('steered');
    expect(prompts()).toHaveLength(2);
  });

  it('does not mis-match a withdrawn steer by prefix or stale image-only count', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    let steered = false;
    await session.turn(
      input(dir, [{ role: 'user', content: 'Tell a story' }], {
        onEvent: () => {
          if (!steered) {
            steered = session.steer([{ role: 'user', content: [{ type: 'text', text: '看' }] }]);
          }
        },
      })
    );
    expect(steered).toBe(true);

    // 原插话「看」已被撤回，实际送达的是以「看」开头的另一条消息：不得误认领旧插话
    const next = await session.turn(
      input(dir, [
        { role: 'user', content: 'Tell a story' },
        { role: 'assistant', content: [{ type: 'text', text: 'Once upon a time.' }] },
        { role: 'user', content: [{ type: 'text', text: '看看这个标题栏' }] },
      ])
    );
    expect(next.text).toBe('turn-after-steer');
    expect(prompts()).toHaveLength(3);
  });

  it('does not cross-match two different image-only steers with distinct timestamps', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    let steered = false;
    await session.turn(
      input(dir, [{ role: 'user', content: 'Tell a story' }], {
        onEvent: () => {
          if (!steered) {
            steered = session.steer([
              {
                role: 'user',
                content: [
                  { type: 'text', text: '' },
                  { type: 'image', mimeType: 'image/png', data: 'IMG_OLD' },
                ],
                timestamp: 1000,
              },
            ]);
          }
        },
      })
    );
    expect(steered).toBe(true);

    const next = await session.turn(
      input(dir, [
        { role: 'user', content: 'Tell a story' },
        { role: 'assistant', content: [{ type: 'text', text: 'Once upon a time.' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: '' },
            { type: 'image', mimeType: 'image/png', data: 'IMG_NEW' },
          ],
          timestamp: 2000,
        },
      ])
    );
    expect(next.text).toBe('turn-after-steer');
    expect(prompts()).toHaveLength(3);
  });

  it('delivers unmatched trailing user messages in a mixed steered+unsteered batch instead of dropping them', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const steeredMsg = {
      role: 'user',
      content: [
        { type: 'text', text: '' },
        { type: 'image', mimeType: 'image/png', data: 'IMG_STEERED' },
      ],
    };
    let steered = false;
    await session.turn(
      input(dir, [{ role: 'user', content: 'Tell a story' }], {
        onEvent: () => {
          if (!steered) steered = session.steer([steeredMsg]);
        },
      })
    );
    expect(steered).toBe(true);

    const followMsg = { role: 'user', content: [{ type: 'text', text: '照这张图改顶部栏' }] };
    const combined = await session.turn(
      input(dir, [
        { role: 'user', content: 'Tell a story' },
        { role: 'assistant', content: [{ type: 'text', text: 'Once upon a time.' }] },
        steeredMsg,
        followMsg,
      ])
    );
    expect(combined.text).toContain('steered');
    expect(combined.text).toContain('turn-after-steer');
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toEqual([{ type: 'text', text: '照这张图改顶部栏' }]);
  });

  it('does not resend an earlier user message before an adopted steer when no assistant reply separated them', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const originalMsg = { role: 'user', content: [{ type: 'text', text: 'Tell a story' }] };
    const steeredMsg = { role: 'user', content: [{ type: 'text', text: 'Stop. Reply steered' }] };
    let steered = false;
    await session.turn(
      input(dir, [originalMsg], {
        onEvent: () => {
          if (!steered) steered = session.steer([steeredMsg]);
        },
      })
    );
    expect(steered).toBe(true);

    // 模拟原轮未落盘 assistant（例如仍在工具调用阶段就被 steer 打断），下一轮末尾出现 [originalMsg, steeredMsg]
    const followUp = await session.turn(input(dir, [originalMsg, steeredMsg]));
    expect(followUp.text).toBe('steered');
    // 只允许发送过最初的 originalMsg 和插话 steeredMsg 共 2 次，绝不能在插话结束后把 originalMsg 重发一遍
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toEqual([{ type: 'text', text: 'Stop. Reply steered' }]);
  });

  it('does not resend or mis-adopt when an earlier user message before an adopted steer has identical content', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const originalMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const steeredMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    let steered = false;
    await session.turn(
      input(dir, [originalMsg], {
        onEvent: () => {
          if (!steered) steered = session.steer([steeredMsg]);
        },
      })
    );
    expect(steered).toBe(true);

    const followUp = await session.turn(input(dir, [originalMsg, steeredMsg]));
    expect(followUp.text).toBe('steered');
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toEqual([{ type: 'text', text: '继续' }]);
  });

  it('sends only trailing unsteered messages when earlier duplicate user message precedes an adopted steer', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const originalMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const steeredMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const trailingMsg = { role: 'user', content: [{ type: 'text', text: '收尾' }] };
    let steered = false;
    await session.turn(
      input(dir, [originalMsg], {
        onEvent: () => {
          if (!steered) steered = session.steer([steeredMsg]);
        },
      })
    );
    expect(steered).toBe(true);

    const combined = await session.turn(input(dir, [originalMsg, steeredMsg, trailingMsg]));
    expect(combined.text).toBe('steeredturn-after-steer');
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toEqual([{ type: 'text', text: '收尾' }]);
  });

  it('does not falsely adopt a withdrawn steer via an earlier user message with identical content', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const originalMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const withdrawnSteer = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const replacementMsg = { role: 'user', content: [{ type: 'text', text: '换个方向' }] };
    let steered = false;
    await session.turn(
      input(dir, [originalMsg], {
        onEvent: () => {
          if (!steered) steered = session.steer([withdrawnSteer]);
        },
      })
    );
    expect(steered).toBe(true);

    expect(session.hasPendingSteer?.([originalMsg, replacementMsg])).toBe(false);
    const next = await session.turn(input(dir, [originalMsg, replacementMsg]));
    expect(next.text).toBe('turn-after-steer');
    expect(prompts()).toHaveLength(3);
  });

  it('still delivers a duplicate-content follow-up after an adopted steer when an assistant reply separated prior turns', async () => {
    const { session, dir, prompts } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const originalMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const steeredMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    const followMsg = { role: 'user', content: [{ type: 'text', text: '继续' }] };
    let steered = false;
    await session.turn(
      input(dir, [originalMsg], {
        onEvent: () => {
          if (!steered) steered = session.steer([steeredMsg]);
        },
      })
    );
    expect(steered).toBe(true);

    const combined = await session.turn(
      input(dir, [
        originalMsg,
        { role: 'assistant', content: [{ type: 'text', text: 'Once upon a time.' }] },
        steeredMsg,
        followMsg,
      ])
    );
    expect(combined.text).toBe('steeredturn-after-steer');
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toEqual([{ type: 'text', text: '继续' }]);
  });

  it('settles phase back to session-ready and scopes hasPendingSteer when an unadopted steer completes', async () => {
    const { session, dir } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    const steeredMsg = { role: 'user', content: [{ type: 'text', text: '被撤回的插话' }] };
    let steered = false;
    await session.turn(
      input(dir, [{ role: 'user', content: 'Tell a story' }], {
        onEvent: () => {
          if (!steered) steered = session.steer([steeredMsg]);
        },
      })
    );
    expect(steered).toBe(true);

    // 等待 agy 侧已发出的插话段自然收尾（但 pi 从未认领它，例如用户撤回了插话）
    await new Promise((resolve) => setTimeout(resolve, 120));
    // 未认领段收尾后 phase 必须回到 session-ready，不能永远卡在 prompting 阻塞空闲回收
    expect(session.phase().phase).toBe('session-ready');
    // hasPendingSteer 传入不匹配的新消息时必须返回 false，仅对真正可认领的消息返回 true
    expect(
      session.hasPendingSteer?.([
        { role: 'user', content: [{ type: 'text', text: '另一条完全不同的消息' }] },
      ])
    ).toBe(false);
    expect(session.hasPendingSteer?.([steeredMsg])).toBe(true);
    session.discardPendingSteers?.();
    expect(session.hasPendingSteer?.()).toBe(false);
  });

  it('does not steer when no turn is running', async () => {
    const { session } = await open({ FAKE_AGY_SCRIPT: 'steer' });
    expect(session.steer([{ role: 'user', content: 'late' }])).toBe(false);
  });

  it('reports the billed turn counters apart from the context agy is at', async () => {
    const { session, dir } = await open({
      FAKE_AGY_INPUT_TOKENS: '5357142',
      FAKE_AGY_CONTEXT_USED: '30000',
    });
    const result = await session.turn(input(dir, [{ role: 'user', content: 'big task' }]));
    expect(result.usage).toEqual({
      input: 5_357_142,
      output: 4,
      cacheRead: 2,
      cacheWrite: 0,
      totalTokens: 30_000,
      contextTokens: 30_000,
    });
  });

  it('keeps the turn open past end_turn while a background command runs, and takes its follow-up reply', async () => {
    const { session, dir } = await open({ FAKE_AGY_SCRIPT: 'background' });
    const statuses: string[] = [];
    const result = await session.turn(
      input(dir, [{ role: 'user', content: 'wait for it' }], {
        onEvent: (event: { type: string; status?: string }) => {
          if (event.type === 'tool' && event.status) statuses.push(event.status);
        },
      })
    );
    expect(result.text).toBe('Starting.It printed done.');
    expect(statuses).toEqual(['in_progress', 'completed']);
    expect(result.tools[0]).toMatchObject({ id: 'bg-1', status: 'completed', output: 'done\n' });
  }, 15_000);

  it('ends at end_turn when the running command is a daemon', async () => {
    const { session, dir } = await open({ FAKE_AGY_SCRIPT: 'background', FAKE_AGY_DAEMON: '1' });
    const result = await session.turn(input(dir, [{ role: 'user', content: 'serve' }]));
    expect(result.text).toBe('Starting.');
    expect(result.tools[0]).toMatchObject({ id: 'bg-1', status: 'in_progress' });
  });

  it('sends session/cancel for a held turn only when the user stops it', async () => {
    const { session, dir, logged } = await open({
      FAKE_AGY_SCRIPT: 'background',
      FAKE_AGY_BACKGROUND_MS: '5000',
    });
    const controller = new AbortController();
    const pending = session.turn(
      input(dir, [{ role: 'user', content: 'wait' }], { signal: controller.signal })
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logged()).not.toContain('"method":"session/cancel"');
    const started = Date.now();
    controller.abort();
    const result = await pending;
    expect(result.stopReason).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(1_000);
    await vi.waitFor(() => expect(logged()).toContain('"method":"session/cancel"'));
  });
});

describe('agy session allowSession scoping without allow_always escalation', () => {
  async function open() {
    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_SCRIPT: 'permissions' },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
    });
    openSessions.push(session);
    const permissionLogs = () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              toolCallId?: string;
              result?: { outcome?: { outcome?: string; optionId?: string } };
            }
        )
        .filter((entry) => entry.method === 'session/request_permission');
    return { session, dir, permissionLogs };
  }

  it('sends allow_once to CLI on allowSession, auto-approves matching calls in session, and clears on reset', async () => {
    const { session, dir, permissionLogs } = await open();
    const asked: string[] = [];
    const run = (text: string) =>
      session.turn({
        messages: [{ role: 'user', content: text }],
        planMode: false,
        approvalMode: 'supervised',
        workspaceRoot: dir,
        modelId: 'default',
        thinkingLevel: 'high',
        modelLabel: 'default',
        ask: async (request) => {
          asked.push(request.toolCall.toolCallId);
          return 'allowSession';
        },
      });

    // Two identical safe `ls` calls in one turn: user is asked only once, both receive allow_once (never allow_always)
    await run('run-ls-twice');
    expect(asked).toEqual(['ls-1']);
    expect(permissionLogs()).toEqual([
      {
        method: 'session/request_permission',
        toolCallId: 'ls-1',
        result: { outcome: { outcome: 'selected', optionId: 'allow_once_id' } },
      },
      {
        method: 'session/request_permission',
        toolCallId: 'ls-2',
        result: { outcome: { outcome: 'selected', optionId: 'allow_once_id' } },
      },
    ]);

    // Subsequent turn in the same session still auto-approves matching `ls` with allow_once
    await run('run-ls');
    expect(asked).toEqual(['ls-1']);
    expect(permissionLogs().at(-1)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once_id' },
    });

    // Clearing session permissions requires asking again
    session.clearSessionPermissions?.();
    await run('run-ls');
    expect(asked).toEqual(['ls-1', 'ls-next']);
    expect(
      permissionLogs().every((entry) => entry.result?.outcome?.optionId !== 'allow_always_id')
    ).toBe(true);
  });

  it('does not memoize destructive commands even when allowSession is chosen', async () => {
    const { session, dir, permissionLogs } = await open();
    const asked: string[] = [];
    await session.turn({
      messages: [{ role: 'user', content: 'run-rm-twice' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'high',
      modelLabel: 'default',
      ask: async (request) => {
        asked.push(request.toolCall.toolCallId);
        return 'allowSession';
      },
    });
    expect(asked).toEqual(['rm-1', 'rm-2']);
    expect(permissionLogs().map((entry) => entry.result?.outcome?.optionId)).toEqual([
      'allow_once_id',
      'allow_once_id',
    ]);
  });

  it('preserves explicit allowAlways while keeping allowSession fail-closed if allow_once is absent', async () => {
    const { session, dir, permissionLogs } = await open();
    await session.turn({
      messages: [{ role: 'user', content: 'allow-always-only' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'high',
      modelLabel: 'default',
      ask: async () => 'allowSession',
    });
    expect(permissionLogs().at(-1)?.result).toEqual({ outcome: { outcome: 'cancelled' } });

    await session.turn({
      messages: [{ role: 'user', content: 'allow-always-only' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'high',
      modelLabel: 'default',
      ask: async () => 'allowAlways',
    });
    expect(permissionLogs().at(-1)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_always_id' },
    });
  });

  it('auto-approves matching in-workspace edits within the same session with allow_once', async () => {
    const { session, dir, permissionLogs } = await open();
    const asked: string[] = [];
    await session.turn({
      messages: [{ role: 'user', content: 'edit-workspace' }],
      planMode: false,
      approvalMode: 'supervised',
      workspaceRoot: dir,
      modelId: 'default',
      thinkingLevel: 'high',
      modelLabel: 'default',
      ask: async (request) => {
        asked.push(request.toolCall.toolCallId);
        return 'allowSession';
      },
    });
    expect(asked).toEqual(['edit-1']);
    expect(permissionLogs().map((entry) => entry.result?.outcome?.optionId)).toEqual([
      'allow_once_id',
      'allow_once_id',
    ]);
  });

  it('includes eagerMcpServers in session _meta on agy 1.5.26+ and explicitly binds non-default model on first turn', async () => {
    expect(
      buildAgySessionMeta({
        version: '1.5.22',
        canAppendSystemPrompt: true,
        systemAppend: 'custom persona',
        hasHostMcp: true,
      })
    ).toEqual({
      meta: { antigravity: { systemPrompt: { append: 'custom persona' } } },
      appendedPrompt: true,
    });

    expect(
      buildAgySessionMeta({
        version: '1.5.26',
        canAppendSystemPrompt: false,
        systemAppend: 'custom persona',
        hasHostMcp: true,
      })
    ).toEqual({
      meta: { antigravity: { eagerMcpServers: ['enso'] } },
      appendedPrompt: false,
    });

    const dir = tempDir();
    const log = path.join(dir, 'log');
    const session = await openAgySession({
      command: process.execPath,
      args: [fakePath],
      cwd: dir,
      env: { ...process.env, FAKE_AGY_LOG: log },
      clientVersion: '0.3.14',
      readRoots: () => [dir],
      timeoutMs: 8_000,
    });
    openSessions.push(session);
    // fakeAgy reports currentValue: "gemini-4-hydrogen", yet first turn must explicitly bind it once
    await session.turn({
      messages: [{ role: 'user', content: 'turn1' }],
      planMode: false,
      approvalMode: 'full',
      workspaceRoot: dir,
      modelId: 'gemini-4-hydrogen',
      thinkingLevel: 'high',
      modelLabel: 'Gemini 4 Hydrogen',
      ask: async () => 'allow',
    });
    await session.turn({
      messages: [{ role: 'user', content: 'turn2' }],
      planMode: false,
      approvalMode: 'full',
      workspaceRoot: dir,
      modelId: 'gemini-4-hydrogen',
      thinkingLevel: 'high',
      modelLabel: 'Gemini 4 Hydrogen',
      ask: async () => 'allow',
    });
    const modelSets = readFileSync(log, 'utf8')
      .split('\n')
      .filter(
        (line) =>
          line.includes('"method":"session/set_config_option"') &&
          line.includes('"configId":"model"')
      );
    expect(modelSets).toHaveLength(1);
    expect(modelSets[0]).toContain('"value":"gemini-4-hydrogen"');
  });
});
