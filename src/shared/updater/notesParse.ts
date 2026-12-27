export interface ReleaseNoteGroup {
  name: string;
  items: string[];
}

export interface ParsedReleaseNotes {
  intro: string;
  groups: ReleaseNoteGroup[];
  trailing: string;
}

const H1 = /^#(?!#)\s/;
const H2 = /^##(?!#)\s/;
const H3_OR_DEEPER = /^#{3,}\s/;
const GROUP_HEADING = /^##\s+(.+?)\s*[(（](\d+)[)）]\s*$/;
const LIST_ITEM = /^[-*] (.*)$/;

/**
 * 只认 CI 的分组更新说明。碰不到这个形状就返回 null，渲染层回退整段原文。
 * 组标题必须是 `## 名称 (N)`（ASCII 或全角括号），且 N 等于该组 `- ` / `* ` 条目数。
 */
export function parseGroupedReleaseNotes(body: string): ParsedReleaseNotes | null {
  const text = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.trim() === '') return null;

  const lines = text.split('\n');
  if (lines.some((line) => H1.test(line) || H3_OR_DEEPER.test(line))) return null;

  const introLines: string[] = [];
  let index = 0;
  while (index < lines.length && !H2.test(lines[index])) {
    introLines.push(lines[index]);
    index += 1;
  }
  if (index >= lines.length) return null;

  const groups: ReleaseNoteGroup[] = [];
  while (index < lines.length && H2.test(lines[index])) {
    const header = GROUP_HEADING.exec(lines[index]);
    const name = header?.[1].trim() ?? '';
    const count = header ? Number(header[2]) : Number.NaN;
    if (!name || !Number.isInteger(count) || count < 1) return null;
    index += 1;

    const items: string[] = [];
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() === '') {
        index += 1;
        continue;
      }
      const item = LIST_ITEM.exec(line);
      if (!item) break;
      items.push(item[1]);
      index += 1;
    }
    if (items.length !== count) return null;
    groups.push({ name, items });
  }
  if (groups.length === 0) return null;

  const trailingLines = lines.slice(index);
  if (trailingLines.some((line) => H2.test(line))) return null;
  return {
    intro: introLines.join('\n').trim(),
    groups,
    trailing: trailingLines.join('\n').trim(),
  };
}
