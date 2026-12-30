/**
 * 交给 agy 和 Cursor SDK 的 EnsoCode 自有系统提示词段。
 *
 * 这两个运行时有自己的系统提示词，pi 的整段不发（开头角色段那类客户端身份句会被 Google 以 429 拒掉）。
 * 但 EnsoCode 经 pi 扩展追加的产品说明要让它们知道，只取这几段：
 * - `addendum`：appendSystemPrompt 汇总（workspace-policy、viz-guidance、subagent-contract、unattended、
 *   pi 的 APPEND_SYSTEM）；
 * - `preset_tail` / `preset_boost`：预设尾段（插件 systemPromptAppend 也合进 preset_tail）。
 * 其余 pi 段（preamble、tools、rules、docs、project_context、cwd）和 Enso 的工具目录类段一律不取。
 * pi 渲染出的 `<skills>` 段也不拆：有没有、带不带路径取决于当时的读文件工具。
 * 技能目录由调用方每轮从 resourceLoader 现取，在这里另渲成 `<skills>`，优先级最低。
 *
 * 秘书 / Bot 的人设由 personaExtension 换进 pi 的开头角色段，那里不带标签，上面的取段认不出来；
 * 它由调用方从人设本身传进来，作为 `<role>` 段放在最前。
 */
import path from 'node:path';

/** 与 pi 的 CatalogSkill 同形。shared 不引用 agent，所以在这里另声明一份。 */
export interface EnsoAppendSkill {
  name: string;
  description: string;
  filePath: string;
  baseDir?: string;
  disableModelInvocation?: boolean;
}

const ADDENDUM = 'addendum';
const TAIL_SECTIONS = ['preset_tail', 'preset_boost'] as const;
/**
 * agy 在 128 KiB 截断 prompt；这段放在 session 级 append 或首轮指令里，留足余量。
 * 秘书规则约 27 KB，加上约 4 KB 的 addendum 要能整段放下，再给人设留些余地。
 */
export const AGY_SYSTEM_APPEND_MAX_BYTES = 40 * 1024;
/** role 以外的 Enso 段（addendum、预设尾段）最多这么多；没有 role 的会话就是原来的 16 KiB 上限 */
export const AGY_ENSO_SECTIONS_MAX_BYTES = 16 * 1024;
/** 技能目录自己的上限，并且只能用 role 与其它 Enso 段用剩的总预算 */
export const AGY_SKILLS_MAX_BYTES = 8 * 1024;
const SKILL_DESCRIPTION_MAX = 160;
const TRUNCATED = '[EnsoCode instructions truncated]';
/** 客户端身份句：不论出现在哪段，整行剥掉 */
const PI_IDENTITY = /running inside pi/i;
const SKILLS_INTRO = [
  'Skills are tested playbooks kept as SKILL.md files.',
  'When a request falls under a skill, read its SKILL.md with your file-read tool before starting the work.',
  'Relative paths inside a skill resolve against the directory that contains its SKILL.md.',
].join('\n');

