import { describe, expect, it } from 'vitest';
import type { SecretaryProposal, SecretaryToolDraft } from '../types/secretary';
import { proposalDiffFiles, sameSkillVersion, sameToolVersion } from './proposalDiff';

const base = {
  id: 'p1',
  secretaryConversationId: 's1',
  createdAt: 1,
  updatedAt: 1,
  status: 'pending' as const,
};

const tool: SecretaryToolDraft = {
  name: 'csv-sum',
  description: '把 CSV 某列求和',
  runtime: 'python',
  parameters: { type: 'object', properties: { column: { type: 'string' } } },
  readOnly: true,
  code: 'import sys\nprint(1)\n',
};

function skill(previous?: {
  description: string;
  body: string;
}): SecretaryProposal & { kind: 'skill' } {
  return {
    ...base,
    kind: 'skill',
    draft: { name: 'deploy-check', description: '发版前检查', body: '1. 跑测试\n2. 看 CI' },
    ...(previous ? { previous } : {}),
  };
}

function toolProposal(draft: SecretaryToolDraft, previous?: SecretaryToolDraft) {
  return { ...base, kind: 'tool' as const, draft, ...(previous ? { previous } : {}) };
}

describe('proposalDiffFiles', () => {
  it('skill 同名更新：给出新旧两份完整 SKILL.md', () => {
    const files = proposalDiffFiles(skill({ description: '发版前检查', body: '1. 跑测试' }));
    expect(files).toHaveLength(1);
    expect(files?.[0]?.path).toBe('deploy-check/SKILL.md');
    expect(files?.[0]?.oldText).toBe(
      '---\nname: deploy-check\ndescription: 发版前检查\n---\n\n1. 跑测试\n'
    );
    expect(files?.[0]?.newText).toContain('2. 看 CI');
  });

  it('skill 只改 description 也算改动：frontmatter 在 diff 里', () => {
    const files = proposalDiffFiles(skill({ description: '旧说明', body: '1. 跑测试\n2. 看 CI' }));
    expect(files?.[0]?.oldText).toContain('description: 旧说明');
    expect(files?.[0]?.newText).toContain('description: 发版前检查');
  });

  it('新建没有旧版本：不出 diff', () => {
    expect(proposalDiffFiles(skill())).toBeNull();
    expect(proposalDiffFiles(toolProposal(tool))).toBeNull();
  });

  it('内容原样重提：没有任何改动的文件', () => {
    expect(
      proposalDiffFiles(skill({ description: '发版前检查', body: '1. 跑测试\n2. 看 CI' }))
    ).toEqual([]);
    expect(proposalDiffFiles(toolProposal(tool, { ...tool }))).toEqual([]);
  });

  it('工具更新：description、参数 schema 进 tool.json，脚本单独一份', () => {
    const next: SecretaryToolDraft = {
      ...tool,
      description: '把 CSV 某列求和，跳过空行',
      parameters: {
        type: 'object',
        properties: { column: { type: 'string' }, skipEmpty: { type: 'boolean' } },
      },
      code: 'import sys\nprint(2)\n',
    };
    const files = proposalDiffFiles(toolProposal(next, tool));
    expect(files?.map((file) => file.path)).toEqual(['csv-sum/tool.json', 'csv-sum/main.py']);
    expect(files?.[0]?.oldText).not.toContain('skipEmpty');
    expect(files?.[0]?.newText).toContain('"skipEmpty"');
    expect(files?.[0]?.newText).toContain('跳过空行');
    expect(files?.[0]?.newText).not.toContain('print(');
    expect(files?.[1]).toMatchObject({ oldText: tool.code, newText: next.code });
  });

  it('工具只改代码：只列脚本；换 runtime 时路径写明新旧脚本名', () => {
    expect(
      proposalDiffFiles(toolProposal({ ...tool, code: 'print(3)\n' }, tool))?.map(
        (file) => file.path
      )
    ).toEqual(['csv-sum/main.py']);
    const switched = proposalDiffFiles(
      toolProposal({ ...tool, runtime: 'node', code: 'console.log(1)\n' }, tool)
    );
    expect(switched?.map((file) => file.path)).toEqual([
      'csv-sum/tool.json',
      'csv-sum/main.py → main.mjs',
    ]);
  });
});

describe('sameSkillVersion / sameToolVersion', () => {
  it('新建提案：确认时盘上仍然没有才算同一版本', () => {
    expect(sameSkillVersion(null, undefined)).toBe(true);
    expect(sameSkillVersion({ description: 'd', body: 'b' }, undefined)).toBe(false);
    expect(sameToolVersion(null, undefined)).toBe(true);
    expect(sameToolVersion(tool, undefined)).toBe(false);
  });

  it('更新提案：盘上被删或被改都不算同一版本', () => {
    const prev = { description: 'd', body: 'b' };
    expect(sameSkillVersion({ ...prev }, prev)).toBe(true);
    expect(sameSkillVersion(null, prev)).toBe(false);
    expect(sameSkillVersion({ ...prev, body: 'b2' }, prev)).toBe(false);
    expect(sameToolVersion({ ...tool }, tool)).toBe(true);
    expect(sameToolVersion(null, tool)).toBe(false);
    expect(sameToolVersion({ ...tool, code: 'x' }, tool)).toBe(false);
    expect(sameToolVersion({ ...tool, readOnly: false }, tool)).toBe(false);
  });
});
