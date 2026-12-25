/**
 * Zero-dependency, zero-DOM Chinese Pinyin & text search matcher for macOS apps and windows.
 */

const PINYIN_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ['a', '阿'],
  ['ai', '爱'],
  ['an', '安按暗'],
  ['ba', '吧把八'],
  ['bai', '百白'],
  ['ban', '版办板'],
  ['bang', '帮'],
  ['bao', '宝包报'],
  ['bei', '备北'],
  ['ben', '本'],
  ['bi', '笔哔必'],
  ['bian', '编便边'],
  ['biao', '表标'],
  ['bo', '播博'],
  ['bu', '步捕布'],
  ['cai', '彩'],
  ['cang', '藏'],
  ['cao', '操'],
  ['ce', '册测'],
  ['cha', '查'],
  ['chang', '长常'],
  ['cheng', '程城'],
  ['chong', '重'],
  ['chuan', '传串'],
  ['chuang', '窗'],
  ['ci', '词磁'],
  ['cuo', '错'],
  ['da', '达大打答'],
  ['dai', '代待'],
  ['dan', '单弹'],
  ['dang', '档'],
  ['dao', '刀导'],
  ['de', '德的'],
  ['di', '地滴'],
  ['dian', '电典店点'],
  ['diao', '调'],
  ['ding', '钉定'],
  ['dong', '动东'],
  ['dou', '抖豆'],
  ['du', '度读'],
  ['duan', '端短'],
  ['dui', '对'],
  ['duo', '多'],
  ['fa', '法发'],
  ['fan', '翻反番'],
  ['fang', '访方'],
  ['fei', '飞'],
  ['fen', '份分'],
  ['fu', '付辅'],
  ['gao', '高'],
  ['ge', '隔格歌个'],
  ['gong', '工功'],
  ['gou', '狗'],
  ['gu', '股'],
  ['guan', '管关'],
  ['guo', '果国'],
  ['hang', '行'],
  ['hao', '好号'],
  ['he', '和合'],
  ['hong', '红'],
  ['hu', '湖乎'],
  ['hua', '画华话'],
  ['huan', '换'],
  ['hui', '会绘'],
  ['huo', '活'],
  ['ji', '计记机极即辑集'],
  ['jia', '家加架'],
  ['jian', '件监剪健建键简'],
  ['jiao', '脚交焦'],
  ['jie', '捷截解界'],
  ['jin', '金进'],
  ['jing', '镜京'],
  ['ju', '具剧聚'],
  ['jue', '掘'],
  ['ka', '卡'],
  ['kai', '开'],
  ['kan', '看'],
  ['kang', '康'],
  ['ke', '客克'],
  ['kong', '控空'],
  ['kou', '口'],
  ['ku', '酷库'],
  ['kua', '夸'],
  ['kuai', '快会'],
  ['kui', '馈'],
  ['la', '拉'],
  ['lan', '览蓝'],
  ['le', '乐'],
  ['lei', '雷'],
  ['li', '历理哩利里'],
  ['lian', '联连'],
  ['liao', '聊'],
  ['ling', '令'],
  ['liu', '浏流'],
  ['lu', '录路'],
  ['luo', '络'],
  ['lv', '率'],
  ['ma', '码马'],
  ['mang', '芒'],
  ['mei', '美'],
  ['mi', '密米'],
  ['mian', '面'],
  ['ming', '名明'],
  ['mo', '墨模'],
  ['mu', '幕目'],
  ['nan', '南'],
  ['neng', '能'],
  ['ou', '欧'],
  ['pan', '盘'],
  ['pian', '片偏便'],
  ['pin', '频拼'],
  ['ping', '屏苹'],
  ['qi', '企器气启奇'],
  ['qia', '卡'],
  ['qian', '钱迁'],
  ['qie', '茄'],
  ['qing', '清'],
  ['quan', '全'],
  ['que', '雀'],
  ['ri', '日'],
  ['ru', '入'],
  ['se', '色'],
  ['shan', '山'],
  ['shang', '商上'],
  ['she', '设'],
  ['shen', '身'],
  ['sheng', '省生声'],
  ['shi', '事视市时示实匙师式'],
  ['shou', '手收'],
  ['shu', '书输数'],
  ['shuai', '率'],
  ['si', '私思'],
  ['song', '送'],
  ['sou', '搜'],
  ['su', '速'],
  ['suan', '算'],
  ['suo', '缩索'],
  ['tai', '台'],
  ['tan', '弹'],
  ['tao', '淘'],
  ['teng', '腾'],
  ['ti', '提体'],
  ['tian', '天'],
  ['tiao', '调'],
  ['ting', '庭听'],
  ['tong', '统通同'],
  ['tou', '投头'],
  ['tu', '图'],
  ['tuan', '团'],
  ['wang', '忘网'],
  ['wei', '微卫为维'],
  ['wen', '文问'],
  ['wu', '无物'],
  ['xi', '系息喜'],
  ['xia', '下'],
  ['xiang', '项象相箱像'],
  ['xiao', '小消'],
  ['xie', '携解写'],
  ['xin', '信新心'],
  ['xing', '醒行省星'],
  ['xu', '序'],
  ['xun', '讯迅'],
  ['ya', '压牙雅'],
  ['yan', '演颜'],
  ['yao', '钥'],
  ['ye', '业页'],
  ['yi', '译易议艺移'],
  ['yin', '音印隐'],
  ['ying', '映影应'],
  ['yong', '用'],
  ['you', '邮有优游'],
  ['yu', '预语'],
  ['yuan', '远源'],
  ['yue', '乐阅'],
  ['yun', '云运'],
  ['zai', '载在'],
  ['zang', '藏'],
  ['zhang', '长账'],
  ['zhao', '照找'],
  ['zhen', '针'],
  ['zhi', '置指制支知'],
  ['zhong', '终钟中重'],
  ['zhu', '助猪主'],
  ['zhuan', '传转'],
  ['zhuo', '桌捉'],
  ['zi', '字子自'],
  ['zuo', '作'],
];