/** pi 按 `<name>\n…\n</name>` 渲染具名段，标签各占一行 */
function sectionBody(prompt: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\n)<${name}>\\n([\\s\\S]*?)\\n</${name}>(?=\\n|$)`);
  return pattern.exec(prompt)?.[1];
}

function withoutIdentity(text: string): string {
  return text
    .split('\n')
    .filter((line) => !PI_IDENTITY.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/** 超出预算时按行截，末尾标明截断。各段按优先级排好再传进来，截掉的总是排在后面的段 */
function capped(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  const budget = limit - bytes(`\n${TRUNCATED}`);
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split('\n')) {
    const cost = bytes(line) + (kept.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return kept.length > 0 ? `${kept.join('\n')}\n${TRUNCATED}` : TRUNCATED;
}

/**
 * 从 pi 渲染出的当前系统提示词里取 EnsoCode 自有段，再附上调用方给的技能目录。没有就返回空串。
 * role 是会话的人设（秘书规则等），优先级最高：整段保留，从不截断，其余段在剩下的预算里按顺序让位。
 * 技能排在最后，只拿总预算里 role 和其它段用剩的部分，并且不超过 AGY_SKILLS_MAX_BYTES。
 */
export function ensoSystemAppend(
  systemPrompt: string,
  role = '',
  skills: readonly EnsoAppendSkill[] = []
): string {
  const prompt = systemPrompt.replace(/\r\n/g, '\n');
  const parts: string[] = [];
  const addendum = withoutIdentity(sectionBody(prompt, ADDENDUM) ?? '');
  if (addendum) parts.push(addendum);
  for (const name of TAIL_SECTIONS) {
    const body = withoutIdentity(sectionBody(prompt, name) ?? '');
    if (body) parts.push(`<${name}>\n${body}\n</${name}>`);
  }
  const rest = parts.join('\n\n');
  const lead = withoutIdentity(role.replace(/\r\n/g, '\n'));
  let base: string;
  if (!lead) {
    base = capped(rest, AGY_ENSO_SECTIONS_MAX_BYTES);
  } else if (!rest) {
    base = `<role>\n${lead}\n</role>`;
  } else {
    const pinned = `<role>\n${lead}\n</role>`;
    const room = Math.min(
      AGY_ENSO_SECTIONS_MAX_BYTES,
      AGY_SYSTEM_APPEND_MAX_BYTES - bytes(pinned) - 2
    );
    base = `${pinned}\n\n${capped(rest, room)}`;
  }
  const skillsRoom = Math.min(
    AGY_SKILLS_MAX_BYTES,
    AGY_SYSTEM_APPEND_MAX_BYTES - bytes(base) - (base ? 2 : 0)
  );
  const block = renderSkillsBlock(skills, skillsRoom);
  if (!block) return base;
  return base ? `${base}\n\n${block}` : block;
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, Math.max(0, max - 1))}…`;
}

function skillLine(skill: EnsoAppendSkill): string {
  const name = oneLine(skill.name, 10_000);
  const filePath = oneLine(skill.filePath, 10_000);
  const description = oneLine(skill.description, SKILL_DESCRIPTION_MAX);
  return description ? `- ${name} [${filePath}] — ${description}` : `- ${name} [${filePath}]`;
}

function wrapSkills(body: string): string {
  return `<skills>\n${body}\n</skills>`;
}

function visibleSkills(skills: readonly EnsoAppendSkill[]): EnsoAppendSkill[] {
  return skills.filter((item) => !item.disableModelInvocation);
}

/**
 * 列给模型的技能必须读得到：agy 的读文件走 fs/read_text_file，只放行这些根。
 * SKILL.md 放开所在目录（技能内相对路径按它解析）；单文件技能只放开文件本身，免得把它的上级目录整个放开。
 */
export function skillReadRoots(skills: readonly EnsoAppendSkill[]): string[] {
  const roots: string[] = [];
  const add = (root: string) => {
    if (!roots.includes(root)) roots.push(root);
  };
  for (const item of visibleSkills(skills)) {
    const fileDir = path.dirname(item.filePath);
    add(path.basename(item.filePath) === 'SKILL.md' ? fileDir : item.filePath);
    if (item.baseDir && item.baseDir !== fileDir) add(item.baseDir);
  }
  return roots;
}

/** 按名字排序后整行截断。放不下一整行，或没有任何可见技能时，不输出空标签。 */
function renderSkillsBlock(skills: readonly EnsoAppendSkill[], limit: number): string {
  if (limit <= 0) return '';
  const visible = visibleSkills(skills).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (visible.length === 0) return '';
  const rows = visible.map(skillLine);
  const kept: string[] = [];
  for (const row of rows) {
    if (bytes(wrapSkills([SKILLS_INTRO, ...kept, row].join('\n'))) > limit) break;
    kept.push(row);
  }
  if (kept.length === 0) return '';
  if (kept.length === rows.length) return wrapSkills([SKILLS_INTRO, ...kept].join('\n'));
  while (kept.length > 0) {
    const note = `[${rows.length - kept.length} more skills omitted]`;
    const block = wrapSkills([SKILLS_INTRO, ...kept, note].join('\n'));
    if (bytes(block) <= limit) return block;
    kept.pop();
  }
  return '';
}
