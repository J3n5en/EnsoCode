import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fsReadAllowed } from './fsAllow';
import {
  AGY_ENSO_SECTIONS_MAX_BYTES,
  AGY_SKILLS_MAX_BYTES,
  AGY_SYSTEM_APPEND_MAX_BYTES,
  type EnsoAppendSkill,
  ensoSystemAppend,
  skillReadRoots,
} from './systemAppend';

const PREAMBLE =
  'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.';

/** 与 pi buildSystemPromptSections 的渲染一致：preamble 裸放，其余每段 `<name>\n…\n</name>` */
function piPrompt(sections: Record<string, string>): string {
  return [
    PREAMBLE,
    ...Object.entries(sections).map(([name, body]) => `<${name}>\n${body}\n</${name}>`),
  ].join('\n\n');
}

const FULL = piPrompt({
  tools: '- read: Read file contents\n\nAdditional tools may be available.',
  rules: '- Be concise in your responses',
  docs: 'Pi documentation (read only when the user asks about the harness itself)',
  addendum:
    '# Working in the workspace\n- act\n\n# Rich visualizations\n- reply with an ```html-viz fenced block\n\n<unattended>\nThis session has no human watching it.\n</unattended>',
  project_context:
    'Project-specific instructions and guidelines:\n\n<project_instructions path="/w/AGENTS.md">\nrules\n</project_instructions>',
  skills: '<available_skills>\n- tdd\n</available_skills>',
  cwd: '/Users/me/project',
  tool_catalog: 'These tools are declared to you as well',
  codemode_forbidden_tools: 'codemode',
  preset_tail: 'Load the poteto skill first.',
  preset_boost: 'Think harder.',
});

