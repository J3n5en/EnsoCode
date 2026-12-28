export const RELEASE_NOTE_DOMAINS = [
  '会话',
  '界面',
  '设置',
  '远程画面',
  'Git',
  '智能体',
  '插件',
  'Windows',
  'macOS',
  'iOS',
  '其他',
] as const;

export type ReleaseNoteDomain = (typeof RELEASE_NOTE_DOMAINS)[number];

export interface ReleaseNotePrRef {
  number: number;
  url?: string;
}

export interface ReleaseNoteItem {
  /** 条目正文（不含结尾的 PR 引用） */
  text: string;
  domain: ReleaseNoteDomain;
  pr?: ReleaseNotePrRef;
}

export interface ReleaseNoteGroup {
  name: string;
  items: ReleaseNoteItem[];
}

export interface ParsedReleaseNotes {
  intro: string;
  groups: ReleaseNoteGroup[];
  trailing: string;
  /** 与内容无关的样板段落（内测版本说明、iOS 未签名 ipa 说明），只在底部折叠区展示 */
  buildInfo: string[];
}

const H1 = /^#(?!#)\s/;
const H2 = /^##(?!#)\s/;
const H3_OR_DEEPER = /^#{3,}\s/;
const GROUP_HEADING = /^(.+?)\s*[(（](\d+)[)）]\s*$/;
const LIST_ITEM = /^[-*] (.*)$/;

// 领域标签靠内容推导兜底；顺序决定优先级（先看条目前缀）。
const DOMAIN_KEYWORDS: [ReleaseNoteDomain, string[]][] = [
  [
    '远程画面',
    [
      '远程画面',
      '远程控屏',
      '远程桌面',
      '远程',
      '虚拟屏',
      '画面',
      '码率',
      '视频',
      '音频',
      '键盘',
      '鼠标',
      '剪贴板',
      '中继',
    ],
  ],
  ['Git', ['git', '提交', '分支', '历史', '引用', '徽标', 'diff', '工作区']],
  ['会话', ['会话', '对话', '消息', '聊天', '子代理', 'coworker', '话题', '压缩']],
  ['设置', ['设置', '偏好', '选项', '配置', '快捷键', '更新渠道']],
  ['智能体', ['智能体', 'agent', '模型', '提示词', '工具', '技能', '记忆']],
  ['插件', ['插件', 'plugin', 'mcp', '市场']],
  ['Windows', ['windows', 'nsis', '注册表', 'uac']],
  ['macOS', ['macos', 'squirrel', '公证', '签名', '钥匙串']],
  ['iOS', ['ios', 'testflight', 'ipa']],
  [
    '界面',
    [
      '界面',
      '主题',
      '布局',
      '侧栏',
      '侧边栏',
      '标题栏',
      '窗口',
      'ui',
      '图标',
      '字体',
      '弹窗',
      '面板',
      '菜单',
    ],
  ],
];

function isDomain(value: string): value is ReleaseNoteDomain {
  return (RELEASE_NOTE_DOMAINS as readonly string[]).includes(value);
}

export function deriveReleaseNoteDomain(text: string): ReleaseNoteDomain {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const colon = trimmed.search(/[：:]/);
  const prefix = (colon > 0 ? trimmed.slice(0, colon) : trimmed.slice(0, 12)).toLowerCase();
  for (const [domain, words] of DOMAIN_KEYWORDS) {
    if (words.some((word) => prefix.includes(word))) return domain;
  }
  for (const [domain, words] of DOMAIN_KEYWORDS) {
    if (words.some((word) => lower.includes(word))) return domain;
  }
  return '其他';
}

function isBuildInfo(text: string): boolean {
  const trimmed = text.trim();
  if (/^内测版本（预发布）/.test(trimmed) && trimmed.includes('自动构建')) return true;
  if (/^iOS：/.test(trimmed) && trimmed.includes('未签名') && /ipa/i.test(trimmed)) return true;
  return false;
}

interface RawParagraph {
  /** 纯文本，用于识别样板 */
  text: string;
  /** 渲染用（markdown 或 HTML 转成的 markdown 子集） */
  source: string;
}

interface RawLink {
  text: string;
  href?: string;
  title?: string;
}

interface RawItem {
  text: string;
  links?: RawLink[];
}

interface RawGroup {
  name: string;
  items: RawItem[];
}

function readAttr(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  const value = match?.[2] ?? match?.[3];
  return value === undefined ? undefined : decodeEntities(value);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function plainInner(inner: string): string {
  return decodeEntities(inner.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/** HTML 行内片段转成纯文本（或 markdown 子集）；收集 anchors 供 PR 号/领域解析 */
function inlineFromHtml(html: string, markdown: boolean): { text: string; links: RawLink[] } {
  const links: RawLink[] = [];
  let out = html.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, inner: string) => {
    const text = plainInner(inner);
    links.push({
      text,
      href: readAttr(attrs, 'href'),
      title: readAttr(attrs, 'title'),
    });
    return text;
  });
  out = out.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner: string) =>
    markdown ? `**${plainInner(inner)}**` : plainInner(inner)
  );
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) =>
    markdown ? `\`${plainInner(inner)}\`` : plainInner(inner)
  );
  out = out.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner: string) =>
    markdown ? `*${plainInner(inner)}*` : plainInner(inner)
  );
  out = out.replace(/<br\s*\/?>/gi, ' ');
  out = out.replace(/<[^>]+>/g, '');
  return { text: decodeEntities(out).replace(/\s+/g, ' ').trim(), links };
}

