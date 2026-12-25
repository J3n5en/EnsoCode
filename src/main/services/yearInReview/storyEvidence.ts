import type {
  YearInReviewStory,
  YearMoment,
  YearStoryChapter,
  YearStoryQuote,
} from '@shared/yearInReview/types';
import {
  type ArchivedUserUtterance,
  formatMonthDayTime,
  type LongestSession,
  type YearSessionArchive,
} from './sessionArchive';

/** 太短的片段几乎能在任何一句话里找到，只认整句相同 */
const MIN_PARTIAL_CHARS = 4;

function comparable(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s"'“”‘’「」『』《》…]+/g, '')
    .replace(/[.。!?,;，；]+$/, '');
}

type Evidence = Array<{ key: string; source: ArchivedUserUtterance }>;

function findSource(evidence: Evidence, quote: string): ArchivedUserUtterance | null {
  const key = comparable(quote);
  if (!key) return null;
  const hit = evidence.find(
    (item) => item.key === key || (key.length >= MIN_PARTIAL_CHARS && item.key.includes(key))
  );
  return hit?.source ?? null;
}

/** 模型只写标题和文案；原话、日期、项目按它引用的 id 由代码填，同一处只讲一次，没有出处的不标 */
function evidencedChapters(
  story: YearInReviewStory,
  moments: readonly YearMoment[],
  longest: readonly LongestSession[]
): YearStoryChapter[] {
  const sources = [
    ...moments.map(({ id, ts, dateLabel, project, quote }) => ({
      ts,
      facts: { momentId: id, monthLabel: dateLabel, project, quote },
    })),
    ...longest.map(({ id, date, project }) => ({
      ts: null,
      facts: { momentId: id, monthLabel: date, project },
    })),
  ];
  const used = new Set<string>();
  const scenes = story.chapters.map(({ momentId, title, summary }) => {
    const source = sources.find((s) => s.facts.momentId === momentId);
    if (!source || used.has(source.facts.momentId)) {
      return { ts: null, chapter: { title, summary, monthLabel: String(story.year) } };
    }
    used.add(source.facts.momentId);
    return { ts: source.ts, chapter: { title, summary, ...source.facts } };
  });
  if (scenes.every((scene) => scene.ts !== null)) {
    scenes.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  }
  return scenes.map((scene) => scene.chapter);
}

/**
 * 以「你说过」的名义展示的内容必须能在用户原话里找到，找不到就退回本地统计版。
 * 引语的日期和项目以原话为准，不信模型写的。
 */
export function keepEvidencedStory(
  story: YearInReviewStory,
  fallback: YearInReviewStory,
  archive: YearSessionArchive,
  moments: readonly YearMoment[],
  longest: readonly LongestSession[]
): YearInReviewStory {
  const evidence = archive.utterances.map((source) => ({ key: comparable(source.text), source }));

  const quotes = story.memorableQuotes.flatMap((item): YearStoryQuote[] => {
    const source = findSource(evidence, item.quote);
    if (!source) return [];
    return [{ ...item, date: formatMonthDayTime(source.ts), project: source.project }];
  });
  const sample = (text: string, local: string) => (findSource(evidence, text) ? text : local);

  return {
    ...story,
    // 模型没写分幕时用的是本地统计版，日期和项目本来就是代码填的
    chapters:
      story.chapters === fallback.chapters
        ? fallback.chapters
        : evidencedChapters(story, moments, longest),
    memorableQuotes: quotes,
    evolutionEarlySample: sample(story.evolutionEarlySample, fallback.evolutionEarlySample),
    evolutionLateSample: sample(story.evolutionLateSample, fallback.evolutionLateSample),
  };
}
