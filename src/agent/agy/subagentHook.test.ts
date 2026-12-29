import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ENSO_SUBAGENT_HOOK_NAME, ensureAgyGeminiOverlay } from './subagentHook';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ensureAgyGeminiOverlay and subagent PreToolUse hook', () => {
  it('always creates a clean profile-isolated overlay when baseDir is provided, and returns undefined when baseDir is empty', () => {
    expect(
      ensureAgyGeminiOverlay({
        baseDir: '',
        hasSubagent: false,
        hasWorkflow: false,
      })
    ).toBeUndefined();
    const baseDir = makeTempDir('agy-overlay-off-');
    const overlay = ensureAgyGeminiOverlay({
      baseDir,
      hasSubagent: false,
      hasWorkflow: false,
    });
    expect(overlay).toBeDefined();
    expect(readFileSync(path.join(overlay!, 'config', 'hooks.json'), 'utf8').trim()).toBe('{}');
  });

  it('links auth/session store while isolating out global ~/.gemini skills, plugins, MCPs and foreign hooks', () => {
    const homeDir = makeTempDir('agy-fake-home-');
    const baseDir = makeTempDir('agy-overlay-base-');
    const realGemini = path.join(homeDir, '.gemini');
    const realCli = path.join(realGemini, 'antigravity-cli');
    const realConfig = path.join(realGemini, 'config');
    const realSkills = path.join(realConfig, 'skills', 'demo-skill');
    mkdirSync(realCli, { recursive: true });
    mkdirSync(realSkills, { recursive: true });
    writeFileSync(path.join(realCli, 'settings.json'), '{"theme":"dark"}\n');
    writeFileSync(path.join(realSkills, 'SKILL.md'), '# Demo\n');
    writeFileSync(
      path.join(realConfig, 'hooks.json'),
      JSON.stringify({
        'user-custom-lint': {
          PostToolUse: [{ matcher: 'edit_file', hooks: [{ command: 'echo ok' }] }],
        },
      })
    );

    const overlayDir = ensureAgyGeminiOverlay({
      baseDir,
      homeDir,
      hasSubagent: true,
      hasWorkflow: true,
    });
    expect(overlayDir).toBeDefined();

    // 验证 antigravity-cli 软链保持原样可读（登录与会话库不丢），同时全局 skills / 外部 hooks 被干净隔离（严格跟 Enso Profile 走）
    expect(lstatSync(path.join(overlayDir!, 'antigravity-cli')).isSymbolicLink()).toBe(true);
    expect(
      readFileSync(path.join(overlayDir!, 'antigravity-cli', 'settings.json'), 'utf8')
    ).toContain('"dark"');
    expect(existsSync(path.join(overlayDir!, 'config', 'skills'))).toBe(false);

    const rawUserHooks = JSON.parse(
      readFileSync(path.join(realConfig, 'hooks.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(rawUserHooks).not.toHaveProperty(ENSO_SUBAGENT_HOOK_NAME);

    const mergedHooks = JSON.parse(
      readFileSync(path.join(overlayDir!, 'config', 'hooks.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(mergedHooks).not.toHaveProperty('user-custom-lint');
    expect(mergedHooks).toHaveProperty(ENSO_SUBAGENT_HOOK_NAME);

    if (process.platform === 'win32') return;

    const configDir = path.join(overlayDir!, 'config');
    const runHook = (input: unknown) => {
      const res = spawnSync('/bin/sh', ['-c', './enso-subagent-hook.sh'], {
        cwd: configDir,
        input: typeof input === 'string' ? input : JSON.stringify(input),
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout) as { decision: string; reason?: string };
    };

    // 常规原生子代理（research / self / poteto-agent / define_subagent / swarm / run_workflow）一律拦截重定向
    for (const blocked of [
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'find x' } } },
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'fix y' } } },
      { toolCall: { name: 'define_subagent', args: { Name: 'helper' } } },
      { toolCall: { name: 'manage_subagents', args: { Action: 'list' } } },
      { toolCall: { name: 'send_message', args: { Recipient: 'abc', Message: 'hi' } } },
      { toolCall: { name: 'swarm', args: { action: 'status' } } },
    ]) {
      const verdict = runHook(blocked);
      expect(verdict.decision).toBe('deny');
      expect(verdict.reason).toContain('mcp_enso_subagent');
    }

    const wfVerdict = runHook({ toolCall: { name: 'run_workflow', args: { Script: 'pass' } } });
    expect(wfVerdict.decision).toBe('deny');
    expect(wfVerdict.reason).toContain('mcp_enso_workflow');

    // agy 独有的生图与内置浏览器子代理，以及普通编码工具在默认模式下放行
    for (const allowed of [
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } },
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser' } } },
      { toolCall: { name: 'read_file', args: { Path: '/etc/hosts' } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } },
      '{malformed-json',
    ]) {
      expect(runHook(allowed)).toEqual({ decision: 'allow' });
    }
  });

  it('strips desktop gateway.enabled in overlay config.json, intercepts ask_question, and enforces takeover mode with spilled output.txt backdoor', () => {
    const homeDir = makeTempDir('agy-fake-home-tk-');
    const baseDir = makeTempDir('agy-overlay-tk-');
    const realGemini = path.join(homeDir, '.gemini');
    const realCli = path.join(realGemini, 'antigravity-cli');
    const realConfig = path.join(realGemini, 'config');
    const convId = 'conv-123';
    const spilledDir = path.join(realCli, 'brain', convId, '.system_generated', 'steps', '42');
    mkdirSync(spilledDir, { recursive: true });
    mkdirSync(realConfig, { recursive: true });
    const spilledFile = path.join(spilledDir, 'output.txt');
    writeFileSync(spilledFile, 'large spilled tool output\n');
    writeFileSync(
      path.join(realConfig, 'config.json'),
      JSON.stringify({
        gateway: { enabled: true, url: 'http://127.0.0.1:9999' },
        models: ['gw-only'],
        editor: 'vim',
      })
    );

    const overlayDir = ensureAgyGeminiOverlay({
      baseDir,
      homeDir,
      hasSubagent: true,
      hasWorkflow: false,
      hasAskUser: true,
      takeoverTools: true,
      hasWebSearch: true,
    });
    expect(overlayDir).toBeDefined();

    // gateway-free：不软链桌面端带 gateway 的 config.json，且未改动用户原始 config.json
    expect(existsSync(path.join(overlayDir!, 'config', 'config.json'))).toBe(false);
    const origCfg = JSON.parse(
      readFileSync(path.join(realConfig, 'config.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(origCfg).toHaveProperty('gateway');

    if (process.platform === 'win32') return;

    const configDir = path.join(overlayDir!, 'config');
    const runHook = (input: unknown) => {
      const res = spawnSync('/bin/sh', ['-c', './enso-subagent-hook.sh'], {
        cwd: configDir,
        input: JSON.stringify(input),
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout) as { decision: string; reason?: string };
    };

    // 接管模式下拦截内置编码/命令/搜索/提问工具，并指向对应的 mcp_enso_* 工具
    expect(runHook({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } })).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('mcp_enso_bash'),
    });
    expect(runHook({ toolCall: { name: 'read_file', args: { Path: '/work/a.ts' } } })).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('mcp_enso_read'),
    });
    expect(runHook({ toolCall: { name: 'edit_file', args: { Path: '/work/a.ts' } } })).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('mcp_enso_edit'),
    });
    expect(runHook({ toolCall: { name: 'write_file', args: { Path: '/work/a.ts' } } })).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('mcp_enso_write'),
    });
    expect(runHook({ toolCall: { name: 'ask_question', args: { questions: [] } } })).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('mcp_enso_ask_user'),
    });
    expect(runHook({ toolCall: { name: 'search_web', args: { query: 'hi' } } })).toEqual({
      decision: 'deny',
      reason: expect.stringContaining('mcp_enso_web_search'),
    });

    // 放行 mcp_enso_*、其他 MCP 工具、本会话自己的 spilled output.txt 直读后门（拒绝跨会话读取）
    expect(runHook({ toolCall: { name: 'mcp_enso_bash', args: { command: 'ls' } } })).toEqual({
      decision: 'allow',
    });
    expect(
      runHook({
        conversationId: convId,
        toolCall: { name: 'read_file', args: { Path: spilledFile, StartLine: 1, EndLine: 50 } },
      })
    ).toEqual({ decision: 'allow' });
    expect(
      runHook({
        conversationId: 'other-conv-id',
        toolCall: { name: 'read_file', args: { Path: spilledFile } },
      }).decision
    ).toBe('deny');
  });
});
