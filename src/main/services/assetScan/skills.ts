import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

const HOME = os.homedir();

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  /** 分组展示名：应用名或插件名 */
  groupName: string;
}

export function displayPath(target: string): string {
  const relative = path.relative(HOME, target);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    return `~/${relative.split(path.sep).join('/')}`;
  }
  return target;
}

/** 解析 SKILL.md 头部的 YAML frontmatter */
function readFrontmatter(file: string): Record<string, unknown> | null {
  const raw = fs.readFileSync(file, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return null;
  try {
    const parsed = parseYaml(match[1]);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** root 为第 0 层，root/<collection>/<skill> 为第 2 层 */
const MAX_SKILL_DEPTH = 4;

function statOrNull(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/** 真实路径用于去重与查环；读不到（悬空链接、目录在扫描途中消失）时当作没有这一项 */
function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/** 可下钻的子目录（statSync 跟随 symlink），与 pi 一样跳过隐藏项和 node_modules；读不了的目录视为空 */
function childDirs(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith('.') && name !== 'node_modules')
    .sort()
    .map((name) => path.join(dir, name))
    .filter((child) => statOrNull(child)?.isDirectory());
}

/**
 * 扫描一个 skills 根目录，规则同 pi：含 SKILL.md 的目录即一个技能且不再下钻，
 * 否则递归子目录，所以合集 root/<collection>/<skill> 也能发现。
 */
export function readSkillsRoot(root: string, groupName: string): DiscoveredSkill[] {
  if (!fs.existsSync(root)) return [];
  const skills: DiscoveredSkill[] = [];
  const registered = new Set<string>();

  const walk = (dir: string, level: number, ancestors: string[]): void => {
    const real = realOrNull(dir);
    if (!real) return;
    if (ancestors.includes(real)) return;
    const skillFile = path.join(dir, 'SKILL.md');
    if (statOrNull(skillFile)?.isFile()) {
      if (registered.has(real)) return;
      registered.add(real);
      const meta = readFrontmatter(skillFile);
      skills.push({
        name: asText(meta?.name) || path.basename(dir),
        description: asText(meta?.description),
        path: dir,
        groupName,
      });
      return;
    }
    if (level === MAX_SKILL_DEPTH) return;
    for (const child of childDirs(dir)) walk(child, level + 1, [...ancestors, real]);
  };

  const rootReal = realOrNull(root);
  if (!rootReal) return skills;
  for (const child of childDirs(root)) walk(child, 1, [rootReal]);
  return skills;
}
