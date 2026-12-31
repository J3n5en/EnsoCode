export const MAX_SKILL_CONFIG_BYTES = 8 * 1024;

const FRONTMATTER = /^(?:\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$))/;

export function renderSkillConfigBlock(config: string, baseDir?: string): string {
  const trimmed = config.trim();
  if (!trimmed) return '';
  const lines = [
    '<skill-config>',
    'User configuration for this skill. Apply it together with the skill instructions.',
  ];
  if (baseDir) lines.push(`References are relative to ${baseDir}.`);
  lines.push('', trimmed, '</skill-config>');
  return lines.join('\n');
}

export function injectSkillConfig(skillContent: string, config: string, baseDir?: string): string {
  const block = renderSkillConfigBlock(config, baseDir);
  if (!block) return skillContent;
  const match = FRONTMATTER.exec(skillContent);
  const head = match ? match[0] : '';
  const body = match ? skillContent.slice(match[0].length) : skillContent;
  const separator = head ? (head.endsWith('\n') ? '\n' : '\n\n') : '';
  const rest = body.replace(/^(?:\r?\n)+/, '');
  return rest ? `${head}${separator}${block}\n\n${rest}` : `${head}${separator}${block}`;
}
