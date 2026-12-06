import { isMemoryVerificationFresh, type MemoryV2Status, normalizeMemoryRelPath } from './v2';

/**
 * Memory v2 零 LLM Token 静态健康体检（Main 与 Renderer 共享纯函数）：
 * - 断链扫描（`[[wiki]]` 与 `superseded_by` 指向同空间不存在的文件）；
 * - 孤岛笔记检测（空间 >=3 篇且非 profile/context/deprecated，出链与入链均为 0）；
 * - 下游汇总漂移（活跃文档 A 链接了活跃文档 B，而 B 的更新时间晚于 A 超过阈值）；
 * - 核验新鲜度失效（存在 `verifiedAt` 但 `verifiedAt < updatedAt`）；
 * - 已废弃未指明替代目标（`status === 'deprecated'` 但无 `supersededBy`）；
 * - 纯文本未链接提及（跳过代码块、行内代码与已有链接，检测正文中提到同空间其他活跃笔记标题/别名但未加链）。
 */

export interface MemoryV2LintDocInput {
  id: string;
  spaceId: string;
  relPath: string;
  title: string;
  aliases?: readonly string[];
  links?: readonly string[];
  body?: string;
  status?: MemoryV2Status;
  supersededBy?: string;
  verifiedAt?: string;
  updatedAt: string;
}

export interface BrokenLinkIssue {
  spaceId: string;
  relPath: string;
  title: string;
  target: string;
  kind: 'wiki' | 'superseded_by';
}

export interface OrphanNoteIssue {
  spaceId: string;
  relPath: string;
  title: string;
}

export interface StaleSynthesisIssue {
  spaceId: string;
  relPath: string;
  title: string;
  targetRelPath: string;
  targetTitle: string;
  updatedAt: string;
  targetUpdatedAt: string;
}

export interface StaleVerificationIssue {
  spaceId: string;
  relPath: string;
  title: string;
  verifiedAt: string;
  updatedAt: string;
}

export interface DeprecatedWithoutReplacementIssue {
  spaceId: string;
  relPath: string;
  title: string;
}

export interface UnlinkedMentionIssue {
  spaceId: string;
  relPath: string;
  title: string;
  targetRelPath: string;
  targetTitle: string;
  matchedTerm: string;
}

export interface MemoryV2LintReport {
  scannedDocs: number;
  scannedSpaces: number;
  brokenLinks: BrokenLinkIssue[];
  orphans: OrphanNoteIssue[];
  staleSyntheses: StaleSynthesisIssue[];
  staleVerifications: StaleVerificationIssue[];
  deprecatedWithoutReplacement: DeprecatedWithoutReplacementIssue[];
  unlinkedMentions: UnlinkedMentionIssue[];
  totalIssues: number;
}

export interface MemoryV2LintOptions {
  /** 下游汇总漂移最小时间差（毫秒），默认 24 小时，避免同批整理秒级先后误报 */
  driftGraceMs?: number;
  /** 每篇文档最多报告的未链接提及数（默认 2） */
  maxMentionsPerDoc?: number;
  /** 全库最多报告的未链接提及总数（默认 40） */
  maxTotalMentions?: number;
}

const DEFAULT_DRIFT_GRACE_MS = 24 * 3_600_000;
const DEFAULT_MAX_MENTIONS_PER_DOC = 2;
const DEFAULT_MAX_TOTAL_MENTIONS = 40;
const MIN_MENTION_ASCII_LEN = 5;
const MIN_MENTION_CJK_LEN = 3;

const GENERIC_MENTION_TERMS = new Set([
  'profile',
  'context',
  'notes',
  'summary',
  'readme',
  'index',
  'config',
  'settings',
  'memory',
  'workflow',
  'preferences',
  'decisions',
  'experiences',
  '用户画像',
  '背景信息',
  '历史汇总',
  '工作流',
  '配置说明',
]);

/** 屏蔽围栏代码块、行内代码、[[wiki]] 链接、Markdown 链接与 URL，避免未链接提及误报 */
function stripCodeAndLinksForMentionScan(body: string): string {
  const lines = body.split('\n');
  const proseLines: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    if (fence !== null) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (open) {
      fence = open;
      continue;
    }
    proseLines.push(line);
  }
  return proseLines
    .join('\n')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/\[\[[^\]\n]+\]\]/g, ' ')
    .replace(/\[[^\]\n]+\]\([^)\n]+\)/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ');
}