describe('ensoSystemAppend', () => {
  it('keeps the addendum and preset sections, drops pi sections', () => {
    const text = ensoSystemAppend(FULL);
    expect(text).toContain('# Working in the workspace');
    expect(text).toContain('```html-viz');
    expect(text).toContain('<unattended>\nThis session has no human watching it.\n</unattended>');
    expect(text).toContain('<preset_tail>\nLoad the poteto skill first.\n</preset_tail>');
    expect(text).toContain('<preset_boost>\nThink harder.\n</preset_boost>');
    for (const banned of [
      'running inside pi',
      '<tools>',
      '<rules>',
      '<docs>',
      '<skills>',
      '<project_context>',
      'project_instructions',
      '<cwd>',
      '/Users/me/project',
      'tool_catalog',
      'codemode_forbidden_tools',
      '<addendum>',
    ]) {
      expect(text).not.toContain(banned);
    }
    expect(text.indexOf('# Working in the workspace')).toBeLessThan(text.indexOf('<preset_tail>'));
  });

  it('returns empty text when there is nothing Enso-authored', () => {
    expect(ensoSystemAppend('')).toBe('');
    expect(ensoSystemAppend(PREAMBLE)).toBe('');
    expect(ensoSystemAppend(piPrompt({ tools: '- read', cwd: '/w' }))).toBe('');
  });

  it('strips any line naming the pi client identity, in any casing', () => {
    const text = ensoSystemAppend(
      piPrompt({
        addendum: 'keep me\nYou are RUNNING INSIDE PI here\nkeep me too',
        preset_tail: 'as a coding assistant running inside pi, do x\ntail line',
      })
    );
    expect(text.toLowerCase()).not.toContain('running inside pi');
    expect(text).toContain('keep me\nkeep me too');
    expect(text).toContain('tail line');
  });

  it('reads a forced (persona) prompt that has the same tagged sections', () => {
    const forced = `You are Ada, the secretary.\n\n<addendum>\n# Rich visualizations\n</addendum>\n\n<cwd>\n/w\n</cwd>`;
    expect(ensoSystemAppend(forced)).toBe('# Rich visualizations');
  });

  it('puts the role first, whole, ahead of the Enso sections', () => {
    const forced = `You are Ada, the secretary.\n\n<addendum>\n# Rich visualizations\n</addendum>\n\n<cwd>\n/w\n</cwd>`;
    expect(ensoSystemAppend(forced, 'You are Ada, the secretary.\nNoise: call silence_turn.')).toBe(
      '<role>\nYou are Ada, the secretary.\nNoise: call silence_turn.\n</role>\n\n# Rich visualizations'
    );
    expect(ensoSystemAppend('', 'Only a role')).toBe('<role>\nOnly a role\n</role>');
    expect(ensoSystemAppend('', 'a\r\nb')).toBe('<role>\na\nb\n</role>');
    expect(ensoSystemAppend('', 'keep\nYou are running inside pi\nkeep too')).toBe(
      '<role>\nkeep\nkeep too\n</role>'
    );
  });

  it('leaves a session without a role exactly as before', () => {
    const plain =
      '# Working in the workspace\n- act\n\n# Rich visualizations\n- reply with an ```html-viz fenced block\n\n<unattended>\nThis session has no human watching it.\n</unattended>\n\n<preset_tail>\nLoad the poteto skill first.\n</preset_tail>\n\n<preset_boost>\nThink harder.\n</preset_boost>';
    expect(ensoSystemAppend(FULL)).toBe(plain);
    expect(ensoSystemAppend(FULL, '')).toBe(plain);
    expect(ensoSystemAppend(FULL, '  \n ')).toBe(plain);
  });

  it('keeps the role whole over the cap and lets the other sections give way in priority order', () => {
    const encoder = new TextEncoder();
    const size = (text: string) => encoder.encode(text).length;
    const rule = 'R'.repeat(99);
    const role = Array.from({ length: 300 }, (_, index) => `${index} ${rule}`).join('\n');
    const line = 'a'.repeat(99);
    const prompt = piPrompt({
      addendum: Array.from({ length: 200 }, () => line).join('\n'),
      preset_tail: 'TAIL',
      preset_boost: 'BOOST',
    });
    expect(size(role) + size(line) * 200).toBeGreaterThan(AGY_SYSTEM_APPEND_MAX_BYTES);

    const text = ensoSystemAppend(prompt, role);
    expect(size(text)).toBeLessThanOrEqual(AGY_SYSTEM_APPEND_MAX_BYTES);
    expect(text.startsWith(`<role>\n${role}\n</role>\n\n${line}\n`)).toBe(true);
    expect(text.endsWith('[EnsoCode instructions truncated]')).toBe(true);
    expect(text).not.toContain('TAIL');
    expect(text).not.toContain('BOOST');

    // 高优先级段放得下就整段保留，放不下的是排在后面的那段
    const small = piPrompt({
      addendum: 'ADDENDUM',
      preset_tail: line.repeat(300),
      preset_boost: 'BOOST',
    });
    const squeezed = ensoSystemAppend(small, role);
    expect(squeezed.startsWith(`<role>\n${role}\n</role>\n\nADDENDUM\n\n`)).toBe(true);
    expect(squeezed).not.toContain('BOOST');
    expect(size(squeezed)).toBeLessThanOrEqual(AGY_SYSTEM_APPEND_MAX_BYTES);

    // 规则段自己就超了上限：照样整段发，其余段全部让位
    const huge = Array.from({ length: 3 }, () => role).join('\n');
    expect(size(huge)).toBeGreaterThan(AGY_SYSTEM_APPEND_MAX_BYTES);
    expect(ensoSystemAppend(prompt, huge)).toBe(
      `<role>\n${huge}\n</role>\n\n[EnsoCode instructions truncated]`
    );
    expect(ensoSystemAppend('', huge)).toBe(`<role>\n${huge}\n</role>`);
  });

  it('ignores tag names mentioned inline rather than as section lines', () => {
    const prompt = `${PREAMBLE}\nsee <addendum> below\n\n<addendum>\nreal\n</addendum>`;
    expect(ensoSystemAppend(prompt)).toBe('real');
  });

  it('handles CRLF line endings', () => {
    const prompt = `${PREAMBLE}\r\n\r\n<addendum>\r\nline one\r\nline two\r\n</addendum>\r\n`;
    expect(ensoSystemAppend(prompt)).toBe('line one\nline two');
  });

  it('caps the text at the byte budget on a line boundary', () => {
    const line = '雨'.repeat(100);
    const huge = piPrompt({ addendum: Array.from({ length: 400 }, () => line).join('\n') });
    const text = ensoSystemAppend(huge);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(AGY_ENSO_SECTIONS_MAX_BYTES);
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(
      AGY_ENSO_SECTIONS_MAX_BYTES - 400
    );
    expect(text.endsWith('[EnsoCode instructions truncated]')).toBe(true);
    expect(
      text
        .split('\n')
        .slice(0, -1)
        .every((row) => row === line)
    ).toBe(true);
  });

  it('lists each visible skill by name, path and one-line description', () => {
    const text = ensoSystemAppend('', '', [
      {
        name: 'zeta',
        description: 'later\nplaybook',
        filePath: '/skills/zeta/SKILL.md',
      },
      {
        name: 'secret',
        description: 'do not list',
        filePath: '/skills/secret/SKILL.md',
        disableModelInvocation: true,
      },
      {
        name: 'alpha',
        description: `first ${'x'.repeat(300)}`,
        filePath: '/skills/alpha/SKILL.md',
      },
    ]);
    const description = text
      .split('\n')
      .find((row) => row.startsWith('- alpha '))
      ?.split(' — ')[1];
    expect(text).toBe(`<skills>
Skills are tested playbooks kept as SKILL.md files.
When a request falls under a skill, read its SKILL.md with your file-read tool before starting the work.
Relative paths inside a skill resolve against the directory that contains its SKILL.md.
- alpha [/skills/alpha/SKILL.md] — ${description}
- zeta [/skills/zeta/SKILL.md] — later playbook
</skills>`);
    expect(description?.length).toBeLessThanOrEqual(160);
    expect(description?.startsWith('first xxx')).toBe(true);
    expect(description).not.toContain('\n');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('<role>');
    expect(text.indexOf('- alpha ')).toBeLessThan(text.indexOf('- zeta '));
  });

  it('omits the skills block when the list is empty or every skill is hidden', () => {
    const hidden = [
      {
        name: 'secret',
        description: 'do not list',
        filePath: '/skills/secret/SKILL.md',
        disableModelInvocation: true,
      },
    ];
    expect(ensoSystemAppend(FULL, 'Ada', [])).toBe(ensoSystemAppend(FULL, 'Ada'));
    expect(ensoSystemAppend(FULL, 'Ada', hidden)).toBe(ensoSystemAppend(FULL, 'Ada'));
    expect(ensoSystemAppend(FULL, 'Ada', hidden)).not.toContain('<skills>');
    expect(ensoSystemAppend('', '', [])).toBe('');
  });

  it('truncates the skill list by whole lines and stays inside both byte caps', () => {
    const encoder = new TextEncoder();
    const size = (text: string) => encoder.encode(text).length;
    const skills: EnsoAppendSkill[] = Array.from({ length: 80 }, (_, index) => ({
      name: `skill-${String(index).padStart(3, '0')}`,
      description: '雨'.repeat(80),
      filePath: `/tmp/skill-${index}/SKILL.md`,
    }));
    skills.push({
      name: 'skill-hidden',
      description: '雨'.repeat(80),
      filePath: '/tmp/hidden/SKILL.md',
      disableModelInvocation: true,
    });
    const text = ensoSystemAppend(piPrompt({ addendum: 'keep-addendum' }), '', skills);
    const block = text.slice(text.indexOf('<skills>'));
    const shown = text.match(/^- skill-\d+ /gm)?.length ?? 0;
    const omitted = Number(text.match(/\[(\d+) more skills omitted\]/)?.[1]);
    expect(text.startsWith('keep-addendum\n\n<skills>\n')).toBe(true);
    expect(size(block)).toBeLessThanOrEqual(AGY_SKILLS_MAX_BYTES);
    expect(size(text)).toBeLessThanOrEqual(AGY_SYSTEM_APPEND_MAX_BYTES);
    expect(shown).toBeGreaterThan(0);
    expect(shown + omitted).toBe(80);
    expect(text).toContain('- skill-000 ');
    expect(text).not.toContain('skill-hidden');
    expect(text).not.toContain(`[${omitted + 1} more skills omitted]`);
  });

  it('keeps a large role whole and drops skills that would pass the append cap', () => {
    const encoder = new TextEncoder();
    const role = 'R'.repeat(AGY_SYSTEM_APPEND_MAX_BYTES - 80);
    const skills = [
      {
        name: 'poteto',
        description: 'concise verified work',
        filePath: '/skills/poteto/SKILL.md',
      },
    ];
    const prompt = piPrompt({ addendum: `${'A'.repeat(99)}\n`.repeat(40), preset_tail: 'TAIL' });
    const text = ensoSystemAppend(prompt, role, skills);
    expect(encoder.encode(text).length).toBeLessThanOrEqual(AGY_SYSTEM_APPEND_MAX_BYTES);
    expect(text.startsWith(`<role>\n${role}\n</role>`)).toBe(true);
    expect(text).not.toContain('<skills>');
    expect(text).not.toContain('poteto');
    expect(text).toBe(ensoSystemAppend(prompt, role));
  });
});

