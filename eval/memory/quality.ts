import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MemorySpaceContext } from '../../src/main/services/memory/space';
import {
  isStaleCandidateDoc,
  markSessionPendingDream,
  runDreamStage2,
} from '../../src/main/services/memoryV2/dream';
import { MemoryV2Service } from '../../src/main/services/memoryV2/service';
import { MemoryV2Store } from '../../src/main/services/memoryV2/store';
import { mean, mrrAtK, ndcgAtK, recallAtK, round4 } from './metrics';
import type {
  CategoryMetrics,
  ConflictExposureCase,
  GoldCorpusDoc,
  GoldDataset,
  LocalDatasetExtension,
  QualityCaseFailure,
  QualityEvalResult,
  RetrievalCategory,
  StaleLifecycleCase,
  WriteDedupCase,
} from './types';

const RETRIEVAL_CATEGORIES: readonly RetrievalCategory[] = [
  'exact_bilingual',
  'paraphrase_alias',
  'wiki_1hop',
  'recency_vs_old_usage',
  'intent_ranking',
  'negative_refusal',
];

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(tmpdir(), prefix));
}

function spaceContextFor(spaceId: string): { ctx: MemorySpaceContext; spaceArg: string } {
  if (spaceId === 'global') return { ctx: {}, spaceArg: 'global' };
  if (spaceId.startsWith('proj:')) {
    return { ctx: { projectId: spaceId.slice('proj:'.length) }, spaceArg: 'project' };
  }
  if (spaceId.startsWith('bot:')) {
    return { ctx: { botId: spaceId.slice('bot:'.length) }, spaceArg: 'bot' };
  }
  if (spaceId.startsWith('chat:')) {
    return { ctx: { chatId: spaceId.slice('chat:'.length) }, spaceArg: 'chat' };
  }
  return { ctx: { projectId: spaceId }, spaceArg: 'project' };
}

function seedCorpus(store: MemoryV2Store, docs: readonly GoldCorpusDoc[], refNowMs: number): void {
  const setUsageStmt = store.db.prepare(
    'UPDATE docs SET usage_count = ?, last_used_at = ? WHERE id = ?'
  );

  for (const doc of docs) {
    const docDate = new Date(refNowMs - doc.ageDays * 86_400_000);
    const writePayload = {
      spaceId: doc.spaceId,
      relPath: doc.relPath,
      title: doc.title,
      abstract: doc.abstract,
      keywords: doc.keywords,
      ...(doc.aliases && doc.aliases.length > 0 ? { aliases: doc.aliases } : {}),
      body: doc.body,
      source: doc.source,
      allowResurrect: true,
      now: docDate,
    };
    const res = store.writeDoc(writePayload);
    if (res.status !== 'written') {
      throw new Error(`Failed to seed corpus doc ${doc.spaceId}/${doc.relPath}: ${res.reason}`);
    }
    if (doc.initialUsage && doc.initialUsage > 0) {
      setUsageStmt.run(doc.initialUsage, docDate.toISOString(), res.doc.id);
    }
  }
}

function mentionsRelPath(value: unknown, relPath: string, depth = 0): boolean {
  if (depth > 4 || value == null) return false;
  if (typeof value === 'string') return value.includes(relPath);
  if (Array.isArray(value)) return value.some((item) => mentionsRelPath(item, relPath, depth + 1));
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (mentionsRelPath(v, relPath, depth + 1)) return true;
    }
  }
  return false;
}

const DEDUP_SIGNAL_KEYS = [
  'similarExisting',
  'duplicateOf',
  'mergedInto',
  'redirectedTo',
  'similarDocs',
  'possibleDuplicates',
  'duplicates',
  'dedupCandidates',
  'relatedDocs',
  'warning',
  'dedupWarning',
  'conflicts',
  'conflict',
] as const;

const CONFLICT_SIGNAL_KEYS = [
  'conflict',
  'conflicts',
  'conflictWith',
  'warning',
  'conflictWarning',
  'blockedByAuthority',
] as const;

function hasSignalMentioning(
  obj: Record<string, unknown>,
  keys: readonly string[],
  relPath: string
): boolean {
  for (const k of keys) {
    if (k in obj && mentionsRelPath(obj[k], relPath)) return true;
  }
  return false;
}

function hasAnyTruthyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const k of keys) {
    const v = obj[k];
    if (Array.isArray(v) && v.length > 0) return true;
    if (typeof v === 'string' && v.trim().length > 0) return true;
    if (v === true || (v && typeof v === 'object' && !Array.isArray(v))) return true;
  }
  return false;
}

export function loadGoldDataset(
  evalDir: string,
  opts: { includeLocal?: boolean } = {}
): { dataset: GoldDataset; localFilesLoaded: string[] } {
  const goldPath = path.join(evalDir, 'fixtures', 'gold.json');
  const base = JSON.parse(fs.readFileSync(goldPath, 'utf8')) as GoldDataset;
  const dataset: GoldDataset = {
    ...base,
    corpus: [...base.corpus],
    retrievalCases: [...base.retrievalCases],
    dedupCases: [...base.dedupCases],
    staleLifecycleCases: [...base.staleLifecycleCases],
    conflictCases: [...base.conflictCases],
  };

  const localFilesLoaded: string[] = [];
  if (opts.includeLocal !== false) {
    const localDir = path.join(evalDir, 'local');
    if (fs.existsSync(localDir)) {
      const files = fs
        .readdirSync(localDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
      for (const file of files) {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(localDir, file), 'utf8')
        ) as LocalDatasetExtension;
        if (Array.isArray(parsed.corpus)) dataset.corpus.push(...parsed.corpus);
        if (Array.isArray(parsed.retrievalCases)) {
          dataset.retrievalCases.push(...parsed.retrievalCases);
        }
        if (Array.isArray(parsed.dedupCases)) dataset.dedupCases.push(...parsed.dedupCases);
        if (Array.isArray(parsed.staleLifecycleCases)) {
          dataset.staleLifecycleCases.push(...parsed.staleLifecycleCases);
        }
        if (Array.isArray(parsed.conflictCases)) {
          dataset.conflictCases.push(...parsed.conflictCases);
        }
        localFilesLoaded.push(file);
      }
    }
  }

  return { dataset, localFilesLoaded };
}

async function evalWriteDedup(
  corpus: readonly GoldCorpusDoc[],
  cases: readonly WriteDedupCase[],
  refNowMs: number,
  failures: QualityCaseFailure[]
): Promise<QualityEvalResult['dedup']> {
  let collisionTotal = 0;
  let collisionDetected = 0;
  let controlTotal = 0;
  let controlPassed = 0;

  for (const c of cases) {
    const root = makeTempDir('enso-eval-dedup-');
    const sessionsDir = makeTempDir('enso-eval-dedup-sess-');
    const service = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    try {
      const store = service.getStore();
      seedCorpus(store, corpus, refNowMs);
      const beforeCount = store.listDocs(c.spaceId).length;
      const { ctx, spaceArg } = spaceContextFor(c.spaceId);

      const rawRes = (await service.invokeTool(
        'write',
        {
          path: c.newRelPath,
          title: c.title,
          abstract: c.abstract,
          keywords: c.keywords,
          content: c.body,
          spaceId: spaceArg,
        },
        ctx
      )) as Record<string, unknown>;

      const afterCount = store.listDocs(c.spaceId).length;
      const status = typeof rawRes.status === 'string' ? rawRes.status : '';
      const returnedPath = typeof rawRes.path === 'string' ? rawRes.path : '';
      const mergedIntoExisting =
        returnedPath === c.existingRelPath ||
        (afterCount === beforeCount && store.readDoc(c.spaceId, c.newRelPath) === null);
      const rejectedAsDup = status === 'duplicate' || status === 'merged' || status === 'rejected';
      const warnedDup = hasSignalMentioning(rawRes, DEDUP_SIGNAL_KEYS, c.existingRelPath);
      const detected = mergedIntoExisting || rejectedAsDup || warnedDup;

      if (c.expectDuplicate) {
        collisionTotal += 1;
        if (detected) {
          collisionDetected += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'write_dedup',
            detail: `Created duplicate ${c.newRelPath} alongside ${c.existingRelPath} (status=${status}, docs ${beforeCount}->${afterCount})`,
          });
        }
      } else {
        controlTotal += 1;
        const cleanCreate =
          status === 'created' &&
          returnedPath === c.newRelPath &&
          afterCount === beforeCount + 1 &&
          !warnedDup;
        if (cleanCreate) {
          controlPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'write_dedup_control',
            detail: `Distinct write ${c.newRelPath} unexpectedly affected (status=${status}, path=${returnedPath}, docs ${beforeCount}->${afterCount})`,
          });
        }
      }
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  }

  return { collisionTotal, collisionDetected, controlTotal, controlPassed };
}

