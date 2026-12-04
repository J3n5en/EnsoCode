import type { FileChangeHunk } from '@shared/types/fileChanges';
import { structuredPatch } from 'diff';

const NO_NEWLINE = '\\ No newline at end of file';

interface Line {
  body: string;
  nl: boolean;
}

interface Row {
  kind: 'context' | 'del' | 'add';
  body: string;
  nl: boolean;
}

function splitFile(text: string): Line[] {
  if (text === '') return [];
  const parts = text.split('\n');
  const ends = text.endsWith('\n');
  const lines: Line[] = [];
  const last = parts.length - 1;
  for (let index = 0; index < parts.length; index += 1) {
    if (index === last && parts[index] === '' && ends) break;
    lines.push({ body: parts[index] ?? '', nl: index < last || ends });
  }
  return lines;
}

function joinFile(lines: readonly Line[]): string {
  let out = '';
  for (const line of lines) {
    out += line.body;
    if (line.nl) out += '\n';
  }
  return out;
}

function parseRows(lines: readonly string[]): Row[] | null {
  const rows: Row[] = [];
  for (const line of lines) {
    if (line === NO_NEWLINE) {
      const prev = rows[rows.length - 1];
      if (!prev) return null;
      prev.nl = false;
      continue;
    }
    const prefix = line[0];
    if (prefix !== ' ' && prefix !== '-' && prefix !== '+') return null;
    rows.push({
      kind: prefix === ' ' ? 'context' : prefix === '-' ? 'del' : 'add',
      body: line.slice(1),
      nl: true,
    });
  }
  return rows;
}

/** 按 hunk 行号把 newText 精确还原成 oldText。上下文或 '+' 行对不上就返回 null。 */
export function revertHunks(newText: string, hunks: readonly FileChangeHunk[]): string | null {
  const file = splitFile(newText);
  const out: Line[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    if (!Number.isInteger(hunk.newStart) || hunk.newStart < 1) return null;
    const rows = parseRows(hunk.lines);
    if (!rows) return null;
    let oldCount = 0;
    let newCount = 0;
    for (const row of rows) {
      if (row.kind !== 'add') oldCount += 1;
      if (row.kind !== 'del') newCount += 1;
    }
    if (oldCount !== hunk.oldLines || newCount !== hunk.newLines) return null;
    const start = hunk.newStart - 1;
    if (start < cursor || start > file.length) return null;
    while (cursor < start) {
      const line = file[cursor];
      if (!line) return null;
      out.push(line);
      cursor += 1;
    }
    for (const row of rows) {
      if (row.kind === 'del') {
        out.push({ body: row.body, nl: row.nl });
        continue;
      }
      const line = file[cursor];
      if (!line || line.body !== row.body || line.nl !== row.nl) return null;
      cursor += 1;
      if (row.kind === 'context') out.push(line);
    }
  }
  while (cursor < file.length) {
    const line = file[cursor];
    if (!line) return null;
    out.push(line);
    cursor += 1;
  }
  return joinFile(out);
}

/** 不改 hunk 上的行号。old/new 行数为 0 时，展示用的头部按 unified diff 习惯减 1。 */
export function formatHunkPatch(filePath: string, hunks: readonly FileChangeHunk[]): string {
  const out = [`--- ${filePath}`, `+++ ${filePath}`];
  for (const hunk of hunks) {
    const oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart;
    const newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart;
    out.push(`@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`);
    out.push(...hunk.lines);
  }
  return `${out.join('\n')}\n`;
}

export function formatTextPatch(filePath: string, oldText: string, newText: string): string | null {
  const options = { context: 3, timeout: 100, maxEditLength: 4_096 };
  const patch = structuredPatch(filePath, filePath, oldText, newText, '', '', options);
  if (!patch || patch.hunks.length === 0) return null;
  return formatHunkPatch(filePath, patch.hunks);
}
