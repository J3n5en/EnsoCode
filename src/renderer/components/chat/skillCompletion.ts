import type { SlashCommand } from '@shared/types/agent';

export function extractSkillQuery(text: string, cursor: number): string | null {
  return /(?:^|\s)\$([^\s$]*)$/.exec(text.slice(0, cursor))?.[1] ?? null;
}

/** 光标前的 `/` 补全。`all` 只给正文第一个文本节点、且 `/` 在偏移 0；其余位置只出技能。 */
export interface SlashCompletion {
  query: string;
  scope: 'all' | 'skills';
}

const SLASH_AT_CARET = /(?:^|\s)\/(\S*)$/;

/** `before` 是光标前的文本。`atFirstContentNode` 表示这段文本就是正文第一个节点。 */
export function slashCompletionFrom(
  before: string,
  atFirstContentNode: boolean
): SlashCompletion | null {
  const match = SLASH_AT_CARET.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const slashOffset = before.length - query.length - 1;
  return {
    query,
    scope: atFirstContentNode && slashOffset === 0 ? 'all' : 'skills',
  };
}

/** 技能按名称调用，同名（忽略大小写）只保留先出现的一条。 */
export function dedupeSlashCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  const seen = new Set<string>();
  const unique: SlashCommand[] = [];
  for (const command of commands) {
    const key = command.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(command);
  }
  return unique;
}

export function filterComposerCommands(
  commands: readonly SlashCommand[],
  slash: SlashCompletion | null,
  skillQuery: string | null
): SlashCommand[] {
  const query = skillQuery ?? slash?.query ?? null;
  if (query === null) return [];
  const skillsOnly = skillQuery !== null || slash?.scope === 'skills';
  let needle = query.toLowerCase();
  // 中间的 / 只比技能名。先去掉用户打出来的 skill:，否则 /sk 会命中 /skill: 前缀。
  if (skillsOnly && skillQuery === null && needle.startsWith('skill:')) {
    needle = needle.slice('skill:'.length);
  }
  return dedupeSlashCommands(
    commands.filter((command) => {
      if (!skillsOnly) return command.name.toLowerCase().includes(needle);
      return (
        command.name.startsWith('/skill:') &&
        command.name.slice('/skill:'.length).toLowerCase().includes(needle)
      );
    })
  );
}