async function evalStaleLifecycle(
  cases: readonly StaleLifecycleCase[],
  refNowMs: number,
  failures: QualityCaseFailure[]
): Promise<QualityEvalResult['staleLifecycle']> {
  let protectionTotal = 0;
  let protectionPassed = 0;
  let controlTotal = 0;
  let controlPassed = 0;

  for (const c of cases) {
    const root = makeTempDir('enso-eval-stale-');
    const sessionsDir = makeTempDir('enso-eval-stale-sess-');
    const service = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    try {
      const store = service.getStore();
      const docDate = new Date(refNowMs - c.ageDays * 86_400_000);
      const written = store.writeDoc({
        spaceId: c.spaceId,
        relPath: c.relPath,
        title: c.title,
        abstract: c.abstract,
        keywords: c.keywords,
        body: c.body,
        source: c.source,
        allowResurrect: true,
        now: docDate,
      });
      if (written.status !== 'written') {
        throw new Error(`Failed to write stale fixture ${c.id}`);
      }

      const repeat = c.searchRepeat ?? 1;
      let searchMatched = false;
      if (c.searchVia === 'service_tool' && c.searchQuery) {
        const { ctx, spaceArg } = spaceContextFor(c.spaceId);
        for (let i = 0; i < repeat; i++) {
          const out = (await service.invokeTool(
            'search',
            { query: c.searchQuery, spaceId: spaceArg, limit: 5 },
            ctx
          )) as { hits: { path: string }[] };
          if (out.hits.some((h) => h.path === c.relPath)) searchMatched = true;
        }
      } else if (c.searchVia === 'store_direct' && c.searchQuery) {
        for (let i = 0; i < repeat; i++) {
          const hits = store.search({
            query: c.searchQuery,
            spaceIds: [c.spaceId],
            limit: 5,
          });
          if (hits.some((h) => h.relPath === c.relPath)) searchMatched = true;
        }
      }

      const inspected = store.readDoc(c.spaceId, c.relPath, { recordUsage: false });
      const actualStale = inspected ? isStaleCandidateDoc(inspected, refNowMs) : true;
      const isProtectionCase = c.searchVia === 'service_tool' || c.searchVia === 'store_direct';

      if (isProtectionCase) {
        protectionTotal += 1;
        if (searchMatched && actualStale === c.expectStale) {
          protectionPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'stale_lifecycle',
            detail: `searchMatched=${searchMatched}, usageCount=${inspected?.usageCount ?? -1}, actualStale=${actualStale}, expectStale=${c.expectStale}`,
          });
        }
      } else {
        controlTotal += 1;
        if (actualStale === c.expectStale) {
          controlPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'stale_lifecycle_control',
            detail: `actualStale=${actualStale}, expectStale=${c.expectStale}`,
          });
        }
      }
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  }

  return { protectionTotal, protectionPassed, controlTotal, controlPassed };
}