const CHAR_TO_PINYIN: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [pinyin, chars] of PINYIN_GROUPS) {
    for (const ch of chars) {
      const existing = map.get(ch);
      if (existing) {
        if (!existing.includes(pinyin)) {
          existing.push(pinyin);
        }
      } else {
        map.set(ch, [pinyin]);
      }
    }
  }
  return map;
})();

const SCORE_EMPTY_QUERY = 1;
const SCORE_EXACT = 1000;
const SCORE_PREFIX = 800;
const SCORE_WORD_BOUNDARY = 650;
const SCORE_SUBSTRING = 600;
const SCORE_PINYIN_FULL_EXACT = 500;
const SCORE_PINYIN_FULL_PREFIX = 420;
const SCORE_PINYIN_FULL_SUBSTRING = 340;
const SCORE_PINYIN_INITIAL_EXACT = 300;
const SCORE_PINYIN_INITIAL_PREFIX = 240;
const SCORE_PINYIN_INITIAL_SUBSTRING = 180;
const SCORE_PINYIN_MIXED_PREFIX = 150;
const SCORE_PINYIN_MIXED_SUBSTRING = 120;

interface HanEntry {
  readonly ch: string;
  readonly readings: readonly string[];
  readonly textIndex: number;
}

const ASCII_ALNUM_RE = /^[a-z0-9]$/;

function isWordBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1];
  const curr = text[index];
  if (!ASCII_ALNUM_RE.test(prev)) return true;
  return !ASCII_ALNUM_RE.test(curr);
}

function scoreLiteral(textLower: string, queryLower: string): number {
  if (textLower === queryLower) {
    return SCORE_EXACT;
  }
  if (textLower.startsWith(queryLower)) {
    const ratioBonus = Math.round((queryLower.length / textLower.length) * 50);
    return SCORE_PREFIX + ratioBonus;
  }

  let bestIdx = -1;
  let boundaryIdx = -1;
  let searchFrom = 0;
  while (searchFrom <= textLower.length - queryLower.length) {
    const idx = textLower.indexOf(queryLower, searchFrom);
    if (idx === -1) break;
    if (bestIdx === -1) bestIdx = idx;
    if (boundaryIdx === -1 && isWordBoundaryBefore(textLower, idx)) {
      boundaryIdx = idx;
      break;
    }
    searchFrom = idx + 1;
  }

  if (boundaryIdx !== -1) {
    return SCORE_WORD_BOUNDARY + Math.max(0, 30 - boundaryIdx);
  }
  if (bestIdx !== -1) {
    return SCORE_SUBSTRING + Math.max(0, 30 - bestIdx);
  }
  return 0;
}

function extractHanEntries(textLower: string): readonly HanEntry[] {
  const entries: HanEntry[] = [];
  for (let i = 0; i < textLower.length; i += 1) {
    const ch = textLower[i];
    const readings = CHAR_TO_PINYIN.get(ch);
    if (readings) {
      entries.push({ ch, readings, textIndex: i });
    }
  }
  return entries;
}

interface FullPinyinMatch {
  readonly endIdx: number;
  readonly partialLast: boolean;
}

function matchFullPinyinFrom(
  entries: readonly HanEntry[],
  startIdx: number,
  query: string
): FullPinyinMatch | null {
  const qLen = query.length;
  const visited = new Set<number>();

  function dfs(idx: number, qPos: number, fullCount: number): FullPinyinMatch | null {
    if (qPos === qLen) {
      return { endIdx: idx, partialLast: false };
    }
    if (idx >= entries.length) return null;

    const stateKey = idx * (qLen + 1) + qPos;
    if (visited.has(stateKey)) return null;
    visited.add(stateKey);

    const remaining = query.slice(qPos);
    for (const reading of entries[idx].readings) {
      if (query.startsWith(reading, qPos)) {
        const res = dfs(idx + 1, qPos + reading.length, fullCount + 1);
        if (res) return res;
      } else if (reading.startsWith(remaining) && (fullCount > 0 || remaining.length >= 2)) {
        return { endIdx: idx + 1, partialLast: true };
      }
    }
    return null;
  }

  return dfs(startIdx, 0, 0);
}

