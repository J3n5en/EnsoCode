import type { UsageRecord } from '@shared/usage/types';
import { describe, expect, it } from 'vitest';
import { aggregateYearOverview, buildFallbackYearStory } from './aggregate';
import { redactReview } from './anonymize';
import type { YearInReviewOverview, YearInReviewStory } from './types';

const ts = new Date(2026, 9, 18, 23, 15).getTime();

const anonymizeReview = (overview: YearInReviewOverview, story: YearInReviewStory) =>
  redactReview({ overview, story }, { project: true, cost: false });

function record(project: string, input: number): UsageRecord {
  return {
    id: project,
    ts,
    model: 'claude-opus',
    provider: 'p',
    project,
    sessionId: project,
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  };
}

function overviewOf(projects: string[], projectFolders: Record<string, string[]> = {}) {
  return aggregateYearOverview(
    projects.map((name, i) => record(name, 1000 - i)),
    [],
    {},
    2026,
    ts,
    {
      firstMessage: { ts, dateLabel: 'd', project: projects[0] ?? '', text: `看下 ${projects[0]}` },
      topPhrases: [{ phrase: `重启 ${projects[0]}`, count: 3 }],
      projectFolders,
    }
  );
}

describe('anonymizeReview', () => {
  it('leaves no project name anywhere in the generated story or overview', () => {
    const overview = overviewOf(['acme-secret', 'side.project'], {
      'side.project': ['raw_folder'],
    });
    for (const tone of ['roast', 'warm', 'rpg'] as const) {
      const story = buildFallbackYearStory(overview, tone, 'zh');
      expect(JSON.stringify(story)).toContain('acme-secret');
      const masked = JSON.stringify(anonymizeReview(overview, story));
      expect(masked).not.toMatch(/acme|side\.project|raw_folder/i);
      expect(masked).toContain('Project #1');
    }
  });

  it('catches spelling variants, folder names, links and paths in free text', () => {
    const overview = overviewOf(['EnsoCode', '小程序'], { 小程序: ['mini-app'] });
    const base = buildFallbackYearStory(overview, 'roast', 'zh');
    const mask = (closingLetter: string) =>
      anonymizeReview(overview, { ...base, closingLetter }).story.closingLetter;

    expect(mask('enso-code / Enso Code / ENSOCODE')).toBe('Project #1 / Project #1 / Project #1');
    expect(mask('在 mini-app 和小程序里熬夜')).toBe('在 Project #2 和Project #2里熬夜');
    expect(mask('acme/enso-code#12 合了')).toBe('Project #1#12 合了');
    expect(mask('看 https://github.com/acme/x/pull/1，还有 /Users/jo/work/x 吧')).toBe(
      '看 [link]，还有 [path] 吧'
    );
    expect(mask('见 github.com/acme/hush/pull/1 和 www.acme.io/hush。')).toBe(
      '见 [link] 和 [link]。'
    );
    expect(mask('在 C:/Users/jo/hush、d:\\work\\hush 和 /workspace/hush 里')).toBe(
      '在 [path]、[path] 和 [path] 里'
    );
    const plain = '输入/输出 1/2，版本 v1.2/3，Next.js/React';
    expect(mask(plain)).toBe(plain);
  });

  it('does not touch unrelated words, nor renumber its own labels', () => {
    const overview = overviewOf(['app', 'project', 'c++ (demo)']);
    const story = buildFallbackYearStory(overview, 'roast', 'en');
    const masked = anonymizeReview(overview, {
      ...story,
      modelId: 'app',
      closingLetter: 'application of app in project, c++ (demo)',
    }).story;
    expect(masked.closingLetter).toBe('application of Project #1 in Project #2, Project #3');
    expect(masked.modelId).toBe('app');
  });

  it('hides project fields the model made up, and handles a review with no projects', () => {
    const overview = overviewOf([]);
    const story = {
      ...buildFallbackYearStory(overview, 'roast', 'zh'),
      chapters: [{ monthLabel: '1 月', title: 't', summary: 's', project: 'unknown-repo' }],
    };
    expect(anonymizeReview(overview, story).story.chapters[0]?.project).toBe('Project');
  });
});

describe('hiding cost', () => {
  const overview = overviewOf(['acme']);
  const base = buildFallbackYearStory(overview, 'roast', 'zh');
  const hide = (closingLetter: string, cost = true) =>
    redactReview(
      {
        overview,
        story: {
          ...base,
          closingLetter,
          posterReceiptLines: [{ label: '缓存替你省下', value: '$158.97' }],
        },
      },
      { project: false, cost }
    ).story;

  it('removes amounts written into generated text, not just the cost fields', () => {
    expect(hide('').posterReceiptLines[0]?.value).toBe('•••');
    expect(hide('省下 $1,204.50、¥99 和 $27.2k').closingLetter).toBe('省下 •••、••• 和 •••');
    expect(hide('大约 300 美元，或 12.5 USD。').closingLetter).toBe('大约 •••，或 •••。');
    expect(hide('烧掉 1200 刀，合 8,500 元、1.2 万元，每天 30 块钱').closingLetter).toBe(
      '烧掉 •••，合 •••、•••，每天 •••'
    );
  });

  it('keeps other numbers, and leaves everything alone when not hiding', () => {
    const text = '112 天、560 次对话、59.6B tokens、$HOME、第 3 幕，2 元组、3 块代码，在 acme 里';
    expect(hide(text).closingLetter).toBe(text);
    expect(hide('$5', false).closingLetter).toBe('$5');
  });
});
