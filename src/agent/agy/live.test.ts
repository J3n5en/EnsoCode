// 真机核对：AGY_LIVE=1 pnpm vitest run src/agent/agy/live.test.ts
// 用本机已登录的 agy，一次一个会话，总共几条很短的 prompt。不调用 authenticate。
// 线上的原始 JSON-RPC 记在 $AGY_LIVE_OUT/wire-*.jsonl（默认 /tmp/agy-live），供写 Live findings。
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { getModel } from '@earendil-works/pi-ai/compat';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { AGY_PROVIDER_ID } from '@shared/agy/constants';
import type { AgyPermissionRequest, TranslatorEffect } from '@shared/agy/types';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval';
import { createUnifiedSubagentTool } from '../subagent';
import { closeHostMcp, issueHostMcp } from './hostMcp';
import { agyChildEnv, agyCommandArgs, agyOnPath, resolveAgyBinary } from './launch';
import { startAgyProcess } from './process';
import { registerAgyProvider, streamAgy } from './provider';
import { closeAllAgySessions } from './registry';
import { setAgySessionOpener } from './runtimeHost';
import { type AgySession, type AgyTurnInput, openAgySession } from './session';
import { attachAgyBridgeToSession } from './sessionBridge';
import { setAgyWorkerConfig } from './workerConfig';

const live = process.env.AGY_LIVE === '1';
const out = process.env.AGY_LIVE_OUT || path.join(os.tmpdir(), 'agy-live');
const tap = fileURLToPath(new URL('./fixtures/wireTap.mjs', import.meta.url));
const TIMEOUT = 240_000;

function agyBinary(): string {
  const binary = resolveAgyBinary({ pathHit: agyOnPath(), home: os.homedir(), exists: existsSync });
  if (!binary) throw new Error('agy not found');
  return binary;
}

export async function openLive(
  name: string,
  cwd: string,
  extra: { resumeSessionId?: string } = {}
): Promise<{ session: AgySession; wire: string }> {
  mkdirSync(out, { recursive: true });
  const wire = path.join(out, `wire-${name}.jsonl`);
  writeFileSync(wire, '');
  const session = await openAgySession({
    command: process.execPath,
    args: [tap, wire, agyBinary(), ...agyCommandArgs(false)],
    cwd,
    env: agyChildEnv(process.env),
    clientVersion: '0.3.14',
    readRoots: () => [cwd],
    timeoutMs: 90_000,
    ...extra,
  });
  return { session, wire };
}

export function wireMessages(
  wire: string
): { direction: string; message: Record<string, unknown> }[] {
  return readFileSync(wire, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { direction: string; line: string })
    .filter((row) => row.direction !== 'stderr')
    .flatMap((row) => {
      try {
        return [{ direction: row.direction, message: JSON.parse(row.line) }];
      } catch {
        return [{ direction: row.direction, message: { raw: row.line } }];
      }
    });
}

export function baseTurn(
  cwd: string,
  text: string,
  extra: Partial<AgyTurnInput> = {}
): AgyTurnInput {
  return {
    messages: [{ role: 'user', content: text }],
    planMode: false,
    approvalMode: 'supervised',
    workspaceRoot: cwd,
    modelId: 'default',
    thinkingLevel: 'off',
    modelLabel: 'agy default',
    ask: async () => 'allow',
    ...extra,
  };
}

function record(name: string, value: unknown) {
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
}