function isEligibleMentionTerm(term: string): boolean {
  const cleaned = term.trim();
  if (!cleaned || cleaned.length > 48) return false;
  const lower = cleaned.toLowerCase();
  if (GENERIC_MENTION_TERMS.has(lower)) return false;
  const hasCjk = /[\u3400-\u9fff]/.test(cleaned);
  if (hasCjk) {
    const cjkCount = (cleaned.match(/[\u3400-\u9fff]/g) ?? []).length;
    return cjkCount >= MIN_MENTION_CJK_LEN || cleaned.length >= 4;
  }
  return /^[a-z0-9][a-z0-9 _./-]*$/i.test(cleaned) && cleaned.length >= MIN_MENTION_ASCII_LEN;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsMentionTerm(proseLower: string, term: string): boolean {
  const needle = term.toLowerCase();
  if (!proseLower.includes(needle)) return false;
  // 纯 ASCII 词要求词边界，防止 `redis` 命中 `predispose`
  if (/^[a-z0-9][a-z0-9 _./-]*$/i.test(needle)) {
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(needle)}(?![a-z0-9_])`, 'i');
    return re.test(proseLower);
  }
  return true;
}

/** 对一个或多个空间的记忆执行零 token 确定性静态体检 */
export function lintMemoryWorkspace(
  docs: readonly MemoryV2LintDocInput[],
  opts: MemoryV2LintOptions = {}
): MemoryV2LintReport {
  const driftGraceMs = opts.driftGraceMs ?? DEFAULT_DRIFT_GRACE_MS;
  const maxMentionsPerDoc = opts.maxMentionsPerDoc ?? DEFAULT_MAX_MENTIONS_PER_DOC;
  const maxTotalMentions = opts.maxTotalMentions ?? DEFAULT_MAX_TOTAL_MENTIONS;

  const bySpace = new Map<string, MemoryV2LintDocInput[]>();
  for (const doc of docs) {
    const list = bySpace.get(doc.spaceId) ?? [];
    list.push(doc);
    bySpace.set(doc.spaceId, list);
  }

  const brokenLinks: BrokenLinkIssue[] = [];
  const orphans: OrphanNoteIssue[] = [];
  const staleSyntheses: StaleSynthesisIssue[] = [];
  const staleVerifications: StaleVerificationIssue[] = [];
  const deprecatedWithoutReplacement: DeprecatedWithoutReplacementIssue[] = [];
  const unlinkedMentions: UnlinkedMentionIssue[] = [];

  for (const [spaceId, spaceDocs] of bySpace) {
    const byRel = new Map<string, MemoryV2LintDocInput>();
    for (const d of spaceDocs) {
      byRel.set(d.relPath, d);
    }

    const incomingCount = new Map<string, number>();
    const outgoingValidCount = new Map<string, number>();

    // 1. 校验断链、废弃替代链、核验新鲜度与汇总漂移
    for (const doc of spaceDocs) {
      const isDeprecated = doc.status === 'deprecated';
      const docUpdatedMs = Date.parse(doc.updatedAt);

      if (!isDeprecated && doc.verifiedAt && !isMemoryVerificationFresh(doc)) {
        staleVerifications.push({
          spaceId,
          relPath: doc.relPath,
          title: doc.title,
          verifiedAt: doc.verifiedAt,
          updatedAt: doc.updatedAt,
        });
      }

      if (isDeprecated) {
        const sup = doc.supersededBy ? normalizeMemoryRelPath(doc.supersededBy) : null;
        if (!sup) {
          deprecatedWithoutReplacement.push({
            spaceId,
            relPath: doc.relPath,
            title: doc.title,
          });
        } else if (!byRel.has(sup)) {
          brokenLinks.push({
            spaceId,
            relPath: doc.relPath,
            title: doc.title,
            target: sup,
            kind: 'superseded_by',
          });
        } else {
          incomingCount.set(sup, (incomingCount.get(sup) ?? 0) + 1);
          outgoingValidCount.set(doc.relPath, (outgoingValidCount.get(doc.relPath) ?? 0) + 1);
        }
      }

      const links = doc.links ?? [];
      for (const rawTarget of links) {
        const targetRel = normalizeMemoryRelPath(rawTarget);
        if (!targetRel || targetRel === doc.relPath) continue;
        const target = byRel.get(targetRel);
        if (!target) {
          brokenLinks.push({
            spaceId,
            relPath: doc.relPath,
            title: doc.title,
            target: targetRel,
            kind: 'wiki',
          });
          continue;
        }
        incomingCount.set(targetRel, (incomingCount.get(targetRel) ?? 0) + 1);
        outgoingValidCount.set(doc.relPath, (outgoingValidCount.get(doc.relPath) ?? 0) + 1);

        // 下游汇总漂移：仅针对双方均活跃的文档，且上游更新时间显著晚于当前文档
        if (!isDeprecated && target.status !== 'deprecated') {
          const targetUpdatedMs = Date.parse(target.updatedAt);
          if (
            Number.isFinite(docUpdatedMs) &&
            Number.isFinite(targetUpdatedMs) &&
            targetUpdatedMs - docUpdatedMs >= driftGraceMs
          ) {
            staleSyntheses.push({
              spaceId,
              relPath: doc.relPath,
              title: doc.title,
              targetRelPath: target.relPath,
              targetTitle: target.title,
              updatedAt: doc.updatedAt,
              targetUpdatedAt: target.updatedAt,
            });
          }
        }
      }
    }

    // 2. 孤岛笔记检测（活跃笔记 >= 3 篇时才有孤岛意义；豁免 profile.md / context.md / deprecated）
    const activeDocs = spaceDocs.filter((d) => d.status !== 'deprecated');
    if (activeDocs.length >= 3) {
      for (const doc of activeDocs) {
        if (doc.relPath === 'profile.md' || doc.relPath === 'context.md') continue;
        const inDeg = incomingCount.get(doc.relPath) ?? 0;
        const outDeg = outgoingValidCount.get(doc.relPath) ?? 0;
        if (inDeg === 0 && outDeg === 0) {
          orphans.push({ spaceId, relPath: doc.relPath, title: doc.title });
        }
      }
    }

    // 3. 未链接纯文本提及扫描（仅对带 body 的活跃文档扫描，有界上限）
    if (unlinkedMentions.length < maxTotalMentions && activeDocs.length >= 2) {
      const candidateTerms: { relPath: string; title: string; terms: string[] }[] = [];
      for (const target of activeDocs) {
        if (target.relPath === 'profile.md' || target.relPath === 'context.md') continue;
        const terms = [target.title, ...(target.aliases ?? [])]
          .map((t) => t.trim())
          .filter(isEligibleMentionTerm);
        if (terms.length > 0) {
          candidateTerms.push({
            relPath: target.relPath,
            title: target.title,
            terms: [...new Set(terms)].sort((a, b) => b.length - a.length),
          });
        }
      }

      for (const doc of activeDocs) {
        if (unlinkedMentions.length >= maxTotalMentions) break;
        if (!doc.body) continue;
        const linkedSet = new Set(
          (doc.links ?? []).map((l) => normalizeMemoryRelPath(l)).filter(Boolean)
        );
        const proseLower = stripCodeAndLinksForMentionScan(doc.body).toLowerCase();
        if (!proseLower.trim()) continue;

        let foundForDoc = 0;
        for (const cand of candidateTerms) {
          if (foundForDoc >= maxMentionsPerDoc || unlinkedMentions.length >= maxTotalMentions) {
            break;
          }
          if (cand.relPath === doc.relPath || linkedSet.has(cand.relPath)) continue;
          const hit = cand.terms.find((t) => containsMentionTerm(proseLower, t));
          if (hit) {
            unlinkedMentions.push({
              spaceId,
              relPath: doc.relPath,
              title: doc.title,
              targetRelPath: cand.relPath,
              targetTitle: cand.title,
              matchedTerm: hit,
            });
            foundForDoc += 1;
          }
        }
      }
    }
  }

  const totalIssues =
    brokenLinks.length +
    orphans.length +
    staleSyntheses.length +
    staleVerifications.length +
    deprecatedWithoutReplacement.length +
    unlinkedMentions.length;

  return {
    scannedDocs: docs.length,
    scannedSpaces: bySpace.size,
    brokenLinks,
    orphans,
    staleSyntheses,
    staleVerifications,
    deprecatedWithoutReplacement,
    unlinkedMentions,
    totalIssues,
  };
}

/** 将静态体检结果格式化为紧凑的 Dreaming / Agentic Dream 上下文提示（无问题时返回空串） */
export function formatMemoryLintForDream(report: MemoryV2LintReport, maxPerGroup = 8): string {
  if (report.totalIssues === 0) return '';
  const lines: string[] = [];

  const joinBounded = (items: string[], sep = '; '): string => {
    const shown = items.slice(0, maxPerGroup).join(sep);
    const overflow = items.length - maxPerGroup;
    return overflow > 0 ? `${shown}${sep}... +${overflow} more` : shown;
  };

  if (report.brokenLinks.length > 0) {
    lines.push(
      `Broken links (${report.brokenLinks.length}): ${joinBounded(
        report.brokenLinks.map((x) => `${x.relPath} -> ${x.target} (${x.kind})`)
      )}`
    );
  }
  if (report.staleVerifications.length > 0) {
    lines.push(
      `Stale verifications (${report.staleVerifications.length}): ${joinBounded(
        report.staleVerifications.map(
          (x) =>
            `${x.relPath} (verified ${x.verifiedAt.slice(0, 10)} < updated ${x.updatedAt.slice(0, 10)})`
        )
      )}`
    );
  }
  if (report.staleSyntheses.length > 0) {
    lines.push(
      `Stale syntheses (${report.staleSyntheses.length}, linked source updated newer): ${joinBounded(
        report.staleSyntheses.map((x) => `${x.relPath} -> ${x.targetRelPath}`)
      )}`
    );
  }
  if (report.deprecatedWithoutReplacement.length > 0) {
    lines.push(
      `Deprecated missing superseded_by (${report.deprecatedWithoutReplacement.length}): ${joinBounded(
        report.deprecatedWithoutReplacement.map((x) => x.relPath)
      )}`
    );
  }
  if (report.unlinkedMentions.length > 0) {
    lines.push(
      `Unlinked mentions (${report.unlinkedMentions.length}): ${joinBounded(
        report.unlinkedMentions.map(
          (x) => `${x.relPath} mentions "${x.matchedTerm}" -> [[${x.targetRelPath}]]`
        )
      )}`
    );
  }
  if (report.orphans.length > 0) {
    lines.push(
      `Orphan notes (${report.orphans.length}, no links in/out): ${joinBounded(
        report.orphans.map((x) => x.relPath),
        ', '
      )}`
    );
  }

  return lines.join('\n');
}

/** 统计真正需要修复的硬问题数量（断链 + 核验过期 + 缺替代路径），不含后台参考项（孤岛/汇总漂移）。 */
export function countActionableLintIssues(report: MemoryV2LintReport): number {
  return (
    report.brokenLinks.length +
    report.staleVerifications.length +
    report.deprecatedWithoutReplacement.length
  );
}

/** 提取包含硬问题（断链 / 核验过期 / 缺替代路径）的空间 ID 列表（按出现顺序去重）。 */
export function collectActionableLintSpaces(report: MemoryV2LintReport): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (spaceId: string) => {
    if (!seen.has(spaceId)) {
      seen.add(spaceId);
      out.push(spaceId);
    }
  };
  for (const item of report.brokenLinks) push(item.spaceId);
  for (const item of report.staleVerifications) push(item.spaceId);
  for (const item of report.deprecatedWithoutReplacement) push(item.spaceId);
  return out;
}

const FENCE_SPLIT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
const WIKI_LINK_REPLACE_RE = /\[\[([^\]]{1,160})\]\]/g;
const MD_LINK_REPLACE_RE = /\[([^\]]{1,120})\]\(([^)\s]{1,180}\.md(?:#[^)]*)?)\)/gi;
const EXTERNAL_HREF_RE = /^(https?:|mailto:|file:|#)/i;

/**
 * 零成本安全脱链：将正文中指向 `missingRelPaths` 的 `[[target]]` / `[[target|别名]]` / `[文案](target.md)`
 * 还原为可读纯文本，保留语义且不修改围栏代码块（``` / ~~~）。
 */
export function stripBrokenMemoryLinks(
  body: string,
  missingRelPaths: ReadonlySet<string>
): { body: string; removedCount: number } {
  if (!body || missingRelPaths.size === 0) return { body, removedCount: 0 };

  const normalizedMissing = new Set<string>();
  for (const p of missingRelPaths) {
    const norm = normalizeMemoryRelPath(p);
    if (norm) normalizedMissing.add(norm);
  }
  if (normalizedMissing.size === 0) return { body, removedCount: 0 };

  let removedCount = 0;
  const segments = body.split(FENCE_SPLIT_RE);
  for (let i = 0; i < segments.length; i++) {
    // 奇数段是围栏代码块，保持原样
    if (i % 2 === 1) continue;
    let seg = segments[i];
    if (seg.includes('[[')) {
      seg = seg.replace(WIKI_LINK_REPLACE_RE, (full, inner: string) => {
        const pipeIdx = inner.indexOf('|');
        const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner)
          .split('#')[0]
          .trim()
          .replace(/^\.\//, '');
        if (!rawTarget || EXTERNAL_HREF_RE.test(rawTarget)) return full;
        const norm = normalizeMemoryRelPath(rawTarget);
        if (!norm || !normalizedMissing.has(norm)) return full;
        removedCount += 1;
        const label = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';
        return label || rawTarget;
      });
    }
    if (seg.includes('.md') || seg.includes('.MD')) {
      seg = seg.replace(MD_LINK_REPLACE_RE, (full, label: string, rawHref: string) => {
        const rawTarget = rawHref.split('#')[0].trim().replace(/^\.\//, '');
        if (!rawTarget || EXTERNAL_HREF_RE.test(rawTarget)) return full;
        const norm = normalizeMemoryRelPath(rawTarget);
        if (!norm || !normalizedMissing.has(norm)) return full;
        removedCount += 1;
        return label.trim() || rawTarget;
      });
    }
    segments[i] = seg;
  }

  return { body: segments.join(''), removedCount };
}