function finalizeItem(raw: RawItem): ReleaseNoteItem {
  let text = raw.text.trim();
  let pr: ReleaseNotePrRef | undefined;
  let explicitDomain: ReleaseNoteDomain | undefined;

  // 结尾的 PR 引用：markdown 链接（可带 domain title）或纯文本（#N）/ (#N)
  const linkTrailer = /[（(]\s*\[#(\d+)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)\s*[)）]\s*$/.exec(
    text
  );
  const plainTrailer = /[（(]\s*#(\d+)\s*[)）]\s*$/.exec(text);

  if (linkTrailer) {
    pr = { number: Number(linkTrailer[1]), url: linkTrailer[2] };
    if (linkTrailer[3] && isDomain(linkTrailer[3])) explicitDomain = linkTrailer[3];
    text = text.slice(0, linkTrailer.index).trim();
  } else if (plainTrailer) {
    const number = Number(plainTrailer[1]);
    const link = raw.links?.find((item) => item.text === `#${number}`);
    pr = { number, ...(link?.href ? { url: link.href } : {}) };
    if (link?.title && isDomain(link.title)) explicitDomain = link.title;
    text = text.slice(0, plainTrailer.index).trim();
  }

  const item: ReleaseNoteItem = {
    text,
    domain: explicitDomain ?? deriveReleaseNoteDomain(text),
  };
  if (pr) item.pr = pr;
  return item;
}

function assemble(
  pre: RawParagraph[],
  rawGroups: RawGroup[],
  post: RawParagraph[]
): ParsedReleaseNotes | null {
  const buildInfo: string[] = [];
  const nonBuildPre: string[] = [];
  const nonBuildPost: string[] = [];
  for (const para of pre) {
    if (isBuildInfo(para.text)) buildInfo.push(para.source);
    else if (para.text) nonBuildPre.push(para.source);
  }
  for (const para of post) {
    if (isBuildInfo(para.text)) buildInfo.push(para.source);
    else if (para.text) nonBuildPost.push(para.source);
  }
  const groups: ReleaseNoteGroup[] = [];
  for (const group of rawGroups) {
    const items = group.items.map(finalizeItem).filter((item) => item.text.length > 0);
    if (items.length === 0) continue;
    groups.push({ name: group.name, items });
  }
  if (groups.length === 0) return null;
  return {
    intro: nonBuildPre.join('\n\n').trim(),
    groups,
    trailing: nonBuildPost.join('\n\n').trim(),
    buildInfo,
  };
}

function parseMarkdownBody(text: string): ParsedReleaseNotes | null {
  const lines = text.split('\n');
  const pre: RawParagraph[] = [];
  const post: RawParagraph[] = [];
  const rawGroups: RawGroup[] = [];
  let current: RawGroup | null = null;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const joined = paragraph.join('\n').trim();
    paragraph = [];
    if (!joined) return;
    const target = current ? post : pre;
    target.push({ text: joined.replace(/\s+/g, ' '), source: joined });
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.trim() === '') {
      flushParagraph();
      continue;
    }
    if (H1.test(line) || H3_OR_DEEPER.test(line)) return null;
    if (H2.test(line)) {
      flushParagraph();
      const heading = line.replace(/^##\s+/, '');
      const match = GROUP_HEADING.exec(heading);
      if (!match) return null;
      current = { name: match[1].trim(), items: [] };
      rawGroups.push(current);
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flushParagraph();
      if (current) {
        current.items.push({ text: item[1] });
      } else {
        paragraph.push(line);
      }
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  return assemble(pre, rawGroups, post);
}

function parseHtmlBody(html: string): ParsedReleaseNotes | null {
  const BLOCK = /<(h[1-6]|p|ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  const pre: RawParagraph[] = [];
  const post: RawParagraph[] = [];
  const rawGroups: RawGroup[] = [];
  let current: RawGroup | null = null;
  let match: RegExpExecArray | null = BLOCK.exec(html);
  if (!match) return null;
  while (match) {
    const tag = match[1].toLowerCase();
    const inner = match[2];
    if (tag === 'h1' || (tag !== 'h2' && tag.startsWith('h'))) return null;
    if (tag === 'h2') {
      const heading = inlineFromHtml(inner, false).text;
      const header = GROUP_HEADING.exec(heading);
      if (!header) return null;
      current = { name: header[1].trim(), items: [] };
      rawGroups.push(current);
    } else if (tag === 'p') {
      const plain = inlineFromHtml(inner, false).text;
      const source = inlineFromHtml(inner, true).text;
      const para = { text: plain, source };
      if (current) post.push(para);
      else pre.push(para);
    } else {
      if (!current) return null;
      const li = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      let itemMatch: RegExpExecArray | null = li.exec(inner);
      while (itemMatch) {
        const inline = inlineFromHtml(itemMatch[1], false);
        current.items.push({ text: inline.text, links: inline.links });
        itemMatch = li.exec(inner);
      }
    }
    match = BLOCK.exec(html);
  }
  return assemble(pre, rawGroups, post);
}

/**
 * 只认 CI 的分组更新说明，输入可以是 GitHub release body（markdown），
 * 也可以是 App 从 GitHub Atom feed 实际收到的 HTML（releaseNotes）。
 * 碰不到这个形状就返回 null，渲染层回退整段原文。
 * 组标题需 `## 名称 (N)`（ASCII 或全角括号）；条目数以实际条目为准，允许标题数字不一致。
 */
export function parseGroupedReleaseNotes(body: string): ParsedReleaseNotes | null {
  const text = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.trim() === '') return null;
  if (/<(?:p|h[1-6]|ul|ol)\b/i.test(text)) return parseHtmlBody(text);
  return parseMarkdownBody(text);
}