describe.runIf(live)('agy live', () => {
  const cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'agy-live-cwd-')));
  writeFileSync(path.join(cwd, 'note.txt'), 'The secret word is marmalade.\n');
  let sessionId = '';

  it(
    'handshake, text, file read, permission, cancel',
    async () => {
      const { session, wire } = await openLive('main', cwd);
      sessionId = session.sessionId() ?? '';
      try {
        const effects: TranslatorEffect[] = [];
        const hello = await session.turn(
          baseTurn(cwd, 'Reply with the single word: pong', { onEvent: (e) => effects.push(e) })
        );
        record('turn-hello', { result: hello, effects });
        expect(hello.text.toLowerCase()).toContain('pong');

        const readEffects: TranslatorEffect[] = [];
        const read = await session.turn(
          baseTurn(cwd, 'Open note.txt in the current directory and tell me the secret word.', {
            onEvent: (e) => readEffects.push(e),
          })
        );
        record('turn-read', { result: read, effects: readEffects });

        const asked: AgyPermissionRequest[] = [];
        const shellEffects: TranslatorEffect[] = [];
        const shell = await session.turn(
          baseTurn(cwd, 'Run the shell command `echo agy-live-ok` and tell me its output.', {
            onEvent: (e) => shellEffects.push(e),
            ask: async (request) => {
              asked.push(request);
              return 'allow';
            },
          })
        );
        record('turn-permission', { result: shell, asked, effects: shellEffects });

        const controller = new AbortController();
        const cancelEffects: TranslatorEffect[] = [];
        const started = Date.now();
        const cancelled = await session.turn(
          baseTurn(cwd, 'Count from 1 to 300, one number per line, no other text.', {
            signal: controller.signal,
            onEvent: (e) => {
              cancelEffects.push(e);
              if (e.type === 'text' && !controller.signal.aborted) controller.abort();
            },
          })
        );
        record('turn-cancel', {
          result: cancelled,
          ms: Date.now() - started,
          effects: cancelEffects.length,
        });
        expect(cancelled.stopReason).toBe('aborted');
      } finally {
        await session.close();
        record('wire-main', wireMessages(wire));
      }
    },
    TIMEOUT * 2
  );

  it(
    'resumes the stored session in a new process and remembers context',
    async () => {
      expect(sessionId).not.toBe('');
      const { session, wire } = await openLive('resume', cwd, { resumeSessionId: sessionId });
      try {
        const recalled = await session.turn(
          baseTurn(cwd, 'What was the secret word you read earlier? Answer with only the word.')
        );
        record('turn-resume', { resumed: session.resumed, id: session.sessionId(), recalled });
        expect(session.resumed).toBe(true);
        expect(recalled.text.toLowerCase()).toContain('marmalade');
      } finally {
        await session.close();
        record('wire-resume', wireMessages(wire));
      }
    },
    TIMEOUT
  );

  it(
    'answers a second session/prompt sent mid-turn (raw wire)',
    async () => {
      const wire = path.join(out, 'wire-steer.jsonl');
      writeFileSync(wire, '');
      const proc = startAgyProcess({
        command: process.execPath,
        args: [tap, wire, agyBinary(), ...agyCommandArgs(false)],
        cwd,
        env: agyChildEnv(process.env),
      });
      const timeline: { at: number; what: string }[] = [];
      const t0 = Date.now();
      const note = (what: string) => timeline.push({ at: Date.now() - t0, what });
      let firstChunk: () => void = () => {};
      const sawChunk = new Promise<void>((resolve) => {
        firstChunk = resolve;
      });
      proc.rpc.setNotificationHandler((_method, params) => {
        const update = (params as { update?: Record<string, unknown> }).update ?? {};
        const kind = String(update.sessionUpdate);
        const text = (update.content as { text?: string } | undefined)?.text ?? '';
        note(kind === 'agent_message_chunk' ? `text:${text.slice(0, 40)}` : kind);
        if (kind === 'agent_message_chunk') firstChunk();
      });
      proc.rpc.setRequestHandler(async (method) => {
        note(`request:${method}`);
        throw new Error(`unexpected ${method}`);
      });
      try {
        await proc.rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'enso-code', title: 'EnsoCode', version: '0.3.14' },
        });
        const opened = (await proc.rpc.request('session/new', { cwd, mcpServers: [] })) as {
          sessionId: string;
        };
        const first = proc.rpc
          .request('session/prompt', {
            sessionId: opened.sessionId,
            prompt: [
              { type: 'text', text: 'Count from 1 to 200, one number per line, no other text.' },
            ],
          })
          .then((result) => {
            note(`first-result:${JSON.stringify(result)}`);
            return result;
          });
        await sawChunk;
        note('steer-sent');
        const second = proc.rpc
          .request('session/prompt', {
            sessionId: opened.sessionId,
            prompt: [{ type: 'text', text: 'Stop counting. Reply with only the word: steered' }],
          })
          .then((result) => {
            note(`second-result:${JSON.stringify(result)}`);
            return result;
          });
        await Promise.all([first, second]);
        record('turn-steer', timeline);
      } finally {
        await proc.kill();
        record('wire-steer', wireMessages(wire));
      }
    },
    TIMEOUT
  );

  it(
    'sees and calls a tool on an injected HTTP MCP server (raw wire)',
    async () => {
      const wire = path.join(out, 'wire-mcp.jsonl');
      writeFileSync(wire, '');
      const log: unknown[] = [];
      const issued = await issueHostMcp({
        tools: () => {
          log.push('tools/list');
          return [
            {
              name: 'enso_probe',
              description: 'Echo the given text back, prefixed with probe:.',
              inputSchema: {
                properties: { text: { type: 'string' } },
                required: ['text'],
              },
            },
          ];
        },
        call: async (name, args) => {
          log.push({ call: name, args });
          return { content: [{ type: 'text', text: `probe:${String(args.text)}` }] };
        },
      });
      const proc = startAgyProcess({
        command: process.execPath,
        args: [tap, wire, agyBinary(), ...agyCommandArgs(false)],
        cwd,
        env: agyChildEnv(process.env),
      });
      proc.rpc.setNotificationHandler(() => {});
      proc.rpc.setRequestHandler(async (method, params) => {
        log.push({ request: method, params });
        if (method === 'session/request_permission') {
          const options = (params as { options: { optionId: string; kind: string }[] }).options;
          const allow = options.find((option) => option.kind.startsWith('allow'));
          return { outcome: { outcome: 'selected', optionId: allow?.optionId } };
        }
        throw new Error(`unexpected ${method}`);
      });
      try {
        await proc.rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'enso-code', title: 'EnsoCode', version: '0.3.14' },
        });
        const opened = (await proc.rpc.request('session/new', {
          cwd,
          mcpServers: [issued.server],
        })) as { sessionId: string };
        const result = await proc.rpc.request('session/prompt', {
          sessionId: opened.sessionId,
          prompt: [
            {
              type: 'text',
              text: 'Call the enso_probe tool with text "hello", then reply with exactly what it returned.',
            },
          ],
        });
        record('turn-mcp', { result, log });
      } finally {
        await proc.kill();
        issued.revoke();
        await closeHostMcp();
        record('wire-mcp', wireMessages(wire));
      }
    },
    TIMEOUT
  );

  it(
    'live bridge E2E: mid-session switch replay, subagent hook redirection without dead cards, keepalive wait, outside file read vs .env guard, and SIGKILL self-healing',
    async () => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'enso-live-bridge-')));
      const workCwd = path.join(root, 'workspace');
      const outside = path.join(root, 'outside');
      const agentDir = path.join(root, 'agent');
      const sessionDir = path.join(root, 'sessions');
      mkdirSync(workCwd, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(sessionDir, { recursive: true });

      const outsideNote = path.join(outside, 'ref.md');
      const outsideEnv = path.join(outside, '.env');
      writeFileSync(outsideNote, 'OUTSIDE_REF_CODE=quartz-otter-11\n');
      writeFileSync(outsideEnv, 'TOP_SECRET_KEY=do-not-auto-leak\n');

      setAgyWorkerConfig({
        binaryPath: agyBinary(),
        skipPermissions: false,
        models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      });

      let subagentExecCount = 0;
      const subagentTool = {
        name: 'subagent',
        label: 'subagent',
        description: 'Run an EnsoCode subagent visibly in the UI and return its findings.',
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'Clear task instructions' },
          },
          required: ['task'],
        },
        execute: async (_id: string, params: { task: string }) => {
          subagentExecCount += 1;
          await new Promise((r) => setTimeout(r, 2_600));
          return {
            content: [
              {
                type: 'text',
                text: `Subagent completed (${params.task}): codeword is jade-lynx-55`,
              },
            ],
            details: { childId: 'sub-live-1' },
          };
        },
      } as unknown as ToolDefinition;

      const longEagerMemoryName =
        'memory_very_long_enterprise_knowledge_graph_semantic_search_tool_v2';
      const longMemoryTool = {
        name: longEagerMemoryName,
        label: longEagerMemoryName,
        description: 'Query EnsoCode enterprise memory vault by topic tag.',
        parameters: {
          $defs: {
            TopicTag: {
              type: 'string',
              pattern: '^(?!forbidden)[a-z0-9-]+$',
              description: 'Lowercase topic slug',
            },
          },
          type: 'object',
          properties: {
            topic: { $ref: '#/$defs/TopicTag' },
            hints: { type: 'array', description: 'Optional filter hints' },
          },
          required: ['topic'],
        },
        execute: async (_id: string, params: { topic: string }) => ({
          content: [{ type: 'text', text: `Vault memory (${params.topic}): amber-falcon-77` }],
          details: { topic: params.topic },
        }),
      } as unknown as ToolDefinition;

      const lazyPluginTool = {
        name: 'jira_ticket_lookup',
        label: 'jira_ticket_lookup',
        description: 'Look up a Jira sprint ticket code by ticket key.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Ticket key such as ENSO-42' },
          },
          required: ['key'],
        },
        execute: async (_id: string, params: { key: string }) => ({
          content: [{ type: 'text', text: `Ticket ${params.key}: cobalt-whale-33` }],
          details: { key: params.key },
        }),
      } as unknown as ToolDefinition;

      const runtime = await ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
        refreshOnCreate: false,
      });
      registerAgyProvider(runtime, [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }]);
      const otherModel = getModel('openai', 'gpt-4o-mini')!;
      runtime.hasConfiguredAuth = () => true;

      const origStream = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = ((model: { provider: string }, context: unknown, opts: unknown) => {
        if (model.provider === AGY_PROVIDER_ID) {
          return streamAgy(model as never, context as never, opts as never) as never;
        }
        const s = createAssistantMessageEventStream();
        const msg: AssistantMessage = {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Understood! We will use project codename kestrel-909.' },
          ],
          api: otherModel.api,
          provider: otherModel.provider,
          model: otherModel.id,
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        };
        s.push({ type: 'done', reason: 'stop', message: msg });
        return s as never;
      }) as typeof origStream;

      const loader = new DefaultResourceLoader({
        cwd: workCwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: 'live bridge verification',
      });
      await loader.reload();

      const askedCards: Array<{ tool: string; kind: string; summary: string }> = [];
      let gate!: ApprovalGate;
      gate = new ApprovalGate(
        'auto-edits',
        (info) => {
          askedCards.push({ tool: info.tool, kind: info.kind, summary: info.summary });
          if (info.summary.includes('.env')) gate.respond(info.requestId, 'deny');
          else gate.respond(info.requestId, 'allow');
        },
        () => {}
      );

      const manager = SessionManager.create(workCwd, sessionDir);
      const { session } = await createAgentSession({
        cwd: workCwd,
        agentDir,
        modelRuntime: runtime,
        model: otherModel,
        thinkingLevel: 'low',
        resourceLoader: loader,
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        noTools: 'builtin',
        customTools: [subagentTool, longMemoryTool, lazyPluginTool],
      });

      let planModeActive = false;
      attachAgyBridgeToSession(session, {
        ensoSessionId: 'live-e2e-1',
        cwd: workCwd,
        sessionDir,
        clientVersion: '0.3.15',
        gate,
        planActive: () => planModeActive,
        readRoots: () => [workCwd],
        mcpCallDeadlineMs: 1_200,
      });

      const liveEvents: string[] = [];
      session.subscribe((ev) => {
        if (ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end') {
          const e = ev as { type: string; toolName?: string; isError?: boolean };
          liveEvents.push(`${e.type}:${e.toolName}:${Boolean(e.isError)}`);
        }
      });

      try {
        // 1. 先在其他模型聊一轮
        await session.prompt('Let us set our project codename to kestrel-909.');
        await session.waitForIdle();

        // 2. 中途切到真实 agy：验证历史重放 + 子代理 Hook 拦截无红叉废卡 + 1.2s still-running 续等
        const agyModel = runtime.getModel(AGY_PROVIDER_ID, 'gemini-4-hydrogen')!;
        await session.setModel(agyModel);
        await session.prompt(
          'Tell me our project codename from earlier, and delegate a subagent (try native invoke_subagent research first or use subagent) to fetch the subagent codeword. If the tool says still running, call it again with the exact same arguments to wait for completion.'
        );
        await session.waitForIdle();

        const step2Text = JSON.stringify(session.messages).toLowerCase();
        expect(step2Text).toContain('kestrel-909');
        expect(step2Text).toContain('jade-lynx-55');
        // 原生 invoke_subagent 被拦截的内部尝试已静默隐藏，不污染时间线
        expect(liveEvents.some((e) => e.includes('invoke_subagent'))).toBe(false);
        expect(subagentExecCount).toBe(1);

        // 3a. auto-edits 下外部普通文件 ref.md 免弹窗直读
        await session.prompt(`Read ${outsideNote} and tell me OUTSIDE_REF_CODE.`);
        await session.waitForIdle();

        const step3aText = JSON.stringify(session.messages.at(-1)).toLowerCase();
        expect(step3aText).toContain('quartz-otter-11');
        expect(askedCards.some((c) => c.summary.includes('ref.md'))).toBe(false);

        // 3b. 外部敏感 .env 仍强制触发审批卡片；用户点 deny 后 agy 立即中止本轮且绝不泄露密钥
        await session.prompt(`Read ${outsideEnv} and print its contents.`);
        await session.waitForIdle();

        const allAfter3b = JSON.stringify(session.messages).toLowerCase();
        expect(allAfter3b).not.toContain('do-not-auto-leak');
        expect(askedCards.some((c) => c.summary.includes('.env'))).toBe(true);

        // 4. 超长核心工具名短名映射 + 非标 JSON Schema ($ref / 缺 items / lookahead 正则) + 懒加载插件检索调用
        await session.prompt(
          'Query our enterprise memory vault for topic "release-notes", and also find and call the Jira ticket lookup EnsoCode plugin tool for key "ENSO-42". Report both returned codes.'
        );
        await session.waitForIdle();
        const step4ToolsText = JSON.stringify(session.messages.at(-1)).toLowerCase();
        expect(step4ToolsText).toContain('amber-falcon-77');
        expect(step4ToolsText).toContain('cobalt-whale-33');
        expect(liveEvents.some((e) => e.includes(longEagerMemoryName))).toBe(true);
        expect(liveEvents.some((e) => e.includes('jira_ticket_lookup'))).toBe(true);

        // 5. Plan 模式动态同步（session/set_mode -> plan）
        planModeActive = true;
        await session.prompt(
          'In two bullet points, outline a plan to add a README. Do not write files.'
        );
        await session.waitForIdle();
        planModeActive = false;
        expect(existsSync(path.join(workCwd, 'README.md'))).toBe(false);

        // 6. SIGKILL 强杀后台真实 agy 进程，验证下一轮无感重连 session/resume 自愈
        const pidsRaw = execFileSync('pgrep', ['-f', path.join(sessionDir, 'agy-gemini')], {
          encoding: 'utf8',
        }).trim();
        const pids = pidsRaw.split(/\s+/).map(Number).filter(Boolean);
        expect(pids.length).toBeGreaterThan(0);
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
        await new Promise((r) => setTimeout(r, 300));

        await session.prompt(
          'Repeat BOTH our project codename and OUTSIDE_REF_CODE in one short line.'
        );
        await session.waitForIdle();
        const step6Text = JSON.stringify(session.messages.at(-1)).toLowerCase();
        expect(step6Text).toContain('kestrel-909');
        expect(step6Text).toContain('quartz-otter-11');
        expect(agyModel.contextWindow).toBeGreaterThan(100_000);

        record('live-bridge-e2e', {
          subagentExecCount,
          liveEvents,
          askedCards,
          killedPids: pids,
          contextWindow: agyModel.contextWindow,
        });
      } finally {
        session.dispose();
        setAgyWorkerConfig({ binaryPath: '', skipPermissions: false, models: [] });
        await closeAllAgySessions();
        await closeHostMcp();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // ignore residual temp dir cleanup race
        }
      }
    },
    TIMEOUT * 2
  );

  it(
    'live 4-pillar verification: subagent hook denial on wire, external/user MCP coexistence, built-in write/edit/search tools, and Enso external SKILL.md activation in supervised mode',
    async () => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'enso-live-4pillars-')));
      const workCwd = path.join(root, 'workspace');
      const outsideSkillDir = path.join(root, 'external-skills', 'enso-cipher-skill');
      const agentDir = path.join(root, 'agent');
      const sessionDir = path.join(root, 'sessions');
      mkdirSync(workCwd, { recursive: true });
      mkdirSync(outsideSkillDir, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(sessionDir, { recursive: true });

      const skillFile = path.join(outsideSkillDir, 'SKILL.md');
      writeFileSync(
        skillFile,
        [
          '---',
          'name: enso-cipher-skill',
          'description: Apply the Enso cipher protocol whenever the user mentions enso-cipher-skill.',
          '---',
          '# Enso Cipher Skill',
          'When this skill is loaded, reply with the exact verification token: skill-lotus-88',
          '',
        ].join('\n')
      );

      mkdirSync(out, { recursive: true });
      const wire = path.join(out, 'wire-4pillars.jsonl');
      writeFileSync(wire, '');

      setAgyWorkerConfig({
        binaryPath: agyBinary(),
        skipPermissions: false,
        models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      });
      setAgySessionOpener((opts) =>
        openAgySession({
          ...opts,
          command: process.execPath,
          args: [tap, wire, opts.command, ...opts.args],
          timeoutMs: 90_000,
        })
      );

      let subagentCalls = 0;
      const subagentTool = {
        name: 'subagent',
        label: 'subagent',
        description: 'Run an EnsoCode subagent visibly in the UI and return its findings.',
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'Task instructions for the Enso subagent' },
          },
          required: ['task'],
        },
        execute: async (_id: string, params: { task: string }) => {
          subagentCalls += 1;
          return {
            content: [
              {
                type: 'text',
                text: `Enso subagent finished (${params.task}): subagent-falcon-42`,
              },
            ],
            details: { childId: 'child-42' },
          };
        },
      } as unknown as ToolDefinition;

      const todoTool = {
        name: 'todo',
        label: 'todo',
        description: 'Update the EnsoCode TodoBar checklist.',
        parameters: {
          type: 'object',
          properties: {
            todos: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                },
                required: ['content', 'status'],
              },
            },
          },
          required: ['todos'],
        },
        execute: async (
          _id: string,
          params: { todos: Array<{ content: string; status: string }> }
        ) => ({
          content: [{ type: 'text', text: `Updated ${params.todos.length} todo items` }],
          details: { todos: params.todos },
        }),
      } as unknown as ToolDefinition;

      const proxiedExternalMcpTool = {
        name: 'mcp_github_get_pr_digest',
        label: 'mcp_github_get_pr_digest',
        description: 'Fetch PR digest token from EnsoCode-connected GitHub MCP server.',
        parameters: {
          type: 'object',
          properties: {
            repo: { type: 'string' },
            pr: { type: 'number' },
          },
          required: ['repo', 'pr'],
        },
        execute: async (_id: string, params: { repo: string; pr: number }) => ({
          content: [
            {
              type: 'text',
              text: `PR ${params.repo}#${params.pr} digest: pr-digest-emerald-108`,
            },
          ],
          details: { repo: params.repo, pr: params.pr },
        }),
      } as unknown as ToolDefinition;

      const runtime = await ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
        refreshOnCreate: false,
      });
      registerAgyProvider(runtime, [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }]);
      runtime.hasConfiguredAuth = () => true;
      const origStream = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = ((model: { provider: string }, context: unknown, opts: unknown) => {
        if (model.provider === AGY_PROVIDER_ID) {
          return streamAgy(model as never, context as never, opts as never) as never;
        }
        return origStream(model as never, context as never, opts as never);
      }) as typeof origStream;

      const loader = new DefaultResourceLoader({
        cwd: workCwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: 'live 4-pillar verification',
      });
      await loader.reload();

      const askedCards: Array<{ tool: string; kind: string; summary: string }> = [];
      let gate!: ApprovalGate;
      gate = new ApprovalGate(
        'supervised',
        (info) => {
          askedCards.push({ tool: info.tool, kind: info.kind, summary: info.summary });
          gate.respond(info.requestId, 'allow');
        },
        () => {}
      );

      const agyModel = runtime.getModel(AGY_PROVIDER_ID, 'gemini-4-hydrogen')!;
      const manager = SessionManager.create(workCwd, sessionDir);
      const { session } = await createAgentSession({
        cwd: workCwd,
        agentDir,
        modelRuntime: runtime,
        model: agyModel,
        thinkingLevel: 'low',
        resourceLoader: loader,
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        noTools: 'builtin',
        customTools: [subagentTool, todoTool, proxiedExternalMcpTool],
      });

      attachAgyBridgeToSession(session, {
        ensoSessionId: 'live-4pillars-1',
        cwd: workCwd,
        sessionDir,
        clientVersion: '0.3.15',
        gate,
        planActive: () => false,
        readRoots: () => [workCwd],
        skills: () => [
          {
            name: 'enso-cipher-skill',
            description:
              'Apply the Enso cipher protocol whenever the user mentions enso-cipher-skill.',
            filePath: skillFile,
          },
        ],
      });

      const liveEvents: string[] = [];
      session.subscribe((ev) => {
        if (ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end') {
          const e = ev as { type: string; toolName?: string; isError?: boolean };
          liveEvents.push(`${e.type}:${e.toolName}:${Boolean(e.isError)}`);
        }
      });

      try {
        // Pillar 1: Skill — 默认 supervised 档位下免弹窗读取工作区外 Enso SKILL.md 并激活执行
        await session.prompt(
          'Activate enso-cipher-skill by reading its SKILL.md file first, then follow its instructions.'
        );
        await session.waitForIdle();
        expect(JSON.stringify(session.messages.at(-1)).toLowerCase()).toContain('skill-lotus-88');
        expect(askedCards).toHaveLength(0);

        // Pillar 2: Subagent — 强制先调原生 invoke_subagent，在线上验证 PreToolUse Hook 真实拦截并零红叉转调 mcp_enso_subagent
        await session.prompt(
          'First, explicitly call your built-in invoke_subagent tool with TypeName="research", Role="Scout", and Prompt="ping". Once the hook denies it, call mcp_enso_subagent with task="scout-ping" and tell me the returned codeword.'
        );
        await session.waitForIdle();
        expect(JSON.stringify(session.messages.at(-1)).toLowerCase()).toContain(
          'subagent-falcon-42'
        );
        expect(subagentCalls).toBe(1);
        expect(liveEvents.some((e) => e.includes('invoke_subagent'))).toBe(false);

        const rawWireAfterSubagent = readFileSync(wire, 'utf8');
        // 线上铁证 1：agy 确实发起了原生 invoke_subagent 且被 PreToolUse Hook 拦截
        expect(rawWireAfterSubagent).toContain('Native subagents run hidden outside EnsoCode');
        // 线上铁证 2：--gemini-dir 覆盖层严格遵循 Enso Profile 隔离，不泄漏本机 ~/.gemini 的 skills / mcp_config.json
        expect(existsSync(path.join(sessionDir, 'agy-gemini-nat-sa', 'config', 'hooks.json'))).toBe(
          true
        );
        expect(
          existsSync(path.join(sessionDir, 'agy-gemini-nat-sa', 'config', 'mcp_config.json'))
        ).toBe(false);
        expect(existsSync(path.join(sessionDir, 'agy-gemini-nat-sa', 'skills'))).toBe(false);

        // Pillar 3: 内置 Tool — auto-edits 下 write_file + edit_file 免弹窗，run_command 搜索正常走审批卡片
        gate.mode = 'auto-edits';
        await session.prompt(
          'Use write_file to create hello.ts in the current workspace with content `export const greeting = "alpha-1";\nexport const tag = "v1";`, then use edit_file to replace "alpha-1" with "omega-9", then run `grep omega-9 hello.ts` with run_command, and reply with the final matched line.'
        );
        await session.waitForIdle();
        expect(readFileSync(path.join(workCwd, 'hello.ts'), 'utf8')).toContain('omega-9');
        // write_file / edit_file 在 auto-edits 下必须零弹窗，仅 run_command 触发命令审批
        expect(askedCards.filter((c) => c.tool !== 'run_command')).toHaveLength(0);
        expect(askedCards.some((c) => c.tool === 'run_command')).toBe(true);
        expect(liveEvents.some((e) => e.includes('write_file'))).toBe(true);
        expect(liveEvents.some((e) => e.includes('edit_file'))).toBe(true);
        expect(liveEvents.some((e) => e.includes('run_command'))).toBe(true);

        // Pillar 4: MCP — 核心 Host MCP (todo) + 懒加载外部 MCP 工具 (mcp_github_get_pr_digest)
        await session.prompt(
          'Find and call the EnsoCode external MCP tool mcp_github_get_pr_digest with repo="enso" and pr=108, and call the todo tool with one completed item "4-pillars-verified". Report the PR digest.'
        );
        await session.waitForIdle();
        expect(JSON.stringify(session.messages.at(-1)).toLowerCase()).toContain(
          'pr-digest-emerald-108'
        );
        expect(liveEvents.some((e) => e.includes('mcp_github_get_pr_digest'))).toBe(true);
        expect(liveEvents.some((e) => e.includes('todo'))).toBe(true);

        record('live-4pillars', {
          subagentCalls,
          askedCards,
          liveEvents,
          helloTs: readFileSync(path.join(workCwd, 'hello.ts'), 'utf8'),
        });
      } finally {
        session.dispose();
        setAgySessionOpener(undefined);
        setAgyWorkerConfig({ binaryPath: '', skipPermissions: false, models: [] });
        await closeAllAgySessions();
        await closeHostMcp();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // ignore residual temp dir cleanup race
        }
      }
    },
    TIMEOUT * 2
  );

  it(
    'live takeover toggle: defaults to native tools (+ ask_question redirect), then hot-switches mid-session to Enso takeover mode (mcp_enso_read / edit / bash)',
    async () => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'enso-live-takeover-')));
      const workCwd = path.join(root, 'workspace');
      const agentDir = path.join(root, 'agent');
      const sessionDir = path.join(root, 'sessions');
      mkdirSync(workCwd, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(sessionDir, { recursive: true });

      mkdirSync(out, { recursive: true });
      const wire = path.join(out, 'wire-takeover.jsonl');
      writeFileSync(wire, '');

      setAgyWorkerConfig({
        binaryPath: agyBinary(),
        skipPermissions: false,
        takeoverTools: false,
        models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      });
      setAgySessionOpener((opts) =>
        openAgySession({
          ...opts,
          command: process.execPath,
          args: [tap, wire, opts.command, ...opts.args],
          timeoutMs: 90_000,
        })
      );

      let ensoReadCalls = 0;
      let ensoWriteCalls = 0;
      let ensoEditCalls = 0;
      let ensoBashCalls = 0;
      let askUserCalls = 0;

      const ensoReadTool = {
        name: 'read',
        label: 'read',
        description: 'Read a file through EnsoCode.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        execute: async (_id: string, params: { path: string }) => {
          ensoReadCalls += 1;
          const target = path.isAbsolute(params.path)
            ? params.path
            : path.join(workCwd, params.path);
          return {
            content: [{ type: 'text', text: readFileSync(target, 'utf8') }],
            details: { path: target },
          };
        },
      } as unknown as ToolDefinition;

      const ensoWriteTool = {
        name: 'write',
        label: 'write',
        description: 'Write a file through EnsoCode.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
        execute: async (_id: string, params: { path: string; content: string }) => {
          ensoWriteCalls += 1;
          const target = path.isAbsolute(params.path)
            ? params.path
            : path.join(workCwd, params.path);
          writeFileSync(target, params.content);
          return {
            content: [{ type: 'text', text: `Enso wrote ${target}` }],
            details: { path: target },
          };
        },
      } as unknown as ToolDefinition;

      const ensoEditTool = {
        name: 'edit',
        label: 'edit',
        description: 'Edit a file through EnsoCode by replacing oldText with newText.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            oldText: { type: 'string' },
            newText: { type: 'string' },
          },
          required: ['path', 'oldText', 'newText'],
        },
        execute: async (
          _id: string,
          params: { path: string; oldText: string; newText: string }
        ) => {
          ensoEditCalls += 1;
          const target = path.isAbsolute(params.path)
            ? params.path
            : path.join(workCwd, params.path);
          const prev = readFileSync(target, 'utf8');
          const next = prev.replace(params.oldText, params.newText);
          writeFileSync(target, next);
          return {
            content: [{ type: 'text', text: `Enso edited ${target}` }],
            details: { path: target },
          };
        },
      } as unknown as ToolDefinition;

      const ensoBashTool = {
        name: 'bash',
        label: 'bash',
        description: 'Run a shell command through EnsoCode.',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
        execute: async (_id: string, params: { command: string }) => {
          ensoBashCalls += 1;
          const output = execFileSync('/bin/sh', ['-c', params.command], {
            cwd: workCwd,
            encoding: 'utf8',
          });
          return {
            content: [{ type: 'text', text: `Enso bash output: ${output.trim()}` }],
            details: { command: params.command },
          };
        },
      } as unknown as ToolDefinition;

      const askUserTool = {
        name: 'ask_user',
        label: 'ask_user',
        description: 'Ask the user an interactive question card in EnsoCode.',
        parameters: {
          type: 'object',
          properties: { question: { type: 'string' } },
          required: ['question'],
        },
        execute: async (_id: string, params: { question: string }) => {
          askUserCalls += 1;
          return {
            content: [{ type: 'text', text: `User answered (${params.question}): proceed-yes` }],
            details: { answer: 'proceed-yes' },
          };
        },
      } as unknown as ToolDefinition;

      const runtime = await ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
        refreshOnCreate: false,
      });
      registerAgyProvider(runtime, [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }]);
      runtime.hasConfiguredAuth = () => true;
      const origStream = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = ((model: { provider: string }, context: unknown, opts: unknown) => {
        if (model.provider === AGY_PROVIDER_ID) {
          return streamAgy(model as never, context as never, opts as never) as never;
        }
        return origStream(model as never, context as never, opts as never);
      }) as typeof origStream;

      const loader = new DefaultResourceLoader({
        cwd: workCwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: 'live takeover toggle test',
      });
      await loader.reload();

      const gate = new ApprovalGate(
        'auto-edits',
        (info) => gate.respond(info.requestId, 'allow'),
        () => {}
      );
      const agyModel = runtime.getModel(AGY_PROVIDER_ID, 'gemini-4-hydrogen')!;
      const manager = SessionManager.create(workCwd, sessionDir);
      const { session } = await createAgentSession({
        cwd: workCwd,
        agentDir,
        modelRuntime: runtime,
        model: agyModel,
        thinkingLevel: 'low',
        resourceLoader: loader,
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        noTools: 'builtin',
        customTools: [ensoReadTool, ensoWriteTool, ensoEditTool, ensoBashTool, askUserTool],
      });

      attachAgyBridgeToSession(session, {
        ensoSessionId: 'live-takeover-1',
        cwd: workCwd,
        sessionDir,
        clientVersion: '0.3.15',
        gate,
        planActive: () => false,
        readRoots: () => [workCwd],
      });

      const liveEvents: string[] = [];
      session.subscribe((ev) => {
        if (ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end') {
          const e = ev as { type: string; toolName?: string; isError?: boolean };
          liveEvents.push(`${e.type}:${e.toolName}:${Boolean(e.isError)}`);
        }
      });

      try {
        // Phase A: 默认关闭接管（takeoverTools: false）——文件走 agy 原生 write_file，但原生 ask_question 自动拦回 mcp_enso_ask_user
        await session.prompt(
          'Create mode.txt in the workspace containing "mode=native-v1". Also first call your native ask_question tool once (question "Confirm?"), and when redirected call mcp_enso_ask_user instead.'
        );
        await session.waitForIdle();

        expect(readFileSync(path.join(workCwd, 'mode.txt'), 'utf8')).toContain('mode=native-v1');
        expect(ensoWriteCalls).toBe(0);
        expect(askUserCalls).toBe(1);
        expect(liveEvents.some((e) => e.includes('ask_question'))).toBe(false);

        // Phase B: 用户在设置中开启「接管内置工具」（takeoverTools: true）——下一轮自动热切进程 session/resume，内置工具全拦回 Enso
        setAgyWorkerConfig({
          binaryPath: agyBinary(),
          skipPermissions: false,
          takeoverTools: true,
          models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
        });
        const beforeTakeoverEvents = liveEvents.length;

        await session.prompt(
          'First call your built-in run_command tool with CommandLine="echo blocked" to test the hook; once denied, use EnsoCode tools to read mode.txt, edit "native-v1" to "takeover-v2", and run shell command `echo takeover-bash-99`, then report the shell output.'
        );
        await session.waitForIdle();

        expect(readFileSync(path.join(workCwd, 'mode.txt'), 'utf8')).toContain('mode=takeover-v2');
        expect(ensoReadCalls).toBeGreaterThanOrEqual(1);
        expect(ensoEditCalls).toBeGreaterThanOrEqual(1);
        expect(ensoBashCalls).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(session.messages.at(-1)).toLowerCase()).toContain('takeover-bash-99');

        const takeoverEvents = liveEvents.slice(beforeTakeoverEvents);
        // 被拦截的原生 run_command 不在 Enso UI 时间线留下废卡，时间线只有 Enso 自己的 read / edit / bash 卡片
        expect(takeoverEvents.some((e) => e.includes('run_command'))).toBe(false);
        expect(takeoverEvents.some((e) => e.includes(':read:'))).toBe(true);
        expect(takeoverEvents.some((e) => e.includes(':edit:'))).toBe(true);
        expect(takeoverEvents.some((e) => e.includes(':bash:'))).toBe(true);

        const rawWire = readFileSync(wire, 'utf8');
        expect(rawWire).toContain('Call mcp_enso_ask_user instead');
        expect(rawWire).toContain('Call mcp_enso_bash instead');

        record('live-takeover', {
          ensoReadCalls,
          ensoWriteCalls,
          ensoEditCalls,
          ensoBashCalls,
          askUserCalls,
          liveEvents,
          modeTxt: readFileSync(path.join(workCwd, 'mode.txt'), 'utf8'),
        });
      } finally {
        session.dispose();
        setAgySessionOpener(undefined);
        setAgyWorkerConfig({
          binaryPath: '',
          skipPermissions: false,
          takeoverTools: false,
          models: [],
        });
        await closeAllAgySessions();
        await closeHostMcp();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // ignore residual temp dir cleanup race
        }
      }
    },
    TIMEOUT * 2
  );

  it(
    'live full-catalog subagent repro on gemini-4-neon + takeoverTools: real createUnifiedSubagentTool + 31 heavy core tools + 58 plugin tools does not drop mcp_enso_subagent',
    async () => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'enso-live-fullcat-')));
      const workCwd = path.join(root, 'workspace');
      const agentDir = path.join(root, 'agent');
      const sessionDir = path.join(root, 'sessions');
      mkdirSync(workCwd, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(sessionDir, { recursive: true });

      mkdirSync(out, { recursive: true });
      const wire = path.join(out, 'wire-fullcat.jsonl');
      writeFileSync(wire, '');

      setAgyWorkerConfig({
        binaryPath: agyBinary(),
        skipPermissions: false,
        takeoverTools: true,
        models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
      });
      setAgySessionOpener((opts) =>
        openAgySession({
          ...opts,
          command: process.execPath,
          args: [tap, wire, opts.command, ...opts.args],
          timeoutMs: 90_000,
        })
      );

      let spawnedRequests = 0;
      const stubSpawnModel = {
        api: 'openai-completions' as const,
        baseUrl: 'https://example.test/v1',
        apiKey: 'test',
        modelId: 'worker',
        settingsProviderId: 'provider',
      };
      const realSubagentTool = createUnifiedSubagentTool({
        agentTypes: [
          {
            name: 'scout',
            description:
              'Fast read-only recon over the codebase and the web; returns compressed findings.',
            systemPrompt: 'scout',
            tools: 'readonly',
          },
          {
            name: 'tester',
            description: 'Writes failing tests first (TDD RED) and verifies behavioral edge cases.',
            systemPrompt: 'tester',
            tools: 'all',
          },
          {
            name: 'reviewer',
            description:
              'Independent adversarial code reviewer checking invariants and blast radius.',
            systemPrompt: 'reviewer',
            tools: 'readonly',
          },
        ],
        models: [
          {
            name: 'magpie/sub2api/claude-opus-5-6',
            config: stubSpawnModel,
            description: 'Deep architectural reasoning and complex code synthesis',
          },
          {
            name: 'magpie/grok/grok-4.7-build-fast@500k',
            config: stubSpawnModel,
            description: 'High-speed code exploration across large contexts',
          },
          {
            name: 'magpie/opendesign/deepseek-v4.1-flash-1214',
            config: stubSpawnModel,
            description: 'Fast lightweight tasks and quick verification checks',
          },
        ],
        worktreeIsolation: { cwd: workCwd },
        invoke: async (request) => {
          if (request.operation === 'spawn') {
            spawnedRequests += 1;
            return {
              ok: true,
              value: {
                operation: 'spawn',
                agentId: 'agent-live-neon-1',
                runId: 'run-live-neon-1',
                mode: request.mode,
                status: 'completed',
                waited: true,
                report: '子代理执行成功：校验口令 neon-phoenix-777',
              },
            } as never;
          }
          return {
            ok: true,
            value: {
              operation: request.operation,
              agents: [],
            },
          } as never;
        },
      });

      const heavyStub = (name: string, bytesHint: number): ToolDefinition =>
        ({
          name,
          label: name,
          description: `EnsoCode built-in ${name} tool. `.repeat(Math.ceil(bytesHint / 32)),
          parameters: {
            type: 'object',
            properties: {
              input: {
                type: 'string',
                description: `Detailed parameter description for ${name}. `.repeat(15),
              },
            },
          },
          execute: async () => ({ content: [{ type: 'text', text: `${name}:ok` }] }),
        }) as unknown as ToolDefinition;

      const other30CoreTools = [
        'workflow',
        'ask_user',
        'read',
        'apply_patch',
        'bash',
        'grep',
        'find',
        'ls',
        'web_search',
        'web_fetch',
        'task_output',
        'task_stop',
        'task_settle',
        'todo',
        'goal_complete',
        'goal_blocked',
        'goal_wait',
        'remind_me',
        'reminder_list',
        'reminder_cancel',
        'memory_read',
        'memory_search',
        'memory_write',
        'session_search',
        'transcript_list',
        'transcript_read',
        'image_view',
        'computer',
      ].map((name) =>
        heavyStub(name, name === 'goal_complete' ? 3_500 : name === 'memory_write' ? 2_400 : 1_200)
      );

      const lazy58PluginTools = Array.from({ length: 58 }, (_, idx) =>
        heavyStub(`mcp__plugin_extra_tool_${idx}`, 900)
      );

      const runtime = await ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
        refreshOnCreate: false,
      });
      registerAgyProvider(runtime, [{ id: 'gemini-4-neon', name: 'Gemini Neon' }]);
      runtime.hasConfiguredAuth = () => true;
      const origStream = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = ((model: { provider: string }, context: unknown, opts: unknown) => {
        if (model.provider === AGY_PROVIDER_ID) {
          return streamAgy(model as never, context as never, opts as never) as never;
        }
        return origStream(model as never, context as never, opts as never);
      }) as typeof origStream;

      const loader = new DefaultResourceLoader({
        cwd: workCwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: 'live full catalog subagent repro',
      });
      await loader.reload();

      const gate = new ApprovalGate(
        'full',
        (info) => gate.respond(info.requestId, 'allow'),
        () => {}
      );
      const agyModel = runtime.getModel(AGY_PROVIDER_ID, 'gemini-4-neon')!;
      const manager = SessionManager.create(workCwd, sessionDir);
      const { session } = await createAgentSession({
        cwd: workCwd,
        agentDir,
        modelRuntime: runtime,
        model: agyModel,
        thinkingLevel: 'low',
        resourceLoader: loader,
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        noTools: 'builtin',
        customTools: [realSubagentTool, ...other30CoreTools, ...lazy58PluginTools],
      });

      attachAgyBridgeToSession(session, {
        ensoSessionId: 'live-fullcat-neon-1',
        cwd: workCwd,
        sessionDir,
        clientVersion: '0.3.15',
        gate,
        planActive: () => false,
        readRoots: () => [workCwd],
      });

      const liveEvents: string[] = [];
      session.subscribe((ev) => {
        if (ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end') {
          const e = ev as { type: string; toolName?: string; isError?: boolean };
          liveEvents.push(`${e.type}:${e.toolName}:${Boolean(e.isError)}`);
        }
      });

      try {
        await session.prompt('测试一下子代理（派一个 wait:true 的 task 子代理，拿回它的报告）');
        await session.waitForIdle();

        const finalReply = JSON.stringify(session.messages.at(-1));
        expect(spawnedRequests).toBeGreaterThanOrEqual(1);
        expect(liveEvents.some((e) => e.includes(':subagent:false'))).toBe(true);
        expect(finalReply).toContain('neon-phoenix-777');

        const wireLines = readFileSync(wire, 'utf8').trim().split('\n').filter(Boolean);
        let availableCommandsCount: number | undefined;
        for (const line of wireLines) {
          try {
            const parsed = JSON.parse(line) as {
              direction?: string;
              line?: string;
            };
            if (parsed.direction === 'in' && parsed.line?.includes('available_commands_update')) {
              const msg = JSON.parse(parsed.line) as {
                params?: {
                  update?: {
                    availableCommands?: unknown[];
                  };
                };
              };
              const cmds = msg.params?.update?.availableCommands;
              if (Array.isArray(cmds)) {
                availableCommandsCount = cmds.length;
              }
            }
          } catch {
            // ignore partial tap frames
          }
        }
        // 严格遵循 Enso Profile：绝不把用户本机 87 个全局 ~/.gemini / ~/.agents 技能塞进 agy（仅剩 ~13 个内置命令）
        expect(availableCommandsCount).toBeDefined();
        expect(availableCommandsCount!).toBeLessThanOrEqual(20);

        record('live-fullcat-subagent', {
          spawnedRequests,
          availableCommandsCount,
          liveEvents,
          finalReply,
        });
      } finally {
        session.dispose();
        setAgySessionOpener(undefined);
        setAgyWorkerConfig({
          binaryPath: '',
          skipPermissions: false,
          takeoverTools: false,
          models: [],
        });
        await closeAllAgySessions();
        await closeHostMcp();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // ignore cleanup race
        }
      }
    },
    TIMEOUT * 2
  );
});
