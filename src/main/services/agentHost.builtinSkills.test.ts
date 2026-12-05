import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ENSO_CONFIG_SKILL_ID } from '@shared/builtinSkills';
import type { AgentCommand } from '@shared/types/agent';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
const env = vi.hoisted(() => ({
  userData: '',
  posted: [] as unknown[],
  children: [] as Array<{ emit(event: string, ...args: unknown[]): void }>,
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData,
    getAppPath: () => env.userData,
    isPackaged: false,
    getVersion: () => '0.0.0',
    on: () => {},
  },
  notification: { isSupported: () => false },
  clipboard: { writeText: () => {} },
  shell: { openExternal: () => Promise.resolve() },
  utilityProcess: {
    fork: () => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const child = {
        postMessage: (message: unknown) => env.posted.push(message),
        once: (event: string, handler: (...args: unknown[]) => void) =>
          handlers.set(event, handler),
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        kill: () => {},
        emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
      };
      env.children.push(child);
      return child;
    },
  },
}));

const state: Record<string, unknown> = {};
vi.mock('../ipc/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/settings')>()),
  readSettings: () => ({ 'enso-settings': { version: 1, state } }),
}));

import {
  configuredAgentTypes,
  resolveAgentTypeSpawnConfig,
  resolveModelSelection,
  setMemberAgentTypeSource,
  spawnSession,
  startAgentWorker,
} from './agentHost';
import { botToAgentType } from './bots/botAgentType';

env.userData = mkdtempSync(path.join(tmpdir(), 'enso-agenthost-builtin-skills-'));
const builtinDir = path.join(env.userData, 'builtin-skills', 'enso-config');
const CUSTOM_TYPE_ID = '77777777-7777-4777-8777-777777777777';
const BOT_ID = '88888888-8888-4888-8888-888888888888';

function resetState(extra: Record<string, unknown> = {}): void {
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, {
    providers: [
      {
        id: 'p',
        name: 'P',
        api: 'openai-completions',
        baseUrl: 'https://example.test/v1',
        apiKey: 'fixture',
        enabled: true,
        models: [{ id: 'm' }],
      },
    ],
    skills: [
      {
        id: 'skill-a',
        name: 'A',
        description: 'd',
        path: '/skills/a',
        source: 'local',
        enabled: true,
      },
    ],
    presets: [{ id: 'preset-j', name: 'J', skillIds: ['skill-a'], mcpServerIds: [] }],
    agentTypes: [
      {
        id: CUSTOM_TYPE_ID,
        name: 'deep-scout',
        description: 'Deep scout',
        systemPrompt: 'Be thorough.',
        tools: 'all',
        skillIds: ['skill-a'],
      },
    ],
    ...extra,
  });
}

function spawnParent(
  request: { presetId?: string } = {},
  options?: Parameters<typeof spawnSession>[5]
): Extract<AgentCommand, { type: 'spawn-parent' }> {
  env.posted.length = 0;
  const sessionId = `s-${randomUUID()}`;
  const result = spawnSession(
    { sessionId, generation: randomUUID() },
    { sessionId, providerId: 'p', modelId: 'm', cwd: '/workspace', ...request },
    new Set(),
    undefined,
    undefined,
    options
  );
  expect(result.ok).toBe(true);
  return env.posted.find((entry) => (entry as AgentCommand).type === 'spawn-parent') as Extract<
    AgentCommand,
    { type: 'spawn-parent' }
  >;
}

function typedSkillPaths(typeKey: `builtin:${string}` | `custom:${string}` | `bot:${string}`) {
  const parent = resolveModelSelection('p', 'm', new Set());
  if (!parent.ok) throw new Error(parent.error);
  const resolved = resolveAgentTypeSpawnConfig(typeKey, parent.selection, new Set());
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.config.skillPaths;
}

startAgentWorker({ eager: true });
env.children[0]?.emit('spawn');

afterAll(() => {
  rmSync(env.userData, { recursive: true, force: true });
});

