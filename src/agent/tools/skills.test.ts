import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDistillAssetTool, createSkillReadTool, type LoadedSkill } from './skills';

let dir = '';
let loaded: LoadedSkill[] = [];

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'skill-read-'));
  const own = path.join(dir, 'own', 'SKILL.md');
  mkdirSync(path.dirname(own), { recursive: true });
  writeFileSync(own, '---\nname: own\ndescription: 自有 skill\n---\n\n# 步骤\n\n- 跑测试\n');
  writeFileSync(path.join(dir, 'outside.md'), 'secret');
  loaded = [
    { name: 'own', description: '自有 skill', filePath: own },
    { name: 'missing-file', description: '文件没了', filePath: path.join(dir, 'gone.md') },
  ];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const read = async (params: unknown) => {
  const tool = createSkillReadTool(() => loaded);
  return tool.execute('call-1', params as never, undefined, undefined, {} as never);
};

describe('skill_read', () => {
  it('按名字读出本次加载的 SKILL.md', async () => {
    const result = await read({ name: 'own' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect((result.content[0] as { text: string }).text).toContain('# 步骤');
  });

  it('名字不在加载集合里就报错，并列出可用的名字', async () => {
    const result = await read({ name: 'outside' });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Available: own');
  });

  it('不接受路径：带分隔符的名字同样找不到', async () => {
    for (const name of ['../outside.md', '/etc/passwd', 'own/SKILL.md']) {
      const result = await read({ name });
      expect(result.isError, name).toBe(true);
    }
  });

  it('文件读不到时把原因带回去', async () => {
    const result = await read({ name: 'missing-file' });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Could not read skill');
  });

  it('缺名字时直接拒绝', async () => {
    expect((await read({})).isError).toBe(true);
    expect((await read({ name: '  ' })).isError).toBe(true);
  });
});

function auditSchema(schema: unknown, fieldPath: string, issues: string[]): void {
  if (!schema || typeof schema !== 'object') {
    issues.push(`${fieldPath}: schema is not an object`);
    return;
  }
  const obj = schema as Record<string, unknown>;
  const hasExplicitType =
    'type' in obj ||
    'anyOf' in obj ||
    'oneOf' in obj ||
    'allOf' in obj ||
    'enum' in obj ||
    'const' in obj;
  if (!hasExplicitType) {
    issues.push(`${fieldPath}: missing explicit type`);
  }
  if (obj.properties && typeof obj.properties === 'object') {
    for (const [key, prop] of Object.entries(obj.properties as Record<string, unknown>)) {
      auditSchema(prop, `${fieldPath}.${key}`, issues);
    }
  }
  if (obj.items && typeof obj.items === 'object') {
    auditSchema(obj.items, `${fieldPath}[]`, issues);
  }
}

describe('distill_asset', () => {
  it('schema 符合内置工具契约', () => {
    const tool = createDistillAssetTool({ workspaceDir: dir });
    const params = tool.parameters as Record<string, unknown>;
    expect(params.type).toBe('object');
    const issues: string[] = [];
    auditSchema(params, tool.name, issues);
    expect(issues).toEqual([]);
  });

  it('将已读素材蒸馏为 skill 并按 overwrite 保护落盘', async () => {
    const workspace = path.join(dir, 'ws-distill');
    mkdirSync(workspace, { recursive: true });
    const tool = createDistillAssetTool({ workspaceDir: workspace });
    const input = {
      target: 'skill',
      name: 'triage-bugs',
      intent: 'Triage failing CI logs and produce a Markdown root-cause report',
      triggers: ['triage ci failure'],
      output_format: 'Markdown report',
      materials: [
        {
          kind: 'transcript',
          source: 'session-42',
          content: '1. Read failing log\n2. Isolate root cause',
        },
      ],
    };

    const preview = await tool.execute('c1', input as never, undefined, undefined, {} as never);
    expect(preview.isError).toBeUndefined();
    const skillPath = path.join(workspace, '.agents', 'skills', 'triage-bugs', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(false);

    const saved = await tool.execute(
      'c2',
      { ...input, save: true } as never,
      undefined,
      undefined,
      {} as never
    );
    expect(saved.isError).toBeUndefined();
    expect(existsSync(skillPath)).toBe(true);
    expect(readFileSync(skillPath, 'utf8')).toContain('name: triage-bugs');

    // Second save without overwrite fails cleanly
    const conflict = await tool.execute(
      'c3',
      { ...input, save: true } as never,
      undefined,
      undefined,
      {} as never
    );
    expect(conflict.isError).toBe(true);
    expect((conflict.details as { code: string }).code).toBe('ALREADY_EXISTS');
  });

  it('拒绝未读素材与路径穿越名称', async () => {
    const tool = createDistillAssetTool({ workspaceDir: dir });
    const unread = await tool.execute(
      'c4',
      {
        target: 'skill',
        name: 'bad-mat',
        intent: 'Build a reusable summary checklist',
        materials: [{ kind: 'file', source: 'README.md', content: '' }],
      } as never,
      undefined,
      undefined,
      {} as never
    );
    expect(unread.isError).toBe(true);
    expect((unread.details as { code: string }).code).toBe('UNRESOLVED_MATERIAL');

    const traversal = await tool.execute(
      'c5',
      {
        target: 'skill',
        name: '../escape',
        intent: 'Build a reusable summary checklist',
        materials: [{ kind: 'file', source: 'README.md', content: 'actual content' }],
      } as never,
      undefined,
      undefined,
      {} as never
    );
    expect(traversal.isError).toBe(true);
    expect((traversal.details as { code: string }).code).toBe('PATH_TRAVERSAL');
  });
});
