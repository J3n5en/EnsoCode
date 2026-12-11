import { parseSkillCommands } from '@shared/skillCommands';
import { splitSlashCommand } from './SlashChip';

// 芯片序列：空、单个非 skill 命令，或若干不重复的 skill（worker 会把开头连续的 /skill: 全部展开）

const isSkill = (name: string) => name.startsWith('/skill:');

export function pushSlash(current: readonly string[], name: string): string[] {
  if (!isSkill(name) || !current.every(isSkill)) return [name];
  return current.includes(name) ? [...current] : [...current, name];
}

/**
 * 选中一个芯片。`pushSlash` 的整组替换是有意互斥，但已选芯片不能因此无声消失：
 * 会丢东西时保持现状并把丢掉的芯片交给调用方，由它拒绝并说明代价。
 */
export function pickSlashChip(
  current: readonly string[],
  name: string
): { slashes: string[]; dropped: string[] } {
  const next = pushSlash(current, name);
  const dropped = current.filter((slash) => !next.includes(slash));
  return dropped.length > 0 ? { slashes: [...current], dropped } : { slashes: next, dropped };
}

export function splitSlashChain(text: string): { slashes: string[]; rest: string } {
  const skills = parseSkillCommands(text);
  if (skills.names.length > 0) {
    return { slashes: skills.names.map((name) => `/skill:${name}`), rest: skills.rest };
  }
  const parsed = splitSlashCommand(text);
  return { slashes: parsed.slash ? [parsed.slash] : [], rest: parsed.rest };
}

// $ 只在开头或空白之后才算，名字取最长的 [\w-] 串，且必须与已知技能全名大小写不敏感地相等：
// 所以 $$x、a$x、\$x、cost$、$impeccableX、$impecc 都不会命中。只认全名是有意的，不猜代码块。
export function extractPastedSkills(
  text: string,
  skillNames: readonly string[]
): { slashes: string[]; rest: string } {
  const known = new Map(skillNames.map((name) => [name.toLowerCase(), name]));
  const slashes: string[] = [];
  const rest = text.replace(/(^|\s)\$([\w-]+)/g, (match, lead: string, token: string) => {
    const name = known.get(token.toLowerCase());
    if (!name) return match;
    if (!slashes.includes(`/skill:${name}`)) slashes.push(`/skill:${name}`);
    return lead;
  });
  return { slashes, rest };
}
