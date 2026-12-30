import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DefaultResourceLoader, type InlineExtension } from '@earendil-works/pi-coding-agent';
import { writeSkillConfigFile } from '@shared/skillConfigPath';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { skillChainExtension } from './skillChainExtension';
import {
  createSkillConfigOverride,
  removeSkillOverlaySessionDir,
  skillOverlaySessionDir,
} from './skillConfigOverlay';
import { createSkillReadTool } from './tools/skills';

type InputHandler = (event: { text: string }) => unknown;

function handlerOf(extension: InlineExtension): InputHandler {
  let handler: InputHandler | undefined;
  const factory = typeof extension === 'function' ? extension : extension.factory;
  factory({
    on: vi.fn((event: string, value: InputHandler) => {
      if (event === 'input') handler = value;
    }),
  } as never);
  if (!handler) throw new Error('input handler not registered');
  return handler;
}

let tmp: string;
let dataDir: string;
let skillsRoot: string;
let skillDir: string;
let overlayDir: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'enso-skill-overlay-'));
  dataDir = path.join(tmp, 'agent');
  skillsRoot = path.join(tmp, 'skills');
  skillDir = path.join(skillsRoot, 'review');
  overlayDir = skillOverlaySessionDir(dataDir, 'session-1');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: review\ndescription: review skill\n---\n\nBODY review\n'
  );
  writeFileSync(path.join(skillDir, 'references.md'), 'ref');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function loadSkills() {
  const loader = new DefaultResourceLoader({
    cwd: tmp,
    agentDir: path.join(tmp, 'agent-dir'),
    noExtensions: true,
    noSkills: false,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalSkillPaths: [skillsRoot],
    skillsOverride: createSkillConfigOverride({ dataDir, overlayDir }),
  });
  await loader.reload();
  return loader;
}

describe('skillConfigOverlay', () => {
  it('把配置插在 frontmatter 之后、正文之前，保留原 baseDir 且不改原文件', async () => {
    writeSkillConfigFile(dataDir, skillDir, 'Use the release checklist.');
    const loader = await loadSkills();
    const skill = loader.getSkills().skills.find((item) => item.name === 'review');
    expect(skill).toBeDefined();
    expect(skill!.baseDir).toBe(skillDir);
    expect(skill!.filePath).not.toBe(path.join(skillDir, 'SKILL.md'));
    expect(skill!.filePath.startsWith(overlayDir)).toBe(true);
    expect(path.basename(skill!.filePath)).toBe('SKILL.md');

    const text = readFileSync(skill!.filePath, 'utf8');
    expect(text.startsWith('---\nname: review\ndescription: review skill\n---\n')).toBe(true);
    const configIndex = text.indexOf('<skill-config>');
    const bodyIndex = text.indexOf('BODY review');
    expect(configIndex).toBeGreaterThan(text.indexOf('---\n\n'));
    expect(bodyIndex).toBeGreaterThan(configIndex);
    expect(text).toContain('Use the release checklist.');
    expect(text).toContain(`References are relative to ${skillDir}.`);
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(
      '---\nname: review\ndescription: review skill\n---\n\nBODY review\n'
    );
    if (process.platform !== 'win32') {
      expect(statSync(skill!.filePath).mode & 0o777).toBe(0o600);
    }
  });

  it('没有配置时保留原 filePath', async () => {
    const loader = await loadSkills();
    const skill = loader.getSkills().skills.find((item) => item.name === 'review');
    expect(skill!.filePath).toBe(path.join(skillDir, 'SKILL.md'));
  });

  it('skillChainExtension 与 skill_read 都读到带配置的正文，并保留原相对路径基准', async () => {
    writeSkillConfigFile(dataDir, skillDir, 'CONFIG-ONE');
    const loader = await loadSkills();
    const handler = handlerOf(skillChainExtension(() => loader.getSkills().skills));
    const result = handler({ text: '/skill:review 做事' }) as { action: string; text: string };
    expect(result.action).toBe('transform');
    expect(result.text).toContain(`References are relative to ${skillDir}.`);
    expect(result.text).toContain('<skill-config>');
    expect(result.text).toContain('CONFIG-ONE');
    expect(result.text.indexOf('CONFIG-ONE')).toBeLessThan(result.text.indexOf('BODY review'));

    const tool = createSkillReadTool(() => loader.getSkills().skills);
    const read = await tool.execute(
      'call-1',
      { name: 'review' } as never,
      undefined,
      undefined,
      {} as never
    );
    const text = (read.content[0] as { text: string }).text;
    expect(text.startsWith('---\n')).toBe(true);
    expect(text.indexOf('CONFIG-ONE')).toBeLessThan(text.indexOf('BODY review'));
  });

  it('removeSkillOverlaySessionDir 清理会话 overlay 目录', () => {
    writeSkillConfigFile(dataDir, skillDir, 'x');
    const override = createSkillConfigOverride({ dataDir, overlayDir });
    const base = {
      skills: [
        {
          name: 'review',
          description: 'review skill',
          filePath: path.join(skillDir, 'SKILL.md'),
          baseDir: skillDir,
          sourceInfo: { source: 'path' },
          disableModelInvocation: false,
        },
      ],
      diagnostics: [],
    };
    const out = override(base as never);
    expect(out.skills[0]!.filePath.startsWith(overlayDir)).toBe(true);
    expect(existsSync(overlayDir)).toBe(true);
    removeSkillOverlaySessionDir(dataDir, 'session-1');
    expect(existsSync(overlayDir)).toBe(false);
  });
});
