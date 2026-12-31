import { ExternalLink, FileCode2, FileText, Folder, Globe, Search } from 'lucide-react';
import { type ReactNode, useMemo } from 'react';
import { useI18n } from '@/i18n';
import { stripAnsi } from '@/lib/terminalText';
import { cn } from '@/lib/utils';

export type SearchWebToolKind = 'grep' | 'find' | 'ls' | 'web_search' | 'web_fetch';

export function getSearchWebToolKind(name: string): SearchWebToolKind | null {
  switch (name) {
    case 'grep':
    case 'grep_search':
      return 'grep';
    case 'find':
    case 'find_by_name':
      return 'find';
    case 'ls':
      return 'ls';
    case 'web_search':
      return 'web_search';
    case 'web_fetch':
      return 'web_fetch';
    default:
      return null;
  }
}

export interface GrepLine {
  line: number;
  content: string;
  isContext: boolean;
}

export interface GrepFileGroup {
  path: string;
  matches: GrepLine[];
}

export interface ParsedGrepOutput {
  groups: GrepFileGroup[];
  totalMatches: number;
  notes: string[];
}

/** 解析 rg / grep 输出的 `file:line: content` 与 `file-line- content` 上下文行 */
export function parseGrepOutput(raw: string): ParsedGrepOutput {
  const clean = stripAnsi(raw);
  const lines = clean.split(/\r?\n/u);
  const byFile = new Map<string, GrepFileGroup>();
  const notes: string[] = [];
  let totalMatches = 0;

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    if (rawLine.trim() === '--') continue;
    // 匹配 file:123: code 或 file-123- code（兼容 Windows 盘符 C:\...）
    const match = rawLine.match(/^((?:[A-Za-z]:)?[^:\n]+?):(\d+):(.*)$/u);
    if (match) {
      const [, filePath, lineStr, content] = match;
      let group = byFile.get(filePath);
      if (!group) {
        group = { path: filePath, matches: [] };
        byFile.set(filePath, group);
      }
      group.matches.push({ line: Number(lineStr), content, isContext: false });
      totalMatches += 1;
      continue;
    }
    const ctxMatch = rawLine.match(/^((?:[A-Za-z]:)?[^-\n]+?)-(\d+)-(.*)$/u);
    if (ctxMatch) {
      const [, filePath, lineStr, content] = ctxMatch;
      let group = byFile.get(filePath);
      if (!group) {
        group = { path: filePath, matches: [] };
        byFile.set(filePath, group);
      }
      group.matches.push({ line: Number(lineStr), content, isContext: true });
      continue;
    }
    notes.push(rawLine);
  }

  return { groups: [...byFile.values()], totalMatches, notes };
}

/** 从 grep 工具摘要中提取被引号包裹的查询词（如 `"usesToolCard" in src/renderer`） */
export function extractGrepQuery(summary?: string): string | null {
  if (!summary) return null;
  const quoted = summary.match(/^["'`](.+?)["'`]/u);
  if (quoted?.[1] && quoted[1].length >= 2) return quoted[1];
  return null;
}

function highlightQuery(text: string, query: string | null): ReactNode {
  if (!query) return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const idx = lowerText.indexOf(lowerQuery);
  if (idx === -1) return text;

  const parts: ReactNode[] = [];
  let cursor = 0;
  let pos = idx;
  while (pos !== -1) {
    if (pos > cursor) parts.push(text.slice(cursor, pos));
    parts.push(
      <mark key={pos} className="rounded-xs bg-warning/25 px-0.5 text-foreground">
        {text.slice(pos, pos + query.length)}
      </mark>
    );
    cursor = pos + query.length;
    pos = lowerText.indexOf(lowerQuery, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function splitPath(filePath: string): { dir: string; base: string } {
  const trimmed = filePath.replace(/\/+$/u, '');
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (sep < 0) return { dir: '', base: filePath };
  return { dir: filePath.slice(0, sep + 1), base: filePath.slice(sep + 1) };
}

export interface WebSearchItem {
  index: number;
  title: string;
  url: string;
  host: string;
  snippet?: string;
}

function extractHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, '');
  } catch {
    return url;
  }
}

/** 解析常见网页搜索文本格式：编号+标题+URL、Markdown 链接或分段条目 */
export function parseWebSearchOutput(raw: string): { items: WebSearchItem[]; notes: string[] } {
  const clean = stripAnsi(raw);
  const lines = clean.split(/\r?\n/u);
  const items: WebSearchItem[] = [];
  const notes: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    // 格式 1: `1. [Title](https://...)` 或 `- [Title](https://...)`
    const mdLink = line.match(
      /^(?:(\d+)[.)]\s+|[-*]\s+)?\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(?:\s*[-—–:]\s*(.*))?$/u
    );
    if (mdLink) {
      const [, num, title, url, tail] = mdLink;
      items.push({
        index: num ? Number(num) : items.length + 1,
        title: title.trim(),
        url,
        host: extractHost(url),
        ...(tail?.trim() ? { snippet: tail.trim() } : {}),
      });
      continue;
    }

    // 格式 2: `1. Title — https://...` 或 `1. Title - https://...`
    const dashLink = line.match(
      /^(?:(\d+)[.)]\s+|[-*]\s+)?(.+?)\s+(?:—|–|-|\|)\s+(https?:\/\/\S+)$/u
    );
    if (dashLink) {
      const [, num, title, url] = dashLink;
      items.push({
        index: num ? Number(num) : items.length + 1,
        title: title.trim(),
        url,
        host: extractHost(url),
      });
      continue;
    }

    // 格式 3: 单独一行的 URL，如果紧跟在一条刚解析但无 URL 的标题后面或前一行像标题
    const bareUrl = line.match(/^(https?:\/\/\S+)$/u);
    if (bareUrl && notes.length > 0 && items.length < 30) {
      const prevTitle = notes.pop() ?? bareUrl[1];
      const numMatch = prevTitle.match(/^(\d+)[.)]\s+(.*)$/u);
      items.push({
        index: numMatch ? Number(numMatch[1]) : items.length + 1,
        title: (numMatch ? numMatch[2] : prevTitle).trim(),
        url: bareUrl[1],
        host: extractHost(bareUrl[1]),
      });
      continue;
    }

    // 如果上一条刚解析出来，且当前行不是新编号也不是 URL，视为该条的摘要行
    if (items.length > 0 && !/^\d+[.)]\s+/u.test(line) && !/^https?:\/\//u.test(line)) {
      const prev = items[items.length - 1];
      prev.snippet = prev.snippet ? `${prev.snippet} ${line}` : line;
      continue;
    }

    notes.push(line);
  }

  return { items, notes };
}

