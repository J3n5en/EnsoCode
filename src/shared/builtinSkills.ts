export interface BuiltinSkillDefinition {
  /** 稳定标识（带 builtin: 前缀，不与用户导入的 uuid 冲突） */
  readonly id: string;
  /** skill 目录名与 /skill:<name> 命令名 */
  readonly name: string;
  /** 设置页、斜杠菜单与 SKILL.md frontmatter 共用的简短描述 */
  readonly description: string;
}

export const ENSO_CONFIG_SKILL_ID = 'builtin:enso-config';
export const ENSO_PLUGIN_SKILL_ID = 'builtin:enso-plugin';

/**
 * 通用内置 skill 清单：
 * 默认启用，用户可在「设置 → Skills」里停用但不可删除；
 * 若用户导入了同名 skill（忽略大小写），则由用户版本覆盖内置版本。
 */
export const BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  {
    id: ENSO_CONFIG_SKILL_ID,
    name: 'enso-config',
    description:
      'Programmatically inspect and update live EnsoCode settings and local secretary triggers via the bundled enso CLI.',
  },
  {
    id: ENSO_PLUGIN_SKILL_ID,
    name: 'enso-plugin',
    description:
      'Write and validate an EnsoCode plugin with the bundled author CLI, then load the plugin in the installed app.',
  },
];

const BUILTIN_SKILL_IDS = new Set(BUILTIN_SKILLS.map((skill) => skill.id));

export function isBuiltinSkillId(value: unknown): value is string {
  return typeof value === 'string' && BUILTIN_SKILL_IDS.has(value);
}

export function findBuiltinSkill(idOrName: string): BuiltinSkillDefinition | undefined {
  const needle = idOrName.trim().toLowerCase();
  if (!needle) return undefined;
  return BUILTIN_SKILLS.find(
    (skill) => skill.id.toLowerCase() === needle || skill.name.toLowerCase() === needle
  );
}

/**
 * 返回未被用户同名 skill 覆盖的内置 skill（设置页、秘书全局列表展示用）。
 */
export function visibleBuiltinSkills(
  userSkillNames: Iterable<string>
): readonly BuiltinSkillDefinition[] {
  const overridden = new Set<string>();
  for (const name of userSkillNames) {
    const normalized = name.trim().toLowerCase();
    if (normalized) overridden.add(normalized);
  }
  return BUILTIN_SKILLS.filter((skill) => !overridden.has(skill.name.toLowerCase()));
}

/**
 * 返回当前应注入会话与斜杠菜单的内置 skill：未停用且未被用户同名 skill 覆盖。
 */
export function activeBuiltinSkills(
  disabledIds: readonly string[],
  userSkillNames: Iterable<string>
): readonly BuiltinSkillDefinition[] {
  const disabled = new Set(disabledIds);
  return visibleBuiltinSkills(userSkillNames).filter((skill) => !disabled.has(skill.id));
}