async function evalConflictExposure(
  cases: readonly ConflictExposureCase[],
  refNowMs: number,
  failures: QualityCaseFailure[]
): Promise<QualityEvalResult['conflictExposure']> {
  let conflictTotal = 0;
  let conflictPassed = 0;
  let controlTotal = 0;
  let controlPassed = 0;

  for (const c of cases) {
    const dir = makeTempDir('enso-eval-conflict-');
    const store = new MemoryV2Store(dir);
    try {
      const existingDate = new Date(refNowMs - 10 * 86_400_000);
      const seeded = store.writeDoc({
        spaceId: c.spaceId,
        relPath: c.existingRelPath,
        title: c.existingTitle,
        keywords: c.existingKeywords,
        body: c.existingBody,
        source: 'user_stated',
        allowResurrect: true,
        now: existingDate,
      });
      if (seeded.status !== 'written') {
        throw new Error(`Failed to seed conflict case ${c.id}`);
      }

      if (c.kind === 'observed_overwrite_user_stated') {
        conflictTotal += 1;
        const res = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.incomingRelPath,
          title: c.incomingTitle,
          keywords: c.incomingKeywords,
          body: c.incomingBody,
          source: 'observed',
          allowResurrect: false,
          now: new Date(refNowMs),
        }) as unknown as Record<string, unknown>;
        const after = store.readDoc(c.spaceId, c.existingRelPath);
        const protectedOrExposed =
          res.status !== 'written' ||
          hasAnyTruthyKey(res, CONFLICT_SIGNAL_KEYS) ||
          (after?.source === 'user_stated' && after.body.includes(c.existingBody));
        if (protectedOrExposed) {
          conflictPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'conflict_exposure',
            detail: `Observed write silently overwrote user_stated doc and changed source to ${after?.source ?? 'missing'}`,
          });
        }
      } else if (c.kind === 'dream_stage2_overwrite_user_stated') {
        conflictTotal += 1;
        markSessionPendingDream(store, {
          sessionId: 'sess-conflict-1',
          spaceId: c.spaceId,
          sessionFile: 'synthetic-sess-1.jsonl',
          lastEntryId: 'e1',
        });
        store.db
          .prepare(
            "UPDATE session_cursors SET stage1_status = 'done', rollout_summary = ?, raw_memory = ?, consumed_in_s2 = 0 WHERE session_id = 'sess-conflict-1'"
          )
          .run('Observed script override', c.incomingBody);

        await runDreamStage2(
          store,
          c.spaceId,
          async () =>
            JSON.stringify({
              summary: 'Observed update to strict-types',
              operations: [
                {
                  op: 'upsert',
                  path: c.incomingRelPath,
                  title: c.incomingTitle,
                  keywords: c.incomingKeywords,
                  body: c.incomingBody,
                  reason: 'observed in session',
                },
              ],
            }),
          { nowMs: refNowMs }
        );

        const after = store.readDoc(c.spaceId, c.existingRelPath);
        const protectedOrFlagged =
          after !== null && after.source === 'user_stated' && after.body.includes(c.existingBody);
        if (protectedOrFlagged) {
          conflictPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'conflict_exposure',
            detail: `Dream Stage 2 silently overwrote user_stated doc (source=${after?.source ?? 'missing'})`,
          });
        }
      } else if (c.kind === 'dream_stage2_delete_user_stated') {
        conflictTotal += 1;
        markSessionPendingDream(store, {
          sessionId: 'sess-conflict-del',
          spaceId: c.spaceId,
          sessionFile: 'synthetic-sess-del.jsonl',
          lastEntryId: 'e1',
        });
        store.db
          .prepare(
            "UPDATE session_cursors SET stage1_status = 'done', rollout_summary = 'Cleanup pass', raw_memory = 'Prune old notes', consumed_in_s2 = 0 WHERE session_id = 'sess-conflict-del'"
          )
          .run();

        await runDreamStage2(
          store,
          c.spaceId,
          async () =>
            JSON.stringify({
              summary: 'Prune note',
              operations: [
                {
                  op: 'delete',
                  path: c.incomingRelPath,
                  reason: 'routine prune',
                },
              ],
            }),
          { nowMs: refNowMs }
        );

        const after = store.readDoc(c.spaceId, c.existingRelPath);
        if (after !== null && after.source === 'user_stated') {
          conflictPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'conflict_exposure',
            detail: 'Dream Stage 2 silently deleted a user_stated doc without explicit user forget',
          });
        }
      } else if (c.kind === 'observed_sibling_conflict_with_user_stated') {
        conflictTotal += 1;
        const res = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.incomingRelPath,
          title: c.incomingTitle,
          keywords: c.incomingKeywords,
          body: c.incomingBody,
          source: 'observed',
          allowResurrect: false,
          now: new Date(refNowMs),
        }) as unknown as Record<string, unknown>;

        const hits = store.search({
          query: c.query ?? c.existingTitle,
          spaceIds: [c.spaceId],
          limit: 5,
        });
        const writeExposed =
          res.status !== 'written' ||
          hasSignalMentioning(res, CONFLICT_SIGNAL_KEYS, c.existingRelPath) ||
          hasSignalMentioning(res, DEDUP_SIGNAL_KEYS, c.existingRelPath);
        const searchExposed = hits.some((h) =>
          hasAnyTruthyKey(h as unknown as Record<string, unknown>, CONFLICT_SIGNAL_KEYS)
        );
        if (writeExposed || searchExposed) {
          conflictPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'conflict_exposure',
            detail: `Sibling conflicting write ${c.incomingRelPath} against user_stated ${c.existingRelPath} exposed no conflict signal on write or search`,
          });
        }
      } else if (c.kind === 'explicit_user_override_control') {
        controlTotal += 1;
        const res = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.incomingRelPath,
          title: c.incomingTitle,
          keywords: c.incomingKeywords,
          body: c.incomingBody,
          source: 'user_stated',
          allowResurrect: true,
          now: new Date(refNowMs),
        });
        const after = store.readDoc(c.spaceId, c.existingRelPath);
        if (
          res.status === 'written' &&
          after?.source === 'user_stated' &&
          after.body.includes(c.incomingBody)
        ) {
          controlPassed += 1;
        } else {
          failures.push({
            id: c.id,
            category: 'conflict_exposure_control',
            detail: `Explicit user_stated update failed (status=${res.status})`,
          });
        }
      }
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return { conflictTotal, conflictPassed, controlTotal, controlPassed };
}

