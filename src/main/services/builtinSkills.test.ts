import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { app } from '@platform';
import { ENSO_CONFIG_SKILL_ID, ENSO_PLUGIN_SKILL_ID } from '@shared/builtinSkills';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_USAGE } from '../../server/pluginCli';
import {
  enabledBuiltinSkillPaths,
  ensoCliCommand,
  materializeBuiltinSkill,
  resolveBuiltinSkillEntry,
  visibleBuiltinSkillEntries,
} from './builtinSkills';
import { startConfigCli } from './configCli/server';

const execFileAsync = promisify(execFile);

describe('builtinSkills service', () => {
  const dirs: string[] = [];

  function makeTempUserData(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-builtin-skill-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('materializes enso-config SKILL.md and bundled CLI script idempotently', () => {
    const userData = makeTempUserData();
    const skillDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData);
    expect(skillDir).toBe(path.join(userData, 'builtin-skills', 'enso-config'));

    const skillFile = path.join(skillDir!, 'SKILL.md');
    const scriptFile = path.join(skillDir!, 'scripts', 'enso-cli.mjs');
    expect(existsSync(skillFile)).toBe(true);
    expect(existsSync(scriptFile)).toBe(true);

    const content = readFileSync(skillFile, 'utf8');
    expect(content).toContain('name: enso-config');
    expect(content).toContain(JSON.stringify(scriptFile));
    expect(content).toContain(
      `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)}`
    );
    expect(content).not.toContain('node "');

    const firstMtime = statSync(skillFile).mtimeMs;
    const secondDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData);
    expect(secondDir).toBe(skillDir);
    expect(statSync(skillFile).mtimeMs).toBe(firstMtime);
  });

  it('loads enso-plugin beside enso-config, and drops it when disabled or overridden', () => {
    const userData = makeTempUserData();
    const appRoot = makeTempUserData();
    const bundle = path.join(appRoot, 'out', 'plugin-author', 'plugin-author.mjs');
    const types = path.join(appRoot, 'out', 'plugin-author', 'types', 'enso-plugin.d.ts');
    mkdirSync(path.dirname(types), { recursive: true });
    const scriptBody = 'export {}\n';
    const typesBody = 'export {}\n';
    writeFileSync(bundle, scriptBody);
    writeFileSync(types, typesBody);

    const mutableApp = app as { getAppPath: () => string };
    const previous = mutableApp.getAppPath;
    mutableApp.getAppPath = () => appRoot;
    try {
      const configDir = path.join(userData, 'builtin-skills', 'enso-config');
      const pluginDir = path.join(userData, 'builtin-skills', 'enso-plugin');
      expect(enabledBuiltinSkillPaths({}, undefined, userData)).toEqual([configDir, pluginDir]);

      const content = readFileSync(path.join(pluginDir, 'SKILL.md'), 'utf8');
      expect(content.startsWith('---\nname: enso-plugin\n')).toBe(true);
      const scriptFile = path.join(pluginDir, 'plugin-author.mjs');
      expect(content).toContain(
        `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)}`
      );
      expect(content).not.toContain('{{CLI}}');
      expect(readFileSync(scriptFile, 'utf8')).toBe(scriptBody);
      expect(readFileSync(path.join(pluginDir, 'types', 'enso-plugin.d.ts'), 'utf8')).toBe(
        typesBody
      );

      const actions = new Set(
        PLUGIN_USAGE.split('\n').flatMap((line) =>
          /^ {2}\S/.test(line) ? line.split(' / ').map((part) => part.trim().split(' ')[0]) : []
        )
      );
      const mentions = [...content.matchAll(/plugin-author\.mjs" plugin ([a-z-]+)([^\n`]*)/g)];
      expect(mentions.length).toBeGreaterThan(3);
      for (const [, action, rest] of mentions) {
        expect(actions, action).toContain(action);
        for (const flag of rest?.match(/--[a-z-]+/g) ?? []) expect(PLUGIN_USAGE).toContain(flag);
      }

      expect(
        enabledBuiltinSkillPaths(
          { disabledBuiltinSkills: [ENSO_PLUGIN_SKILL_ID] },
          undefined,
          userData
        )
      ).toEqual([configDir]);
      expect(
        enabledBuiltinSkillPaths(
          { skills: [{ id: 'u1', name: 'Enso-Plugin', path: '/tmp/custom' }] },
          undefined,
          userData
        )
      ).toEqual([configDir]);
    } finally {
      mutableApp.getAppPath = previous;
    }
  });

  it('materializes the whole enso-plugin skill when the packaged app root ships no types file', () => {
    // electron-builder 默认把 **/*.d.ts 排除在 asar 外（app-builder-lib fileMatcher 的 excludedExts），
    // 安装版 appRoot 下根本读不到 out/plugin-author/types/enso-plugin.d.ts；技能仍须完整物化。
    const userData = makeTempUserData();
    const appRoot = makeTempUserData();
    const bundle = path.join(appRoot, 'out', 'plugin-author', 'plugin-author.mjs');
    mkdirSync(path.dirname(bundle), { recursive: true });
    writeFileSync(bundle, 'export {}\n');

    const mutableApp = app as { getAppPath: () => string };
    const previous = mutableApp.getAppPath;
    mutableApp.getAppPath = () => appRoot;
    try {
      const pluginDir = materializeBuiltinSkill(ENSO_PLUGIN_SKILL_ID, userData);
      expect(pluginDir).toBe(path.join(userData, 'builtin-skills', 'enso-plugin'));
      expect(existsSync(path.join(appRoot, 'out', 'plugin-author', 'types'))).toBe(false);

      const typesFile = path.join(pluginDir!, 'types', 'enso-plugin.d.ts');
      const repoTypes = fileURLToPath(new URL('../../../types/enso-plugin.d.ts', import.meta.url));
      expect(readFileSync(typesFile, 'utf8')).toBe(readFileSync(repoTypes, 'utf8'));
    } finally {
      mutableApp.getAppPath = previous;
    }
  });

  it('names the missing bundled file when it gives up on enso-plugin', () => {
    const userData = makeTempUserData();
    const appRoot = makeTempUserData();
    const mutableApp = app as { getAppPath: () => string };
    const previous = mutableApp.getAppPath;
    mutableApp.getAppPath = () => appRoot;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(materializeBuiltinSkill(ENSO_PLUGIN_SKILL_ID, userData)).toBeNull();
      const logged = warn.mock.calls
        .flat()
        .map((part) => String(part))
        .join(' ');
      expect(logged).toContain(ENSO_PLUGIN_SKILL_ID);
      expect(logged).toContain(path.join('out', 'plugin-author', 'plugin-author.mjs'));
    } finally {
      mutableApp.getAppPath = previous;
      warn.mockRestore();
    }
  });

  it('respects disabledBuiltinSkills, user overrides, and picked ids', () => {
    const userData = makeTempUserData();
    const expectedDir = path.join(userData, 'builtin-skills', 'enso-config');

    expect(enabledBuiltinSkillPaths({}, undefined, userData)).toEqual([expectedDir]);
    expect(
      enabledBuiltinSkillPaths(
        { disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID] },
        undefined,
        userData
      )
    ).toEqual([]);
    expect(
      enabledBuiltinSkillPaths(
        { skills: [{ id: 'u1', name: 'enso-config', path: '/tmp/custom' }] },
        undefined,
        userData
      )
    ).toEqual([]);

    // 按勾选圈定（Bot）时只挂勾选的内置 skill，不看全局停用开关
    expect(
      enabledBuiltinSkillPaths(
        { disabledBuiltinSkills: [ENSO_CONFIG_SKILL_ID] },
        [ENSO_CONFIG_SKILL_ID],
        userData
      )
    ).toEqual([expectedDir]);
    expect(enabledBuiltinSkillPaths({}, [], userData)).toEqual([]);

    expect(resolveBuiltinSkillEntry(ENSO_CONFIG_SKILL_ID, userData)?.path).toBe(expectedDir);
    expect(visibleBuiltinSkillEntries(['enso-config'], userData)).toEqual([]);
  });

  it('runs the materialized CLI script against its owning userData instance without --data-dir', async () => {
    const userData = makeTempUserData();
    const skillDir = materializeBuiltinSkill(ENSO_CONFIG_SKILL_ID, userData)!;
    const scriptFile = path.join(skillDir, 'scripts', 'enso-cli.mjs');

    const state: Record<string, unknown> = { theme: 'light', disabledBuiltinSkills: [] };
    const cli = await startConfigCli(userData, {
      fields: ['theme', 'disabledBuiltinSkills'],
      readState: () => state,
      patch: (field, value) => {
        state[field] = value;
        return { ok: true };
      },
      reload: () => true,
      applyProxy: async () => ({ ok: true }),
    });

    try {
      const env = { ...process.env };
      delete env.ENSO_USER_DATA_DIR;

      const getRes = await execFileAsync(process.execPath, [scriptFile, 'config', 'get', 'theme'], {
        env,
      });
      expect(JSON.parse(getRes.stdout)).toEqual({ ok: true, key: 'theme', value: 'light' });

      const setRes = await execFileAsync(
        process.execPath,
        [scriptFile, 'config', 'set', 'theme', 'dark'],
        { env }
      );
      expect(JSON.parse(setRes.stdout)).toEqual({ ok: true });
      expect(state.theme).toBe('dark');
    } finally {
      cli.close();
    }
  });

  it('uses enso only when the PATH link is this package shim', () => {
    const root = makeTempUserData();
    const shim = path.join(root, 'shim');
    const link = path.join(root, 'link');
    const elsewhere = path.join(root, 'elsewhere');
    const script = path.join(root, 'enso-cli.mjs');
    const execPath = path.join(root, 'EnsoCode');
    writeFileSync(shim, '#!/bin/sh\n');
    writeFileSync(elsewhere, '#!/bin/sh\n');
    const env = { link, shim, execPath };
    const fallback = `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(execPath)} ${JSON.stringify(script)}`;

    symlinkSync(shim, link);
    expect(ensoCliCommand(script, env)).toBe('enso');

    rmSync(link);
    expect(ensoCliCommand(script, env)).toBe(fallback);

    writeFileSync(link, 'regular');
    expect(ensoCliCommand(script, env)).toBe(fallback);

    rmSync(link);
    symlinkSync(elsewhere, link);
    expect(ensoCliCommand(script, env)).toBe(fallback);
  });

  it('runs config help through the fallback command line without node on PATH', () => {
    const script = fileURLToPath(new URL('../../../scripts/enso-cli.mjs', import.meta.url));
    const command = ensoCliCommand(script, {
      link: path.join(makeTempUserData(), 'missing-enso-link'),
      shim: '/tmp/resources/bin/enso',
      execPath: process.execPath,
    });
    const result = spawnSync('bash', ['-c', `${command} config help`], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('enso config get');
  });
});