describe('skillReadRoots', () => {
  it('opens a listed skill directory, only the file of a single-file skill, nothing of hidden ones', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'skill-roots-'));
    try {
      const write = (relative: string) => {
        const file = path.join(root, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, 'x');
        return file;
      };
      const review = write('skills/review/SKILL.md');
      const reviewRef = write('skills/review/references/checklist.md');
      const single = write('skills/note.md');
      const sibling = write('skills/other.md');
      const hidden = write('hidden/secret/SKILL.md');
      const roots = skillReadRoots([
        { name: 'review', description: 'r', filePath: review },
        { name: 'note', description: 'n', filePath: single, baseDir: path.dirname(single) },
        { name: 'secret', description: 's', filePath: hidden, disableModelInvocation: true },
      ]);
      expect(fsReadAllowed(review, roots)).toBe(true);
      expect(fsReadAllowed(reviewRef, roots)).toBe(true);
      expect(fsReadAllowed(single, roots)).toBe(true);
      expect(fsReadAllowed(sibling, roots)).toBe(false);
      expect(fsReadAllowed(hidden, roots)).toBe(false);
      expect(skillReadRoots([])).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('overlay 技能同时放开 overlay 文件与原 baseDir', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'skill-roots-overlay-'));
    try {
      const write = (relative: string) => {
        const file = path.join(root, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, 'x');
        return file;
      };
      const original = write('skills/review/SKILL.md');
      const reference = write('skills/review/references/checklist.md');
      const overlay = write('overlays/session/key/SKILL.md');
      const sibling = write('overlays/session/other/SKILL.md');
      const roots = skillReadRoots([
        {
          name: 'review',
          description: 'r',
          filePath: overlay,
          baseDir: path.dirname(original),
        },
      ]);
      expect(fsReadAllowed(overlay, roots)).toBe(true);
      expect(fsReadAllowed(original, roots)).toBe(true);
      expect(fsReadAllowed(reference, roots)).toBe(true);
      expect(fsReadAllowed(sibling, roots)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