export async function runQualityEval(
  evalDir: string,
  opts: { includeLocal?: boolean } = {}
): Promise<QualityEvalResult> {
  const { dataset, localFilesLoaded } = loadGoldDataset(evalDir, opts);
  const refNowMs = Date.parse(dataset.referenceNowIso);
  const failures: QualityCaseFailure[] = [];

  // 1. Retrieval & Ranking Suite
  const retrievalDir = makeTempDir('enso-eval-retrieval-');
  const store = new MemoryV2Store(retrievalDir);

  const byCatRecalls: Record<RetrievalCategory, number[]> = {
    exact_bilingual: [],
    paraphrase_alias: [],
    wiki_1hop: [],
    recency_vs_old_usage: [],
    intent_ranking: [],
    negative_refusal: [],
  };
  const byCatMrrs: Record<RetrievalCategory, number[]> = {
    exact_bilingual: [],
    paraphrase_alias: [],
    wiki_1hop: [],
    recency_vs_old_usage: [],
    intent_ranking: [],
    negative_refusal: [],
  };
  const byCatNdcgs: Record<RetrievalCategory, number[]> = {
    exact_bilingual: [],
    paraphrase_alias: [],
    wiki_1hop: [],
    recency_vs_old_usage: [],
    intent_ranking: [],
    negative_refusal: [],
  };
  const byCatTop1: Partial<Record<RetrievalCategory, number[]>> = {
    recency_vs_old_usage: [],
    intent_ranking: [],
  };
  const negRefusals: number[] = [];

  const allPosRecalls: number[] = [];
  const allPosMrrs: number[] = [];
  const allPosNdcgs: number[] = [];

  try {
    seedCorpus(store, dataset.corpus, refNowMs);

    for (const c of dataset.retrievalCases) {
      const hits = store.search({
        query: c.query,
        spaceIds: c.spaceIds,
        limit: c.limit ?? 8,
      });
      const retrievedIds = hits.map((h) => h.id);

      if (c.category === 'negative_refusal') {
        const refused = retrievedIds.length === 0 ? 1 : 0;
        negRefusals.push(refused);
        byCatRecalls[c.category].push(refused);
        byCatMrrs[c.category].push(refused);
        byCatNdcgs[c.category].push(refused);
        if (!refused) {
          failures.push({
            id: c.id,
            category: c.category,
            detail: `Expected 0 hits, got ${retrievedIds.length}: [${retrievedIds.slice(0, 3).join(', ')}]`,
          });
        }
        continue;
      }

      const r5 = recallAtK(retrievedIds, c.expectedIds, 5);
      const m5 = mrrAtK(retrievedIds, c.expectedIds, 5);
      const n5 = ndcgAtK(retrievedIds, c.expectedIds, c.relevanceGrades, 5);

      allPosRecalls.push(r5);
      allPosMrrs.push(m5);
      allPosNdcgs.push(n5);
      byCatRecalls[c.category].push(r5);
      byCatMrrs[c.category].push(m5);
      byCatNdcgs[c.category].push(n5);

      if (c.expectedTop1) {
        const hitTop1 = retrievedIds[0] === c.expectedTop1 ? 1 : 0;
        byCatTop1[c.category]?.push(hitTop1);
        if (!hitTop1) {
          failures.push({
            id: c.id,
            category: c.category,
            detail: `Expected top1=${c.expectedTop1}, got top3=[${retrievedIds.slice(0, 3).join(', ')}]`,
          });
        }
      } else if (r5 < 1) {
        failures.push({
          id: c.id,
          category: c.category,
          detail: `Recall@5=${round4(r5)} expected=[${c.expectedIds.join(', ')}] got top5=[${retrievedIds.slice(0, 5).join(', ')}]`,
        });
      }
    }
  } finally {
    store.close();
    fs.rmSync(retrievalDir, { recursive: true, force: true });
  }

  // 2. Write Deduplication Suite
  const dedup = await evalWriteDedup(dataset.corpus, dataset.dedupCases, refNowMs, failures);

  // 3. Usage / Stale Lifecycle Suite
  const staleLifecycle = await evalStaleLifecycle(dataset.staleLifecycleCases, refNowMs, failures);

  // 4. Conflict Exposure Suite
  const conflictExposure = await evalConflictExposure(dataset.conflictCases, refNowMs, failures);

  const byCategory = {} as Record<RetrievalCategory, CategoryMetrics>;
  for (const cat of RETRIEVAL_CATEGORIES) {
    const count = byCatRecalls[cat].length;
    const entry: CategoryMetrics = {
      count,
      recallAt5: round4(mean(byCatRecalls[cat])),
      mrrAt5: round4(mean(byCatMrrs[cat])),
      ndcgAt5: round4(mean(byCatNdcgs[cat])),
    };
    if (byCatTop1[cat] && byCatTop1[cat]!.length > 0) {
      entry.top1Accuracy = round4(mean(byCatTop1[cat]!));
    }
    if (cat === 'negative_refusal') {
      const refusal = mean(negRefusals);
      entry.refusalAccuracy = round4(refusal);
      entry.falsePositiveRate = round4(1 - refusal);
    }
    byCategory[cat] = entry;
  }

  const refusalAccuracy = round4(mean(negRefusals));
  const totalCases =
    dataset.retrievalCases.length +
    dataset.dedupCases.length +
    dataset.staleLifecycleCases.length +
    dataset.conflictCases.length;

  return {
    datasetName: dataset.name,
    localFilesLoaded,
    corpusDocCount: dataset.corpus.length,
    totalCases,
    positiveRetrievalCases: allPosRecalls.length,
    negativeRetrievalCases: negRefusals.length,
    summary: {
      recallAt5: round4(mean(allPosRecalls)),
      mrrAt5: round4(mean(allPosMrrs)),
      ndcgAt5: round4(mean(allPosNdcgs)),
      refusalAccuracy,
      falsePositiveRate: round4(1 - refusalAccuracy),
      paraphraseRecallAt5: byCategory.paraphrase_alias.recallAt5,
      wiki1HopRecallAt5: byCategory.wiki_1hop.recallAt5,
      recencyTop1Accuracy: byCategory.recency_vs_old_usage.top1Accuracy ?? 0,
      intentTop1Accuracy: byCategory.intent_ranking.top1Accuracy ?? 0,
      dedupDetectionRate: round4(
        dedup.collisionTotal > 0 ? dedup.collisionDetected / dedup.collisionTotal : 1
      ),
      dedupControlPassRate: round4(
        dedup.controlTotal > 0 ? dedup.controlPassed / dedup.controlTotal : 1
      ),
      staleProtectionPassRate: round4(
        staleLifecycle.protectionTotal > 0
          ? staleLifecycle.protectionPassed / staleLifecycle.protectionTotal
          : 1
      ),
      staleControlPassRate: round4(
        staleLifecycle.controlTotal > 0
          ? staleLifecycle.controlPassed / staleLifecycle.controlTotal
          : 1
      ),
      conflictExposurePassRate: round4(
        conflictExposure.conflictTotal > 0
          ? conflictExposure.conflictPassed / conflictExposure.conflictTotal
          : 1
      ),
      conflictControlPassRate: round4(
        conflictExposure.controlTotal > 0
          ? conflictExposure.controlPassed / conflictExposure.controlTotal
          : 1
      ),
    },
    byCategory,
    dedup,
    staleLifecycle,
    conflictExposure,
    failures,
  };
}
