import { describe, expect, it } from 'vitest';
import {
  activeBuiltinSkills,
  BUILTIN_SKILLS,
  ENSO_CONFIG_SKILL_ID,
  ENSO_PLUGIN_SKILL_ID,
  findBuiltinSkill,
  isBuiltinSkillId,
  visibleBuiltinSkills,
} from './builtinSkills';

describe('builtinSkills', () => {
  it('recognizes built-in skill ids and resolves by id or name', () => {
    expect(BUILTIN_SKILLS.map((skill) => skill.id)).toContain(ENSO_CONFIG_SKILL_ID);
    expect(isBuiltinSkillId(ENSO_CONFIG_SKILL_ID)).toBe(true);
    expect(isBuiltinSkillId('enso-config')).toBe(false);
    expect(isBuiltinSkillId('unknown')).toBe(false);
    expect(findBuiltinSkill(ENSO_CONFIG_SKILL_ID)?.name).toBe('enso-config');
    expect(findBuiltinSkill('ENSO-CONFIG')?.id).toBe(ENSO_CONFIG_SKILL_ID);
    expect(findBuiltinSkill('missing')).toBeUndefined();
  });

  it('hides built-in skills overridden by a user skill with the same name', () => {
    expect(visibleBuiltinSkills([]).map((skill) => skill.id)).toContain(ENSO_CONFIG_SKILL_ID);
    expect(visibleBuiltinSkills(['Enso-Config']).map((skill) => skill.id)).not.toContain(
      ENSO_CONFIG_SKILL_ID
    );
  });

  it('filters out disabled or overridden built-in skills when computing active list', () => {
    expect(activeBuiltinSkills([], []).map((skill) => skill.id)).toContain(ENSO_CONFIG_SKILL_ID);
    expect(activeBuiltinSkills([ENSO_CONFIG_SKILL_ID], []).map((skill) => skill.id)).toEqual([
      ENSO_PLUGIN_SKILL_ID,
    ]);
    expect(activeBuiltinSkills([ENSO_CONFIG_SKILL_ID, ENSO_PLUGIN_SKILL_ID], [])).toEqual([]);
    expect(activeBuiltinSkills([], ['enso-config']).map((skill) => skill.id)).toEqual([
      ENSO_PLUGIN_SKILL_ID,
    ]);
    expect(activeBuiltinSkills([], ['enso-plugin']).map((skill) => skill.id)).toEqual([
      ENSO_CONFIG_SKILL_ID,
    ]);
  });
});
