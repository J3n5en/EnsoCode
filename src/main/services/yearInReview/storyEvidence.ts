import type { YearInReviewStory, YearMoment, YearStoryQuote } from '@shared/yearInReview/types';
import {
  type ArchivedUserUtterance,
  formatMonthDayTime,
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

/**
 * 以「你说过」的名义展示的内容必须能在用户原话里找到，找不到就退回本地统计版。
 * 引语的日期和项目以原话为准，不信模型写的。
 */
export function keepEvidencedStory(
  story: YearInReviewStory,
  fallback: YearInReviewStory,
  archive: YearSessionArchive,
  moments: readonly YearMoment[]
): YearInReviewStory {
  const evidence = archive.utterances.map((source) => ({ key: comparable(source.text), source }));

  const quotes = story.memorableQuotes.flatMap((item): YearStoryQuote[] => {
    const source = findSource(evidence, item.quote);
    if (!source) return [];
    return [{ ...item, date: formatMonthDayTime(source.ts), project: source.project }];
  });
  const sample = (text: string, local: string) => (findSource(evidence, text) ? text : local);

  // 每一幕对应的时刻由代码填原话和日期；同一时刻只讲一次
  const used = new Set<string>();
  const chapters = story.chapters.map(({ momentId, quote: _written, ...chapter }) => {
    const moment = moments.find((m) => m.id === momentId && !used.has(m.id));
    if (!moment) return { ts: null, chapter };
    used.add(moment.id);
    const { id, quote, dateLabel, project, ts } = moment;
    return { ts, chapter: { ...chapter, momentId: id, quote, monthLabel: dateLabel, project } };
  });
  if (chapters.every((item) => item.ts !== null)) {
    chapters.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  }

  return {
    ...story,
    chapters: chapters.map((item) => item.chapter),
    memorableQuotes: quotes,
    evolutionEarlySample: sample(story.evolutionEarlySample, fallback.evolutionEarlySample),
    evolutionLateSample: sample(story.evolutionLateSample, fallback.evolutionLateSample),
  };
}
