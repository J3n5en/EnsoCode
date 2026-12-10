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
