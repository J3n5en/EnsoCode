import { localDayKey } from '@shared/usage/aggregate';
import { lateNightRank } from '@shared/yearInReview/ownActivity';
import type { YearDailyActivity, YearMoment } from '@shared/yearInReview/types';
import { type ArchivedUserUtterance, formatMonthDayTime, PASTED_RE } from './sessionArchive';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const TINY_ASK_CHARS = 14;
const TINY_ASK_MIN_TOOLS = 20;
const TINY_ASK_LIMIT = 3;
/** 接着干上一件事，工具再多也不是这句话引出的 */
const CONTINUE_RE = /继续|^(?:可以|好的?|行|嗯|ok|go|yes|y|green|continue)[。.!！]*$/i;
/** 明确在说「没好」，不含「还是 A 好」「这样不行吗」这类正常表达 */
const NOT_FIXED_RE =
  /不对(?!吗|么)|不行(?!吗|么)|没(?:有)?(?:变|生效|反应|修好|改对|解决)|还是(?:不|没|一样|有|会|错)|又(?:坏|错|报错|没|不)|再试|重来|still (?:not|broken|wrong|fail)|not working|doesn['’]?t work|try again/i;
const AGAIN_WINDOW_MS = 2 * HOUR_MS;
const AGAIN_MIN = 3;
const SLEEP_MIN_MS = 3 * HOUR_MS;
const SLEEP_MAX_MS = 14 * HOUR_MS;
const ABSENCE_MIN_DAYS = 3;

function speakable(u: ArchivedUserUtterance): boolean {
  return u.text.length <= 80 && !PASTED_RE.test(u.text);
}

type Draft = Omit<YearMoment, 'id'>;

function moment(
  kind: YearMoment['kind'],
  u: ArchivedUserUtterance,
  count: number,
  later?: ArchivedUserUtterance
): Draft {
  return {
    kind,
    ts: u.ts,
    dateLabel: formatMonthDayTime(u.ts),
    project: u.project,
    sessionId: u.sessionId,
    quote: u.text,
    count,
    ...(later
      ? { later: { ts: later.ts, dateLabel: formatMonthDayTime(later.ts), quote: later.text } }
      : {}),
  };
}

function tinyAsks(list: readonly ArchivedUserUtterance[]): Draft[] {
  const picked: ArchivedUserUtterance[] = [];
  const ranked = list
    .filter(
      (u) =>
        !CONTINUE_RE.test(u.text) &&
        u.text.length >= 2 &&
        u.text.length <= TINY_ASK_CHARS &&
        u.toolCalls >= TINY_ASK_MIN_TOOLS
    )
    .filter(speakable)
    .sort((a, b) => b.toolCalls - a.toolCalls);
  for (const u of ranked) {
    // 同一句话、同一个会话只留最夸张的一次，几幕才不会讲同一件事
    if (picked.some((p) => p.text === u.text || p.sessionId === u.sessionId)) continue;
    picked.push(u);
    if (picked.length === TINY_ASK_LIMIT) break;
  }
  return picked.map((u) => moment('tiny-ask', u, u.toolCalls));
}

function notFixedStreak(list: readonly ArchivedUserUtterance[]): Draft[] {
  const bySession = new Map<string, ArchivedUserUtterance[]>();
  for (const u of list) {
    if (!speakable(u) || !NOT_FIXED_RE.test(u.text)) continue;
    bySession.set(u.sessionId, [...(bySession.get(u.sessionId) ?? []), u]);
  }
  let best: ArchivedUserUtterance[] = [];
  for (const hits of bySession.values()) {
    let from = 0;
    for (let to = 0; to < hits.length; to++) {
      while (hits[to].ts - hits[from].ts > AGAIN_WINDOW_MS) from += 1;
      if (to - from + 1 > best.length) best = hits.slice(from, to + 1);
    }
  }
  return best.length >= AGAIN_MIN ? [moment('again', best[0], best.length, best.at(-1))] : [];
}

function lateThenBack(list: readonly ArchivedUserUtterance[]): Draft[] {
  let best: { rank: number; draft: Draft } | null = null;
  for (let i = 0; i + 1 < list.length; i++) {
    const rank = lateNightRank(list[i].ts);
    const gap = list[i + 1].ts - list[i].ts;
    if (rank === null || gap < SLEEP_MIN_MS || gap > SLEEP_MAX_MS) continue;
    if (!speakable(list[i]) || !speakable(list[i + 1]) || (best && rank <= best.rank)) continue;
    best = {
      rank,
      draft: moment('late-then-back', list[i], Math.round(gap / HOUR_MS), list[i + 1]),
    };
  }
  return best ? [best.draft] : [];
}

/** 会话文件可能删过，所以中间那几天账本也得完全没有用量，才敢说「没出现」 */
function longAbsence(
  list: readonly ArchivedUserUtterance[],
  daily: readonly YearDailyActivity[]
): Draft[] {
  const busy = new Set(daily.filter((d) => d.tokens > 0).map((d) => d.day));
  let best: Draft | null = null;
  for (let i = 0; i + 1 < list.length; i++) {
    const days = Math.floor((list[i + 1].ts - list[i].ts) / DAY_MS);
    if (days < ABSENCE_MIN_DAYS || (best && days <= best.count) || !speakable(list[i + 1]))
      continue;
    let quiet = true;
    for (let t = list[i].ts + DAY_MS; localDayKey(t) < localDayKey(list[i + 1].ts); t += DAY_MS) {
      if (busy.has(localDayKey(t))) quiet = false;
    }
    if (quiet) best = moment('long-absence', list[i + 1], days);
  }
  return best ? [best] : [];
}

/** 从用户原话里挑出有起因有结果的时刻。每一条都由代码算出，模型只负责讲 */
export function findYearMoments(
  utterances: readonly ArchivedUserUtterance[],
  daily: readonly YearDailyActivity[]
): YearMoment[] {
  const list = [...utterances].sort((a, b) => a.ts - b.ts);
  return [
    ...tinyAsks(list),
    ...notFixedStreak(list),
    ...lateThenBack(list),
    ...longAbsence(list, daily),
  ].map((draft, index) => ({ id: `m${index + 1}`, ...draft }));
}

const HABIT_MIN = 8;
const HABIT_LIMIT = 16;

/** 藏在长句里的口头禅（「是不是」「还有就是」）：整句统计数不出来，按片段数出现过多少句 */
export function findHabitPhrases(
  utterances: readonly ArchivedUserUtterance[]
): Array<{ phrase: string; count: number }> {
  const counts = new Map<string, number>();
  for (const u of utterances) {
    if (u.rawLength > 200) continue;
    const grams = new Set<string>();
    for (const run of u.text.match(/[\u4e00-\u9fff]+/g) ?? []) {
      for (let size = 3; size <= 8; size++) {
        for (let i = 0; i + size <= run.length; i++) grams.add(run.slice(i, i + size));
      }
    }
    for (const run of u.text.toLowerCase().match(/[a-z']+(?: [a-z']+)+/g) ?? []) {
      const parts = run.split(' ');
      for (let size = 2; size <= 4; size++) {
        for (let i = 0; i + size <= parts.length; i++)
          grams.add(parts.slice(i, i + size).join(' '));
      }
    }
    for (const gram of grams) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  const frequent = [...counts]
    .filter(([, count]) => count >= HABIT_MIN)
    .map(([phrase, count]) => ({ phrase, count }));
  return frequent
    .filter(
      (a) =>
        // 「是不是应」几乎总出现在「是不是应该」里，只留更完整的那个
        !frequent.some((b) => b !== a && b.phrase.includes(a.phrase) && b.count >= a.count * 0.7)
    )
    .sort((a, b) => b.count - a.count)
    .slice(0, HABIT_LIMIT);
}
