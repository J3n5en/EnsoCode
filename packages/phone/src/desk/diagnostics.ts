import { formatLinkDropLines, type LinkDropEntry } from './linkDropJournal';

/** 诊断文本：用户从设备抽屉复制发给开发者，排查手机上的卡顿 */
export function formatDiagnostics(input: {
  now: number;
  bornAt: number;
  build: string;
  shellVersion?: string;
  userAgent: string;
  visibility: string;
  link: unknown;
  trace: readonly string[];
  linkDrops?: readonly LinkDropEntry[];
}): string {
  const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23);
  const lines = input.trace.map((line) => {
    const match = /^(\d+) (.*)$/.exec(line);
    if (!match) return line;
    const offset = Number(match[1]);
    return `${clock(input.bornAt + offset)} +${offset}ms ${match[2]}`;
  });
  const sections = [
    `EnsoCode 诊断 ${new Date(input.now).toISOString()}`,
    // host = 电脑端版本（desk meta）；phone = 这个手机页面自己的 commit。原生 App 内置页面，二者可能不同代
    `host ${input.build || '-'} · phone ${input.shellVersion || '-'} · ${input.visibility}`,
    input.userAgent,
    `页面已运行 ${Math.round((input.now - input.bornAt) / 1000)}s`,
    `link ${JSON.stringify(input.link)}`,
  ];
  if (input.linkDrops && input.linkDrops.length > 0) {
    sections.push('--- link drops (UTC) ---', ...formatLinkDropLines(input.linkDrops));
  }
  sections.push('--- trace (UTC) ---', ...lines);
  return sections.join('\n');
}