describe('会话挂载内置 skill', () => {
  beforeEach(() => resetState());

  it('自定义预设与默认预设一样挂上生效中的内置 skill', () => {
    expect(spawnParent({ presetId: 'preset-j' }).skillPaths).toEqual(['/skills/a', builtinDir]);
    expect(spawnParent().skillPaths).toEqual(['/skills/a', builtinDir]);
  });

  it('停用开关对所有预设生效，预设里显式写了内置 id 也不挂', () => {
    resetState({
      disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID],
      presets: [
        {
          id: 'preset-j',
          name: 'J',
          skillIds: ['skill-a', ENSO_CONFIG_SKILL_ID],
          mcpServerIds: [],
        },
      ],
    });
    expect(spawnParent({ presetId: 'preset-j' }).skillPaths).toEqual(['/skills/a']);
    expect(spawnParent().skillPaths).toEqual(['/skills/a']);
  });

  it('预设里显式写了内置 id 时只挂一次', () => {
    resetState({
      presets: [
        {
          id: 'preset-j',
          name: 'J',
          skillIds: [ENSO_CONFIG_SKILL_ID, 'skill-a'],
          mcpServerIds: [],
        },
      ],
    });
    expect(spawnParent({ presetId: 'preset-j' }).skillPaths).toEqual(['/skills/a', builtinDir]);
  });

  it('同名用户 skill 覆盖内置版本，自定义预设没勾它时两者都不挂', () => {
    resetState({
      skills: [
        {
          id: 'skill-a',
          name: 'A',
          description: 'd',
          path: '/skills/a',
          source: 'local',
          enabled: true,
        },
        {
          id: 'skill-u',
          name: 'Enso-Config',
          description: 'd',
          path: '/skills/user-enso-config',
          source: 'local',
          enabled: true,
        },
      ],
    });
    expect(spawnParent({ presetId: 'preset-j' }).skillPaths).toEqual(['/skills/a']);
  });

  it('Bot 会话仍只挂成员档案勾选的 skill', () => {
    const command = spawnParent(
      {},
      {
        bot: {
          systemPrompt: 'BOT',
          instruction: { path: '/bots/b/BOT_MODE.md', content: '' },
          skillIds: ['skill-a'],
          mcpServerIds: [],
        },
      }
    );
    expect(command.skillPaths).toEqual(['/skills/a']);
  });
});

describe('指定类型子代理挂载内置 skill', () => {
  beforeEach(() => resetState());

  it('内置与自定义类型都挂上生效中的内置 skill，显式 skill 在前', () => {
    expect(typedSkillPaths('builtin:worker')).toEqual([builtinDir]);
    expect(typedSkillPaths(`custom:${CUSTOM_TYPE_ID}`)).toEqual(['/skills/a', builtinDir]);

    const workerTypes = configuredAgentTypes(new Set());
    expect(workerTypes.find((entry) => entry.name === 'worker')?.skillPaths).toEqual([builtinDir]);
    expect(workerTypes.find((entry) => entry.name === 'deep-scout')?.skillPaths).toEqual([
      '/skills/a',
      builtinDir,
    ]);
  });

  it('停用后类型子代理也不挂', () => {
    resetState({ disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID] });
    expect(typedSkillPaths('builtin:worker')).toEqual([]);
    expect(typedSkillPaths(`custom:${CUSTOM_TYPE_ID}`)).toEqual(['/skills/a']);
    const workerTypes = configuredAgentTypes(new Set());
    expect(workerTypes.find((entry) => entry.name === 'worker')?.skillPaths).toBeUndefined();
  });

  it('Bot 成员类型与 Bot 会话同口径，只挂勾选的 skill', () => {
    setMemberAgentTypeSource(() => [
      botToAgentType(
        {
          id: BOT_ID,
          name: 'Alice',
          title: 'Reviewer',
          scope: 'Reviews code',
          avatar: { color: '#888' },
          approvalMode: 'full',
          tools: 'readonly',
          skillIds: ['skill-a'],
          mcpServerIds: [],
          delegation: { canDelegateTo: 'any', acceptFrom: 'any' },
          memory: { enabled: true },
          createdAt: 1,
          updatedAt: 1,
          version: 1,
        },
        'Be strict.'
      ),
    ]);
    try {
      expect(typedSkillPaths(`bot:${BOT_ID}`)).toEqual(['/skills/a']);
      expect(
        configuredAgentTypes(new Set()).find((entry) => entry.name === `bot:${BOT_ID}`)?.skillPaths
      ).toEqual(['/skills/a']);
    } finally {
      setMemberAgentTypeSource(() => []);
    }
  });
});