function GrepOutputView({ output, summary }: { output: string; summary?: string }) {
  const { t } = useI18n();
  const parsed = useMemo(() => parseGrepOutput(output), [output]);
  const query = useMemo(() => extractGrepQuery(summary), [summary]);

  if (parsed.groups.length === 0) {
    return (
      <pre className="px-3 py-2 font-mono text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
        {stripAnsi(output)}
      </pre>
    );
  }

  return (
    <div data-enso="grep-output" className="border-t border-border/50 bg-muted/15 text-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-muted/25 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Search className="h-3 w-3 shrink-0" />
          <span className="tabular-nums">
            {t('{{hits}} matches in {{files}} files', {
              hits: parsed.totalMatches,
              files: parsed.groups.length,
            })}
          </span>
        </span>
        {query && (
          <code className="max-w-[45%] truncate rounded bg-warning/15 px-1.5 py-0.2 font-mono text-[10.5px] text-foreground">
            {query}
          </code>
        )}
      </div>
      <div className="divide-y divide-border/40">
        {parsed.groups.map((group) => {
          const { dir, base } = splitPath(group.path);
          const hitCount = group.matches.filter((m) => !m.isContext).length;
          return (
            <div key={group.path} className="py-1.5">
              <div className="flex items-center gap-1.5 px-3 pb-1 text-[11px]">
                <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate font-mono" title={group.path}>
                  {dir && <span className="text-muted-foreground">{dir}</span>}
                  <span className="font-medium text-foreground">{base}</span>
                </span>
                <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.2 text-[10px] tabular-nums text-muted-foreground">
                  {hitCount}
                </span>
              </div>
              <div className="space-y-0.5 font-mono text-[11.5px] leading-relaxed">
                {group.matches.map((m, idx) => (
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: 同文件行号在上下文/多次命中中可能相邻出现
                    key={`${m.line}-${idx}`}
                    className={cn(
                      'grid grid-cols-[2.75rem_1fr] gap-2 px-3 py-0.5',
                      m.isContext ? 'text-muted-foreground/75' : 'text-foreground/90'
                    )}
                  >
                    <span className="select-none text-right tabular-nums text-[10.5px] text-muted-foreground/75">
                      {m.line}
                    </span>
                    <span className="min-w-0 break-all whitespace-pre-wrap">
                      {m.isContext
                        ? m.content.trimStart()
                        : highlightQuery(m.content.trimStart(), query)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {parsed.notes.length > 0 && (
        <div className="border-t border-border/40 bg-muted/20 px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
          {parsed.notes.join('\n')}
        </div>
      )}
    </div>
  );
}

function FileListOutputView({ output }: { output: string }) {
  const { t } = useI18n();
  const entries = useMemo(() => {
    const lines = stripAnsi(output)
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines;
  }, [output]);

  if (entries.length === 0) {
    return (
      <pre className="px-3 py-2 font-mono text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
        {stripAnsi(output)}
      </pre>
    );
  }

  return (
    <div data-enso="file-list-output" className="border-t border-border/50 bg-muted/15 text-xs">
      <div className="flex items-center gap-1.5 border-b border-border/40 bg-muted/25 px-3 py-1 text-[11px] text-muted-foreground">
        <Folder className="h-3 w-3 shrink-0" />
        <span className="tabular-nums">{t('{{count}} items', { count: entries.length })}</span>
      </div>
      <ul className="divide-y divide-border/30 py-0.5 font-mono text-[11.5px]">
        {entries.map((entry, idx) => {
          const isDir = entry.endsWith('/');
          const { dir, base } = splitPath(entry);
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: 列表条目可能包含非唯一辅助行
              key={`${entry}-${idx}`}
              className="flex min-w-0 items-center gap-2 px-3 py-1"
            >
              {isDir ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-info" />
              ) : (
                <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 truncate" title={entry}>
                {dir && <span className="text-muted-foreground">{dir}</span>}
                <span className={cn(isDir ? 'font-medium text-foreground' : 'text-foreground/90')}>
                  {base}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function WebSearchOutputView({ output }: { output: string }) {
  const { t } = useI18n();
  const parsed = useMemo(() => parseWebSearchOutput(output), [output]);

  if (parsed.items.length === 0) {
    return (
      <pre className="px-3 py-2 font-mono text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
        {stripAnsi(output)}
      </pre>
    );
  }

  return (
    <div data-enso="web-search-output" className="border-t border-border/50 bg-muted/15 text-xs">
      <div className="flex items-center gap-1.5 border-b border-border/40 bg-muted/25 px-3 py-1 text-[11px] text-muted-foreground">
        <Globe className="h-3 w-3 shrink-0" />
        <span className="tabular-nums">
          {t('{{count}} results', { count: parsed.items.length })}
        </span>
      </div>
      <ol className="divide-y divide-border/40">
        {parsed.items.map((item) => (
          <li key={`${item.index}-${item.url}`} className="px-3 py-2">
            <div className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium tabular-nums text-muted-foreground">
                {item.index}
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <a
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex max-w-full items-center gap-1 font-medium text-foreground hover:text-primary hover:underline"
                >
                  <span className="truncate">{item.title}</span>
                  <ExternalLink className="h-3 w-3 shrink-0 opacity-60" />
                </a>
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span className="shrink-0 rounded bg-muted/80 px-1.5 py-0.2 font-mono text-[10px] text-foreground/80">
                    {item.host}
                  </span>
                  <span className="min-w-0 truncate font-mono text-[10.5px] opacity-80">
                    {item.url}
                  </span>
                </div>
                {item.snippet && (
                  <p className="pt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">
                    {item.snippet}
                  </p>
                )}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {parsed.notes.length > 0 && (
        <div className="border-t border-border/40 bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground">
          {parsed.notes.join('\n')}
        </div>
      )}
    </div>
  );
}

function WebFetchOutputView({ output, summary }: { output: string; summary?: string }) {
  const clean = stripAnsi(output);
  const lineCount = clean ? clean.split(/\r?\n/u).length : 0;
  const url = summary && /^https?:\/\//u.test(summary.trim()) ? summary.trim() : null;

  return (
    <div data-enso="web-fetch-output" className="border-t border-border/50 bg-muted/15 text-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-muted/25 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Globe className="h-3 w-3 shrink-0" />
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="truncate font-mono text-primary hover:underline"
            >
              {url}
            </a>
          ) : (
            <span className="truncate font-mono">{summary || 'web_fetch'}</span>
          )}
        </span>
        <span className="shrink-0 tabular-nums">{lineCount}L</span>
      </div>
      <pre className="px-3 py-2 font-mono text-[11.5px] leading-relaxed text-foreground/85 whitespace-pre-wrap">
        {clean}
      </pre>
    </div>
  );
}

/** 检索与联网工具（grep / find / ls / web_search / web_fetch）的结构化人类可读视图 */
export function SearchWebOutput({
  kind,
  output,
  summary,
}: {
  kind: SearchWebToolKind;
  output: string;
  summary?: string;
}) {
  if (kind === 'grep') return <GrepOutputView output={output} summary={summary} />;
  if (kind === 'find' || kind === 'ls') return <FileListOutputView output={output} />;
  if (kind === 'web_search') return <WebSearchOutputView output={output} />;
  return <WebFetchOutputView output={output} summary={summary} />;
}
