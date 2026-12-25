import type { YearInReviewOverview, YearReview } from './types';

/** 链接（含不写协议的 github.com/…，但 Next.js/React 不是）和本机路径里带着仓库名、组织名和用户名 */
const URL_RE =
  /\b(?:https?|ssh|git):\/\/[^\s"'”」』）)，。；、<>]+|\bgit@[^\s"'”」』）)，。；、<>]+|\b(?:[a-z0-9-]+\.)+(?!(?:[cm]?[jt]sx?|json|md|py|go|rs|css|html)\/)[a-z]{2,}(?::\d+)?\/[^\s"'”」』）)，。；、<>]+/gi;
const LOCAL_PATH_RE =
  /(?:~|\/(?:Users|home|root|Volumes|opt|var|private|tmp|mnt|srv|data|workspaces?))\/[^\s"'”」』）)，。；、<>]+|\b[A-Za-z]:[\\/][^\s"'”」』）)，。；、<>]+/g;
/** owner/repo 写法：仓库名换掉后，前面的组织名也去掉 */
const OWNER_RE = /[\w.-]+\/(?=Project #\d)/g;
/** 文案里写出来的金额 */
const MONEY_RE =
  /(?:US)?[$¥￥€£]\s?\d[\d,.]*(?:\s?(?:[kKmMbB]\b|[万亿]))?|\d[\d,.]*\s?[kKmMbB万亿]?\s?(?:美元|美金|美刀|人民币|元(?!组|素)|刀|块钱|USD\b|CNY\b|RMB\b|dollars?\b)/g;
const ASCII_WORD = /[A-Za-z0-9]/;

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter(Boolean);
}

/** 忽略大小写和分隔符：enso-code、EnsoCode、enso code 视为同一个名字 */
function canonical(name: string): string {
  return words(name).join('').toLowerCase();
}

function namePattern(name: string): string {
  const parts = words(name);
  const body = parts.map((part) => part.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('[-_.\\s]*');
  const last = parts[parts.length - 1];
  const before = ASCII_WORD.test(parts[0][0]) ? '(?<![A-Za-z0-9])' : '';
  const after = ASCII_WORD.test(last[last.length - 1]) ? '(?![A-Za-z0-9])' : '';
  return `${before}${body}${after}`;
}

function buildLabels(overview: YearInReviewOverview): Map<string, string> {
  const labels = new Map<string, string>();
  overview.byProject.forEach(({ project }, index) => {
    for (const name of [project, ...(overview.projectFolders[project] ?? [])]) {
      const key = canonical(name);
      if (key && !labels.has(key)) labels.set(key, `Project #${index + 1}`);
    }
  });
  return labels;
}

/**
 * 遮掉总结里的项目名（连同链接、本机路径）和金额。不只是单独的字段，
 * 片名、章节、引语、小票这些成段文字里也会出现。项目编号按用量排名，各页一致。
 */
export function redactReview(
  { overview, story }: YearReview,
  hide: { project: boolean; cost: boolean }
): YearReview {
  const labels = buildLabels(overview);
  const names = [
    ...new Set(
      overview.byProject.flatMap(({ project }) => [
        project,
        ...(overview.projectFolders[project] ?? []),
      ])
    ),
  ]
    .filter((name) => canonical(name))
    .sort((a, b) => b.length - a.length);
  // 合成一条正则一次替换完，免得名叫 project 的项目把刚换上的编号再换一遍
  const nameRe =
    hide.project && names.length > 0 ? new RegExp(names.map(namePattern).join('|'), 'gi') : null;

  const text = (value: string): string => {
    const priced = hide.cost ? value.replace(MONEY_RE, '•••') : value;
    if (!hide.project) return priced;
    const stripped = priced.replace(URL_RE, '[link]').replace(LOCAL_PATH_RE, '[path]');
    if (!nameRe) return stripped;
    return stripped
      .replace(nameRe, (hit) => labels.get(canonical(hit)) ?? 'Project')
      .replace(OWNER_RE, '');
  };
  /** 单独的项目字段：认不出的名字（模型自己写的）也不能原样放出去 */
  const project = (value: string): string =>
    value && hide.project ? (labels.get(canonical(value)) ?? 'Project') : value;
  const deep = <T>(value: T): T => {
    if (typeof value === 'string') return text(value) as T;
    if (Array.isArray(value)) return value.map(deep) as T;
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === 'project' && typeof item === 'string' ? project(item) : deep(item),
      ])
    ) as T;
  };

  const { modelId, providerId, tone } = story;
  return {
    story: { ...deep(story), modelId, providerId, tone },
    overview: {
      ...overview,
      firstMessage: deep(overview.firstMessage),
      latestNight: deep(overview.latestNight),
      longestSession: deep(overview.longestSession),
      byProject: overview.byProject.map((row, index) => ({
        ...row,
        project: hide.project ? `Project #${index + 1}` : row.project,
      })),
      moments: deep(overview.moments),
      topPhrases: deep(overview.topPhrases),
      promptEvolution: deep(overview.promptEvolution),
      projectFolders: hide.project ? {} : overview.projectFolders,
    },
  };
}