function matchMixedPinyinFrom(
  entries: readonly HanEntry[],
  startIdx: number,
  query: string
): boolean {
  const qLen = query.length;
  const visited = new Set<number>();

  function dfs(idx: number, qPos: number): boolean {
    if (qPos === qLen) return true;
    if (idx >= entries.length) return false;

    const stateKey = idx * (qLen + 1) + qPos;
    if (visited.has(stateKey)) return false;
    visited.add(stateKey);

    const entry = entries[idx];
    const ch = query[qPos];

    if (ch === entry.ch && dfs(idx + 1, qPos + 1)) {
      return true;
    }

    const remaining = query.slice(qPos);
    for (const reading of entry.readings) {
      if (query.startsWith(reading, qPos) && dfs(idx + 1, qPos + reading.length)) {
        return true;
      }
      if (ch === reading[0] && dfs(idx + 1, qPos + 1)) {
        return true;
      }
      if (reading.startsWith(remaining)) {
        return true;
      }
    }
    return false;
  }

  return dfs(startIdx, 0);
}

function scorePinyin(textLower: string, queryLower: string): number {
  const entries = extractHanEntries(textLower);
  if (entries.length === 0) return 0;

  const isPureHan = entries.length === textLower.length;
  const qLen = queryLower.length;
  let best = 0;

  // 1. Full pinyin match (pure ASCII letters)
  if (/^[a-z]+$/.test(queryLower)) {
    for (let start = 0; start < entries.length; start += 1) {
      const match = matchFullPinyinFrom(entries, start, queryLower);
      if (!match) continue;

      const consumedCount = match.endIdx - start;
      const ratioBonus = Math.min(25, Math.round((consumedCount / entries.length) * 25));

      let score: number;
      if (isPureHan && start === 0 && match.endIdx === entries.length && !match.partialLast) {
        score = SCORE_PINYIN_FULL_EXACT;
      } else if (entries[start].textIndex === 0) {
        score = SCORE_PINYIN_FULL_PREFIX + (match.partialLast ? 0 : ratioBonus);
      } else {
        score = SCORE_PINYIN_FULL_SUBSTRING + (match.partialLast ? 0 : ratioBonus);
      }

      if (score > best) best = score;
    }
    if (best > 0) return best;

    // 2. Initials match (consecutive Han initials)
    if (qLen <= entries.length) {
      for (let start = 0; start <= entries.length - qLen; start += 1) {
        let allMatch = true;
        for (let k = 0; k < qLen; k += 1) {
          const expected = queryLower[k];
          if (!entries[start + k].readings.some((r) => r[0] === expected)) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) continue;

        const lengthBonus = Math.min(25, qLen * 5);
        let score: number;
        if (isPureHan && start === 0 && qLen === entries.length) {
          score = SCORE_PINYIN_INITIAL_EXACT;
        } else if (entries[start].textIndex === 0) {
          score = SCORE_PINYIN_INITIAL_PREFIX + lengthBonus;
        } else {
          score = SCORE_PINYIN_INITIAL_SUBSTRING + lengthBonus;
        }
        if (score > best) best = score;
      }
      if (best > 0) return best;
    }
  }

  // 3. Mixed syllable + initial + Han literal match (e.g. "qiyewx", "bwlu", "企业wx")
  for (let start = 0; start < entries.length; start += 1) {
    if (!matchMixedPinyinFrom(entries, start, queryLower)) continue;
    const score =
      entries[start].textIndex === 0 ? SCORE_PINYIN_MIXED_PREFIX : SCORE_PINYIN_MIXED_SUBSTRING;
    if (score > best) best = score;
  }

  return best;
}

function scoreSingleToken(textLower: string, token: string): number {
  const literal = scoreLiteral(textLower, token);
  if (literal > 0) return literal;
  return scorePinyin(textLower, token);
}

/**
 * Score how well `text` matches `query`.
 * Returns `0` for no match; higher scores represent closer matches:
 * exact > prefix > substring > pinyin full > pinyin initial/mixed.
 */
export function scoreAppSearch(text: string, query: string): number {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length === 0) {
    return SCORE_EMPTY_QUERY;
  }

  const normalizedText = text.trim().toLowerCase();
  if (normalizedText.length === 0) {
    return 0;
  }

  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    return scoreSingleToken(normalizedText, tokens[0]);
  }

  const directScore = scoreLiteral(normalizedText, normalizedQuery);

  let tokenSum = 0;
  for (const token of tokens) {
    const score = scoreSingleToken(normalizedText, token);
    if (score === 0) {
      return directScore;
    }
    tokenSum += score;
  }

  const multiTokenScore = Math.max(1, Math.round((tokenSum / tokens.length) * 0.7));
  return Math.max(directScore, multiTokenScore);
}

/**
 * Check whether `text` matches `query` using case-insensitive substring and Chinese Pinyin matching.
 */
export function matchesAppSearch(text: string, query: string): boolean {
  return scoreAppSearch(text, query) > 0;
}
