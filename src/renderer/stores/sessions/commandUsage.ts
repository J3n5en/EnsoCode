import { parseCompactCommand } from '@shared/compactCommand';
import { parseSkillCommands } from '@shared/skillCommands';

export const GOAL_RE = /^\/goal(?:\s+([\s\S]+))?$/;

/**
 * 应用级命令的用法错误（i18n 键），null 表示可以发送。纯文本判定，发送入口在清空草稿前
 * 调它拒绝；store 的 send() 也调它，兜住不经 Composer 的调用方。
 * 技能链只能待在 wire 头部（expandSkillCommands 遇到非 /skill: 就停），写进 /goal、/compact
 * 的参数里等于技能永不展开、命令参数还被 /skill: 污染。
 */
export function commandUsageError(text: string): string | null {
  const compact = parseCompactCommand(text);
  if (compact) {
    return parseSkillCommands(compact.instructions ?? '').names.length > 0
      ? 'usage: /compact [instructions] — a /skill: chain cannot go inside /compact; send the skills in their own message'
      : null;
  }
  const goal = GOAL_RE.exec(text.trim());
  if (!goal) return null;
  const arg = goal[1]?.trim();
  if (!arg) return 'usage: /goal <objective> | /goal pause|resume|clear';
  return parseSkillCommands(arg).names.length > 0
    ? 'usage: /goal <objective> — a /skill: chain cannot go inside /goal; send the skills in their own message'
    : null;
}
