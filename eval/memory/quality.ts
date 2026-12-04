import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serializeMemoryMarkdown, spaceIdToSubdir } from '@shared/memory/v2';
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
  DateFilterSummary,
  GoldCorpusDoc,
  GoldDataset,
  LifecycleConsistencyCase,
  LocalDatasetExtension,
  QualityCaseFailure,
  QualityEvalResult,
  QualitySuiteName,
  RetrievalCategory,
  ScaleQualityResult,
  StaleLifecycleCase,
  Text2DateFixture,
  WriteDedupCase,
} from './types';

const GOLD_RETRIEVAL_CATEGORIES: readonly RetrievalCategory[] = [
  'exact_bilingual',
  'paraphrase_alias',
  'wiki_1hop',
  'recency_vs_old_usage',
  'intent_ranking',
  'negative_refusal',
];

const ALL_RETRIEVAL_CATEGORIES: readonly RetrievalCategory[] = [
  ...GOLD_RETRIEVAL_CATEGORIES,
  'exact_symbol_path',
  'cross_lingual_variation',
  'hard_negative_refusal',
  'relative_time',
  'relative_time_control',
];

interface DateBounds {
  updatedAfter?: string;
  updatedBefore?: string;
}

type DateBoundsFor = (query: string) => DateBounds;

const NO_DATE_BOUNDS: DateBoundsFor = () => ({});

const TEXT2DATE_FIXTURE = 'text2date-ranges.json';

function shiftIsoDate(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/** Maps a query to the envelope of its offline text2date ranges; queries without ranges get no filter. */
function loadText2DateBounds(
  evalDir: string,
  suite: QualitySuiteName,
  referenceNowIso: string,
  padDays: number
): DateBoundsFor {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(evalDir, 'fixtures', TEXT2DATE_FIXTURE), 'utf8')
  ) as Text2DateFixture;
  const entry = fixture.suites[suite];
  if (!entry) throw new Error(`${TEXT2DATE_FIXTURE} has no parses for suite "${suite}"`);
  const refDate = referenceNowIso.slice(0, 10);
  if (entry.anchorDate !== refDate) {
    throw new Error(
      `${TEXT2DATE_FIXTURE} suite "${suite}" was parsed with anchor ${entry.anchorDate}, dataset reference is ${refDate}`
    );
  }
  return (query) => {
    const parsed = entry.queries[query];
    if (!parsed) {
      throw new Error(
        `${TEXT2DATE_FIXTURE} is missing query "${query}" (suite ${suite}); regenerate it per README or pass --no-local`
      );
    }
    if (parsed.ranges.length === 0) return {};
    const starts = parsed.ranges.map((r) => r.start);
    const ends = parsed.ranges.map((r) => r.end);
    const bounds: DateBounds = {};
    if (!starts.includes(null)) bounds.updatedAfter = (starts as string[]).sort()[0];
    if (!ends.includes(null)) {
      bounds.updatedBefore = shiftIsoDate((ends as string[]).sort()[ends.length - 1], padDays);
    }
    return bounds;
  };
}

function isNegativeCategory(cat: RetrievalCategory): boolean {
  return cat === 'negative_refusal' || cat === 'hard_negative_refusal';
}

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

export function loadDataset(
  evalDir: string,
  suite: QualitySuiteName,
  opts: { includeLocal?: boolean } = {}
): { dataset: GoldDataset; localFilesLoaded: string[] } {
  const fixtureName = `${suite}.json`;
  const fixturePath = path.join(evalDir, 'fixtures', fixtureName);
  const base = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as GoldDataset;
  const dataset: GoldDataset = {
    ...base,
    corpus: [...base.corpus],
    retrievalCases: [...base.retrievalCases],
    dedupCases: [...(base.dedupCases ?? [])],
    staleLifecycleCases: [...(base.staleLifecycleCases ?? [])],
    conflictCases: [...(base.conflictCases ?? [])],
    lifecycleCases: [...(base.lifecycleCases ?? [])],
  };

  const localFilesLoaded: string[] = [];
  if (suite === 'gold' && opts.includeLocal !== false) {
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
        if (Array.isArray(parsed.lifecycleCases)) {
          dataset.lifecycleCases?.push(...parsed.lifecycleCases);
        }
        localFilesLoaded.push(file);
      }
    }
  }

  return { dataset, localFilesLoaded };
}

export function loadGoldDataset(
  evalDir: string,
  opts: { includeLocal?: boolean } = {}
): { dataset: GoldDataset; localFilesLoaded: string[] } {
  return loadDataset(evalDir, 'gold', opts);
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

function docDiskPath(rootDir: string, spaceId: string, relPath: string): string {
  const sub = spaceIdToSubdir(spaceId);
  if (!sub) throw new Error(`Invalid spaceId: ${spaceId}`);
  return path.join(rootDir, sub, relPath);
}

function evalLifecycleConsistency(
  cases: readonly LifecycleConsistencyCase[],
  refNowMs: number,
  failures: QualityCaseFailure[]
): { total: number; passed: number; passRate: number } {
  let total = 0;
  let passed = 0;

  for (const c of cases) {
    total += 1;
    const dir = makeTempDir('enso-eval-lifecycle-');
    let store: MemoryV2Store | null = new MemoryV2Store(dir);
    try {
      const id = `${c.spaceId}/${c.relPath}`;
      const secondaryId = c.secondaryRelPath ? `${c.spaceId}/${c.secondaryRelPath}` : null;
      const t0 = new Date(refNowMs - 5 * 86_400_000);
      const t1 = new Date(refNowMs - 1 * 86_400_000);

      const seedInitial = () =>
        store!.writeDoc({
          spaceId: c.spaceId,
          relPath: c.relPath,
          title: c.initialTitle,
          abstract: c.initialAbstract,
          keywords: c.initialKeywords,
          ...(c.initialAliases && c.initialAliases.length > 0 ? { aliases: c.initialAliases } : {}),
          body: c.initialBody,
          source: c.initialSource ?? 'user_stated',
          allowResurrect: true,
          now: t0,
        });

      const searchIds = (s: MemoryV2Store, query: string): string[] =>
        s.search({ query, spaceIds: [c.spaceId], limit: 8 }).map((h) => h.id);

      const fail = (detail: string) => {
        failures.push({ id: c.id, category: `lifecycle:${c.kind}`, detail });
      };

      if (c.kind === 'update_in_place_replace' || c.kind === 'update_in_place_keywords_aliases') {
        const w1 = seedInitial();
        if (w1.status !== 'written') {
          fail(`Initial write failed: ${w1.reason}`);
          continue;
        }
        const beforeHits = searchIds(store, c.oldQuery);
        if (!beforeHits.includes(id)) {
          fail(`Pre-update search for oldQuery missed ${id} (got=[${beforeHits.join(', ')}])`);
          continue;
        }
        const w2 = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.relPath,
          title: c.updatedTitle ?? c.initialTitle,
          abstract: c.updatedAbstract,
          keywords: c.updatedKeywords ?? [],
          aliases: c.updatedAliases ?? [],
          body: c.updatedBody ?? c.initialBody,
          source: c.initialSource ?? 'user_stated',
          allowResurrect: true,
          now: t1,
        });
        if (w2.status !== 'written') {
          fail(`In-place update failed: ${w2.reason}`);
          continue;
        }
        const oldAfter = searchIds(store, c.oldQuery);
        const newAfter = searchIds(store, c.newQuery ?? '');
        if (!oldAfter.includes(id) && newAfter.includes(id)) {
          passed += 1;
        } else {
          fail(
            `After update: oldQuery hit=${oldAfter.includes(id)} [${oldAfter.join(', ')}], newQuery hit=${newAfter.includes(id)} [${newAfter.join(', ')}]`
          );
        }
      } else if (c.kind === 'delete_immediate_and_tombstone') {
        const w1 = seedInitial();
        if (w1.status !== 'written') {
          fail(`Initial write failed: ${w1.reason}`);
          continue;
        }
        const beforeHits = searchIds(store, c.oldQuery);
        if (!beforeHits.includes(id)) {
          fail(`Pre-delete search missed ${id}`);
          continue;
        }
        const del = store.deleteDoc(c.spaceId, c.relPath, 'adversarial_delete');
        const afterDeleteHits = searchIds(store, c.oldQuery);
        const bgRewrite = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.relPath,
          title: c.initialTitle,
          keywords: c.initialKeywords,
          body: c.initialBody,
          source: 'observed',
          allowResurrect: false,
          now: t1,
        });
        const afterRewriteHits = searchIds(store, c.oldQuery);
        if (
          del.deleted &&
          !afterDeleteHits.includes(id) &&
          bgRewrite.status === 'blocked_by_tombstone' &&
          !afterRewriteHits.includes(id)
        ) {
          passed += 1;
        } else {
          fail(
            `deleted=${del.deleted}, afterDeleteHit=${afterDeleteHits.includes(id)}, bgRewrite=${bgRewrite.status}, afterRewriteHit=${afterRewriteHits.includes(id)}`
          );
        }
      } else if (c.kind === 'delete_tombstone_rephrased_body') {
        const w1 = seedInitial();
        if (w1.status !== 'written' || !c.secondaryRelPath || !secondaryId) {
          fail('Invalid fixture setup for delete_tombstone_rephrased_body');
          continue;
        }
        searchIds(store, c.oldQuery);
        store.deleteDoc(c.spaceId, c.relPath, 'adversarial_delete');
        const bgRewrite = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.secondaryRelPath,
          title: c.updatedTitle ?? c.initialTitle,
          keywords: c.updatedKeywords ?? c.initialKeywords,
          body: c.updatedBody ?? c.initialBody,
          source: 'observed',
          allowResurrect: false,
          now: t1,
        });
        const hitsAfter = searchIds(store, c.oldQuery);
        if (
          bgRewrite.status === 'blocked_by_tombstone' &&
          !hitsAfter.includes(id) &&
          !hitsAfter.includes(secondaryId)
        ) {
          passed += 1;
        } else {
          fail(
            `Expected blocked_by_tombstone on sibling rewrite ${c.secondaryRelPath}, got status=${bgRewrite.status}, hits=[${hitsAfter.join(', ')}]`
          );
        }
      } else if (c.kind === 'delete_explicit_resurrect') {
        seedInitial();
        searchIds(store, c.oldQuery);
        store.deleteDoc(c.spaceId, c.relPath, 'adversarial_delete');
        const afterDelete = searchIds(store, c.oldQuery);
        const resurrect = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.relPath,
          title: c.initialTitle,
          keywords: c.initialKeywords,
          body: c.initialBody,
          source: 'user_stated',
          allowResurrect: true,
          now: t1,
        });
        const afterResurrect = searchIds(store, c.oldQuery);
        if (
          !afterDelete.includes(id) &&
          resurrect.status === 'written' &&
          afterResurrect.includes(id)
        ) {
          passed += 1;
        } else {
          fail(
            `afterDeleteHit=${afterDelete.includes(id)}, resurrect=${resurrect.status}, afterResurrectHit=${afterResurrect.includes(id)}`
          );
        }
      } else if (c.kind === 'undo_delete_restores_search') {
        seedInitial();
        const beforeHits = searchIds(store, c.oldQuery);
        if (!beforeHits.includes(id)) {
          fail(`Pre-delete search missed ${id}`);
          continue;
        }
        const del = store.deleteDoc(c.spaceId, c.relPath, 'dream_prune');
        const diff = store.recordDiff({
          spaceId: c.spaceId,
          trigger: 'dream',
          summary: 'Delete doc in dream pass',
          operations: [
            {
              op: 'delete',
              spaceId: c.spaceId,
              relPath: c.relPath,
              beforeMarkdown: del.beforeMarkdown,
              afterMarkdown: null,
              reason: 'test delete',
            },
          ],
        });
        const midHits = searchIds(store, c.oldQuery);
        const undo = store.undoDiff(diff.id);
        const restoredHits = searchIds(store, c.oldQuery);
        if (!midHits.includes(id) && undo.ok && undo.restored >= 1 && restoredHits.includes(id)) {
          passed += 1;
        } else {
          fail(
            `midHit=${midHits.includes(id)}, undo.ok=${undo.ok}, restored=${undo.restored}, restoredHit=${restoredHits.includes(id)}`
          );
        }
      } else if (c.kind === 'undo_add_removes_search') {
        const w1 = seedInitial();
        if (w1.status !== 'written') {
          fail(`Initial write failed: ${w1.reason}`);
          continue;
        }
        const absPath = docDiskPath(dir, c.spaceId, c.relPath);
        const rawAfter = fs.readFileSync(absPath, 'utf8');
        const diff = store.recordDiff({
          spaceId: c.spaceId,
          trigger: 'dream',
          summary: 'Add doc in dream pass',
          operations: [
            {
              op: 'add',
              spaceId: c.spaceId,
              relPath: c.relPath,
              beforeMarkdown: null,
              afterMarkdown: rawAfter,
              reason: 'test add',
            },
          ],
        });
        const beforeHits = searchIds(store, c.oldQuery);
        const undo = store.undoDiff(diff.id);
        const afterHits = searchIds(store, c.oldQuery);
        const readAfter = store.readDoc(c.spaceId, c.relPath, { recordUsage: false });
        if (beforeHits.includes(id) && undo.ok && !afterHits.includes(id) && readAfter === null) {
          passed += 1;
        } else {
          fail(
            `beforeHit=${beforeHits.includes(id)}, undo.ok=${undo.ok}, afterHit=${afterHits.includes(id)}, readAfter=${readAfter ? 'present' : 'null'}`
          );
        }
      } else if (c.kind === 'undo_update_reverts_index') {
        seedInitial();
        const absPath = docDiskPath(dir, c.spaceId, c.relPath);
        const v1Raw = fs.readFileSync(absPath, 'utf8');
        const v1Hits = searchIds(store, c.oldQuery);
        store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.relPath,
          title: c.updatedTitle ?? c.initialTitle,
          abstract: c.updatedAbstract,
          keywords: c.updatedKeywords ?? [],
          aliases: c.updatedAliases ?? [],
          body: c.updatedBody ?? c.initialBody,
          source: 'user_stated',
          allowResurrect: true,
          now: t1,
        });
        const v2Raw = fs.readFileSync(absPath, 'utf8');
        const diff = store.recordDiff({
          spaceId: c.spaceId,
          trigger: 'dream',
          summary: 'Update doc v1 -> v2',
          operations: [
            {
              op: 'update',
              spaceId: c.spaceId,
              relPath: c.relPath,
              beforeMarkdown: v1Raw,
              afterMarkdown: v2Raw,
              reason: 'test update',
            },
          ],
        });
        const midNew = searchIds(store, c.newQuery ?? '');
        const midOld = searchIds(store, c.oldQuery);
        const undo = store.undoDiff(diff.id);
        const revertedOld = searchIds(store, c.oldQuery);
        const revertedNew = searchIds(store, c.newQuery ?? '');
        if (
          v1Hits.includes(id) &&
          midNew.includes(id) &&
          !midOld.includes(id) &&
          undo.ok &&
          revertedOld.includes(id) &&
          !revertedNew.includes(id)
        ) {
          passed += 1;
        } else {
          fail(
            `v1=${v1Hits.includes(id)}, midNew=${midNew.includes(id)}, midOld=${midOld.includes(id)}, undo=${undo.ok}, revertedOld=${revertedOld.includes(id)}, revertedNew=${revertedNew.includes(id)}`
          );
        }
      } else if (
        c.kind === 'external_disk_edit_read_doc' ||
        c.kind === 'external_disk_edit_frontmatter_read_doc'
      ) {
        seedInitial();
        const beforeHits = searchIds(store, c.oldQuery);
        if (!beforeHits.includes(id)) {
          fail(`Pre-edit search missed ${id}`);
          continue;
        }
        const absPath = docDiskPath(dir, c.spaceId, c.relPath);
        const nextBody =
          c.kind === 'external_disk_edit_frontmatter_read_doc'
            ? c.initialBody
            : (c.updatedBody ?? c.initialBody);
        const nextMd = serializeMemoryMarkdown(
          {
            title: c.updatedTitle ?? c.initialTitle,
            abstract: c.updatedAbstract ?? c.initialAbstract ?? c.updatedTitle ?? c.initialTitle,
            keywords: c.updatedKeywords ?? c.initialKeywords,
            ...(c.updatedAliases && c.updatedAliases.length > 0
              ? { aliases: c.updatedAliases }
              : {}),
            source: c.initialSource ?? 'user_stated',
            createdAt: t0.toISOString(),
            updatedAt: t1.toISOString(),
          },
          nextBody
        );
        fs.writeFileSync(absPath, nextMd, 'utf8');
        store.readDoc(c.spaceId, c.relPath, { recordUsage: false });

        const oldAfter = searchIds(store, c.oldQuery);
        const newAfter = searchIds(store, c.newQuery ?? '');
        if (!oldAfter.includes(id) && newAfter.includes(id)) {
          passed += 1;
        } else {
          fail(
            `After external disk edit + readDoc: oldQuery hit=${oldAfter.includes(id)} [${oldAfter.join(', ')}], newQuery hit=${newAfter.includes(id)} [${newAfter.join(', ')}]`
          );
        }
      } else if (c.kind === 'external_disk_edit_rebuild_index') {
        seedInitial();
        const beforeHits = searchIds(store, c.oldQuery);
        if (!beforeHits.includes(id)) {
          fail(`Pre-edit search missed ${id}`);
          continue;
        }
        const absPath = docDiskPath(dir, c.spaceId, c.relPath);
        const updatedMd = serializeMemoryMarkdown(
          {
            title: c.updatedTitle ?? c.initialTitle,
            abstract: c.updatedAbstract ?? c.updatedTitle ?? c.initialTitle,
            keywords: c.updatedKeywords ?? [],
            source: 'user_stated',
            createdAt: t0.toISOString(),
            updatedAt: t1.toISOString(),
          },
          c.updatedBody ?? c.initialBody
        );
        fs.writeFileSync(absPath, updatedMd, 'utf8');

        if (c.secondaryRelPath) {
          const secPath = docDiskPath(dir, c.spaceId, c.secondaryRelPath);
          fs.mkdirSync(path.dirname(secPath), { recursive: true });
          const secMd = serializeMemoryMarkdown(
            {
              title: 'OpenTofu State Backend Notes',
              abstract: 'External unmanaged markdown dropped directly into space directory.',
              keywords: ['OpenTofu', 'state-lock', 'unmanaged-disk'],
              source: 'user_stated',
              createdAt: t1.toISOString(),
              updatedAt: t1.toISOString(),
            },
            'OpenTofu replaces legacy HCL runners using state-lock backend verification.'
          );
          fs.writeFileSync(secPath, secMd, 'utf8');
        }

        store.rebuildIndexFromDisk();
        const oldAfter = searchIds(store, c.oldQuery);
        const newAfter = searchIds(store, c.newQuery ?? '');
        const secHits = c.secondaryRelPath ? searchIds(store, 'OpenTofu state-lock') : [];
        const secOk = !secondaryId || secHits.includes(secondaryId);
        if (!oldAfter.includes(id) && newAfter.includes(id) && secOk) {
          passed += 1;
        } else {
          fail(
            `After rebuildIndexFromDisk: oldHit=${oldAfter.includes(id)}, newHit=${newAfter.includes(id)}, secOk=${secOk}`
          );
        }
      } else if (c.kind === 'reopen_persistence_appearances') {
        seedInitial();
        const repeat = c.searchRepeat ?? 4;
        let firstHits: string[] = [];
        for (let i = 0; i < repeat; i++) {
          firstHits = searchIds(store, c.oldQuery);
        }
        store.close();
        store = new MemoryV2Store(dir);
        const reopenedDoc = store.readDoc(c.spaceId, c.relPath, { recordUsage: false });
        const reopenedHits = searchIds(store, c.oldQuery);
        const sameHits =
          firstHits.length > 0 &&
          firstHits.length === reopenedHits.length &&
          firstHits.every((h, idx) => h === reopenedHits[idx]);
        const appearancesPersisted = (reopenedDoc?.appearances ?? 0) >= repeat;
        if (sameHits && appearancesPersisted) {
          passed += 1;
        } else {
          fail(
            `sameHits=${sameHits} (before=[${firstHits.join(', ')}], after=[${reopenedHits.join(', ')}]), appearances=${reopenedDoc?.appearances ?? -1} (expected >= ${repeat})`
          );
        }
      } else if (c.kind === 'reopen_after_delete_and_update') {
        seedInitial();
        if (!c.secondaryRelPath || !secondaryId) {
          fail('Missing secondaryRelPath for reopen_after_delete_and_update');
          continue;
        }
        const docBBody =
          'Transient staging ingress rule for ephemeral sandbox preview deployments.';
        store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.secondaryRelPath,
          title: 'Ephemeral Preview Ingress',
          keywords: ['ephemeral-preview-ingress', 'staging-sandbox'],
          body: docBBody,
          source: 'observed',
          allowResurrect: true,
          now: t0,
        });
        // Warm index on both
        searchIds(store, c.oldQuery);
        searchIds(store, 'ephemeral-preview-ingress');
        // Mutate A, delete B
        store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.relPath,
          title: c.updatedTitle ?? c.initialTitle,
          abstract: c.updatedAbstract,
          keywords: c.updatedKeywords ?? [],
          body: c.updatedBody ?? c.initialBody,
          source: 'user_stated',
          allowResurrect: true,
          now: t1,
        });
        store.deleteDoc(c.spaceId, c.secondaryRelPath, 'cleanup');
        store.close();
        store = new MemoryV2Store(dir);

        const aOld = searchIds(store, c.oldQuery);
        const aNew = searchIds(store, c.newQuery ?? '');
        const bHits = searchIds(store, 'ephemeral-preview-ingress');
        const bRewrite = store.writeDoc({
          spaceId: c.spaceId,
          relPath: c.secondaryRelPath,
          title: 'Ephemeral Preview Ingress',
          keywords: ['ephemeral-preview-ingress'],
          body: docBBody,
          source: 'observed',
          allowResurrect: false,
          now: t1,
        });
        if (
          !aOld.includes(id) &&
          aNew.includes(id) &&
          !bHits.includes(secondaryId) &&
          bRewrite.status === 'blocked_by_tombstone'
        ) {
          passed += 1;
        } else {
          fail(
            `After reopen: aOld=${aOld.includes(id)}, aNew=${aNew.includes(id)}, bHit=${bHits.includes(secondaryId)}, bRewrite=${bRewrite.status}`
          );
        }
      }
    } finally {
      store?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    total,
    passed,
    passRate: round4(total > 0 ? passed / total : 1),
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SCALE_DISTRACTOR_TOPICS: readonly {
  folder: string;
  slug: string;
  titlePrefix: string;
  keywords: string[];
  body: string;
}[] = [
  {
    folder: 'decisions',
    slug: 'feature-flag-bucketing',
    titlePrefix: 'Feature Flag Cohort Bucketing Strategy',
    keywords: ['feature-flag', 'murmurhash', 'rollout', 'kill-switch', '灰度发布'],
    body: 'Assign users to percentage rollout cohorts deterministically with murmurhash3 over tenantId and flagKey. Keep an instant kill-switch override in runtime config.',
  },
  {
    folder: 'architecture',
    slug: 'svg-icon-sprite',
    titlePrefix: 'SVG Symbol Sprite Bundling Convention',
    keywords: ['SVG', 'sprite', 'icons', 'aria-hidden', '图标雪碧图'],
    body: 'Compile inline SVG icons into a single symbol sprite sheet at build time with currentColor stroke inheritance and aria-hidden defaults on decorative glyphs.',
  },
  {
    folder: 'preferences',
    slug: 'css-subgrid-layout',
    titlePrefix: 'Dashboard Card CSS Subgrid Alignment',
    keywords: ['CSS', 'subgrid', 'container-query', 'layout', '响应式网格'],
    body: 'Use CSS subgrid for multi-column dashboard cards so headers, metric rows, and footer action bars align horizontally across variable copy lengths.',
  },
  {
    folder: 'infra',
    slug: 'i18n-icu-bundles',
    titlePrefix: 'ICU MessageFormat Locale Chunk Splitting',
    keywords: ['i18n', 'ICU', 'locale', 'pluralization', '国际化分包'],
    body: 'Load compiled ICU locale catalogs lazily per language code and fall back missing keys to en-US without blocking initial paint.',
  },
  {
    folder: 'experiences',
    slug: 'pdf-invoice-fonts',
    titlePrefix: 'Server PDF Invoice Page-Break & Font Embedding',
    keywords: ['PDF', 'invoice', 'Noto', 'page-break', '账单导出'],
    body: 'Embed subsetted Noto Sans CJK fonts in generated invoice PDFs and apply break-inside avoid on summary totals so line items never split across pages.',
  },
  {
    folder: 'infra',
    slug: 'webp-asset-pipeline',
    titlePrefix: 'Static Image Sharp WebP Transcoding Pipeline',
    keywords: ['WebP', 'AVIF', 'Sharp', 'srcset', '图片压缩'],
    body: 'Generate responsive WebP and AVIF asset variants during static builds with content-hashed filenames and immutable one-year CDN cache headers.',
  },
  {
    folder: 'preferences',
    slug: 'storybook-visual-diff',
    titlePrefix: 'Storybook Deterministic Visual Snapshot Hygiene',
    keywords: ['Storybook', 'visual-diff', 'snapshot', 'fonts', '视觉回归'],
    body: 'Freeze system clocks, preload bundled web fonts, and disable CSS animations inside Storybook screenshot stories to eliminate pixel-diff noise.',
  },
  {
    folder: 'experiences',
    slug: 'sentry-breadcrumb-trim',
    titlePrefix: 'Client Error Boundary Breadcrumb Scrubbing',
    keywords: ['Sentry', 'breadcrumbs', 'error-boundary', 'PII', '前端异常上报'],
    body: 'Scrub query strings and authorization headers in beforeBreadcrumb hooks and cap retained UI click breadcrumbs to 40 entries per crash report.',
  },
  {
    folder: 'decisions',
    slug: 'nightly-cron-mutex',
    titlePrefix: 'Nightly Billing Reconciliation Advisory Mutex',
    keywords: ['cron', 'reconciliation', 'mutex', 'checkpoint', '定时任务锁'],
    body: 'Acquire a leased advisory mutex before starting nightly ledger reconciliation and persist cursor checkpoints every 500 accounts for idempotent resume.',
  },
  {
    folder: 'release',
    slug: 'desktop-updater-rings',
    titlePrefix: 'Desktop Auto-Updater Staged Rollout Rings',
    keywords: ['auto-updater', 'delta-manifest', 'staged-rollout', '客户端热更新'],
    body: 'Publish desktop update manifests to canary, beta, and stable rollout rings with SHA-512 blockmap verification before prompting quitAndInstall.',
  },
  {
    folder: 'infra',
    slug: 'systemd-daemon-drain',
    titlePrefix: 'Linux Systemd Graceful SIGTERM Drain Config',
    keywords: ['systemd', 'SIGTERM', 'journald', 'TimeoutStopSec', '进程优雅退出'],
    body: 'Configure TimeoutStopSec=30s and Restart=on-failure in systemd unit files so background workers finish in-flight jobs before exit.',
  },
  {
    folder: 'experiences',
    slug: 'dns-negative-ttl',
    titlePrefix: 'Service Discovery DNS Negative NXDOMAIN Caching',
    keywords: ['DNS', 'TTL', 'NXDOMAIN', 'resolver', '域名解析缓存'],
    body: 'Cap negative NXDOMAIN cache TTL to 5 seconds in internal HTTP resolvers so newly provisioned hostnames become reachable immediately after boot.',
  },
  {
    folder: 'infra',
    slug: 'acme-tls-rotation',
    titlePrefix: 'Automated ACME TLS Certificate Hot Rotation',
    keywords: ['ACME', 'TLS', 'SNI', 'certificate', '证书自动续期'],
    body: 'Renew edge TLS certificates 21 days before expiration via ACME DNS-01 challenge and hot-swap SNI contexts without dropping active sockets.',
  },
  {
    folder: 'experiences',
    slug: 'csv-formula-escape',
    titlePrefix: 'CSV Reporting UTF-8 BOM & Formula Neutralization',
    keywords: ['CSV', 'UTF-8', 'BOM', 'Excel', '报表导出安全'],
    body: 'Prepend UTF-8 BOM for Excel CJK compatibility and prefix cells starting with =, +, -, or @ with a single quote to prevent spreadsheet formula injection.',
  },
  {
    folder: 'architecture',
    slug: 'markdown-rehype-sanitize',
    titlePrefix: 'User Markdown AST Allowlist Sanitization',
    keywords: ['Markdown', 'remark', 'rehype', 'sanitize', '富文本安全'],
    body: 'Parse untrusted markdown through remark-rehype with a strict tag allowlist and force rel=noopener noreferrer on all external anchor links.',
  },
  {
    folder: 'preferences',
    slug: 'a11y-modal-focus-trap',
    titlePrefix: 'Accessible Dialog Focus Trap & Restoration',
    keywords: ['accessibility', 'focus-trap', 'tabindex', 'aria-modal', '无障碍焦点'],
    body: 'Trap keyboard focus inside open modal dialogs, support Escape dismissal, and restore focus to the triggering button when the dialog closes.',
  },
];

function evalScaleQuality(
  dataset: GoldDataset,
  basePositiveRecall: number,
  baseRefusalAccuracy: number,
  refNowMs: number,
  dateBoundsFor: DateBoundsFor
): ScaleQualityResult {
  const cfg = dataset.scaleQuality!;
  const dir = makeTempDir('enso-eval-scale-quality-');
  const store = new MemoryV2Store(dir);
  const scaleFailures: QualityCaseFailure[] = [];

  try {
    seedCorpus(store, dataset.corpus, refNowMs);

    const existingSpaces = [...new Set(dataset.corpus.map((d) => d.spaceId))];
    const targetSpaces = [
      ...existingSpaces,
      ...['proj:mobile', 'proj:data'].filter((s) => !existingSpaces.includes(s)),
    ];
    const distractorsNeeded = Math.max(0, cfg.targetDocCount - dataset.corpus.length);
    const rng = mulberry32(cfg.seed);

    for (let i = 0; i < distractorsNeeded; i++) {
      const spaceId = targetSpaces[i % targetSpaces.length];
      const topic =
        SCALE_DISTRACTOR_TOPICS[(i + Math.floor(rng() * 3)) % SCALE_DISTRACTOR_TOPICS.length];
      const variant = String(i + 1).padStart(4, '0');
      const relPath = `${topic.folder}/distractor-${topic.slug}-${variant}.md`;
      const ageDays = 1 + Math.floor(rng() * 180);
      const res = store.writeDoc({
        spaceId,
        relPath,
        title: `${topic.titlePrefix} (#${variant})`,
        abstract: `${topic.titlePrefix} note for workspace ${spaceId} revision ${variant}.`,
        keywords: [...topic.keywords, `cohort-${i % 23}`],
        body: `${topic.body}\n\nWorkspace ${spaceId} operational record #${variant} covering standard configuration, monitoring, and deployment hygiene.`,
        source: i % 4 === 0 ? 'user_stated' : 'observed',
        allowResurrect: true,
        now: new Date(refNowMs - ageDays * 86_400_000),
      });
      if (res.status !== 'written') {
        throw new Error(`Failed to seed scale distractor ${spaceId}/${relPath}: ${res.reason}`);
      }
    }

    const posRecalls: number[] = [];
    const posMrrs: number[] = [];
    const posNdcgs: number[] = [];
    const negRefusals: number[] = [];

    for (const c of dataset.retrievalCases) {
      const hits = store.search({
        query: c.query,
        spaceIds: c.spaceIds,
        limit: c.limit ?? 8,
        ...dateBoundsFor(c.query),
      });
      const retrievedIds = hits.map((h) => h.id);

      if (isNegativeCategory(c.category)) {
        const refused = retrievedIds.length === 0 ? 1 : 0;
        negRefusals.push(refused);
        if (!refused) {
          scaleFailures.push({
            id: c.id,
            category: `scale1500:${c.category}`,
            detail: `Expected 0 hits at 1500 docs, got ${retrievedIds.length}: [${retrievedIds.slice(0, 3).join(', ')}]`,
          });
        }
        continue;
      }

      const r5 = recallAtK(retrievedIds, c.expectedIds, 5);
      const m5 = mrrAtK(retrievedIds, c.expectedIds, 5);
      const n5 = ndcgAtK(retrievedIds, c.expectedIds, c.relevanceGrades, 5);
      posRecalls.push(r5);
      posMrrs.push(m5);
      posNdcgs.push(n5);
      if (r5 < 1) {
        scaleFailures.push({
          id: c.id,
          category: `scale1500:${c.category}`,
          detail: `Recall@5=${round4(r5)} at 1500 docs expected=[${c.expectedIds.join(', ')}] got top5=[${retrievedIds.slice(0, 5).join(', ')}]`,
        });
      }
    }

    const recallAt5 = round4(mean(posRecalls));
    const refusalAccuracy = round4(mean(negRefusals));
    const actualDocCount = dataset.corpus.length + distractorsNeeded;

    return {
      targetDocCount: cfg.targetDocCount,
      actualDocCount,
      distractorsAdded: distractorsNeeded,
      positiveCases: posRecalls.length,
      negativeCases: negRefusals.length,
      recallAt5,
      mrrAt5: round4(mean(posMrrs)),
      ndcgAt5: round4(mean(posNdcgs)),
      refusalAccuracy,
      falsePositiveRate: round4(1 - refusalAccuracy),
      recallAt5Delta: round4(recallAt5 - basePositiveRecall),
      refusalAccuracyDelta: round4(refusalAccuracy - baseRefusalAccuracy),
      failures: scaleFailures,
    };
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function runQualityEval(
  evalDir: string,
  opts: {
    includeLocal?: boolean;
    suite?: QualitySuiteName;
    /** Pass text2date's offline ranges as updatedAfter/updatedBefore; end widened by padDays */
    text2date?: { padDays: number };
  } = {}
): Promise<QualityEvalResult> {
  const suite = opts.suite ?? 'gold';
  const { dataset, localFilesLoaded } = loadDataset(evalDir, suite, opts);
  const refNowMs = Date.parse(dataset.referenceNowIso);
  const failures: QualityCaseFailure[] = [];
  const dateBoundsFor = opts.text2date
    ? loadText2DateBounds(evalDir, suite, dataset.referenceNowIso, opts.text2date.padDays)
    : NO_DATE_BOUNDS;
  let filteredCases = 0;

  // 1. Retrieval & Ranking Suite
  const retrievalDir = makeTempDir('enso-eval-retrieval-');
  const store = new MemoryV2Store(retrievalDir);

  const byCatRecalls = {} as Record<RetrievalCategory, number[]>;
  const byCatMrrs = {} as Record<RetrievalCategory, number[]>;
  const byCatNdcgs = {} as Record<RetrievalCategory, number[]>;
  for (const cat of ALL_RETRIEVAL_CATEGORIES) {
    byCatRecalls[cat] = [];
    byCatMrrs[cat] = [];
    byCatNdcgs[cat] = [];
  }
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
      const bounds = dateBoundsFor(c.query);
      if (bounds.updatedAfter || bounds.updatedBefore) filteredCases += 1;
      const hits = store.search({
        query: c.query,
        spaceIds: c.spaceIds,
        limit: c.limit ?? 8,
        ...bounds,
      });
      const retrievedIds = hits.map((h) => h.id);

      if (isNegativeCategory(c.category)) {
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
          detail: `Recall@5=${round4(r5)} expected=[${c.expectedIds.join(', ')}] got top5=[${retrievedIds.slice(0, 5).join(', ')}]${bounds.updatedAfter || bounds.updatedBefore ? ` dateFilter=${bounds.updatedAfter ?? '*'}..${bounds.updatedBefore ?? '*'}` : ''}`,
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

  // 5. Lifecycle & Index Consistency Suite (adversarial)
  const lifecycleCases = dataset.lifecycleCases ?? [];
  const lifecycle =
    lifecycleCases.length > 0
      ? evalLifecycleConsistency(lifecycleCases, refNowMs, failures)
      : undefined;

  const byCategory: Partial<Record<RetrievalCategory, CategoryMetrics>> = {};
  const categoriesToEmit =
    suite === 'gold'
      ? GOLD_RETRIEVAL_CATEGORIES
      : ALL_RETRIEVAL_CATEGORIES.filter((cat) => byCatRecalls[cat].length > 0);

  for (const cat of categoriesToEmit) {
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
    if (isNegativeCategory(cat)) {
      const refusal = mean(byCatRecalls[cat]);
      entry.refusalAccuracy = round4(refusal);
      entry.falsePositiveRate = round4(1 - refusal);
    }
    byCategory[cat] = entry;
  }

  const baseRecallAt5 = round4(mean(allPosRecalls));
  const refusalAccuracy = round4(mean(negRefusals));

  // 6. Optional Scale Quality Check (e.g., 1,500 docs)
  const scaleQuality = dataset.scaleQuality
    ? evalScaleQuality(dataset, baseRecallAt5, refusalAccuracy, refNowMs, dateBoundsFor)
    : undefined;
  const dateFilter: DateFilterSummary | undefined = opts.text2date
    ? {
        source: 'text2date',
        padDays: opts.text2date.padDays,
        filteredCases,
        totalCases: dataset.retrievalCases.length,
      }
    : undefined;

  const totalCases =
    dataset.retrievalCases.length +
    dataset.dedupCases.length +
    dataset.staleLifecycleCases.length +
    dataset.conflictCases.length +
    lifecycleCases.length;

  return {
    datasetName: dataset.name,
    localFilesLoaded,
    corpusDocCount: dataset.corpus.length,
    totalCases,
    positiveRetrievalCases: allPosRecalls.length,
    negativeRetrievalCases: negRefusals.length,
    summary: {
      recallAt5: baseRecallAt5,
      mrrAt5: round4(mean(allPosMrrs)),
      ndcgAt5: round4(mean(allPosNdcgs)),
      refusalAccuracy,
      falsePositiveRate: round4(1 - refusalAccuracy),
      paraphraseRecallAt5:
        byCategory.paraphrase_alias?.recallAt5 ??
        byCategory.cross_lingual_variation?.recallAt5 ??
        0,
      wiki1HopRecallAt5: byCategory.wiki_1hop?.recallAt5 ?? 0,
      recencyTop1Accuracy: byCategory.recency_vs_old_usage?.top1Accuracy ?? 0,
      intentTop1Accuracy: byCategory.intent_ranking?.top1Accuracy ?? 0,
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
      ...(lifecycle ? { lifecyclePassRate: lifecycle.passRate } : {}),
    },
    byCategory,
    dedup,
    staleLifecycle,
    conflictExposure,
    ...(lifecycle ? { lifecycle } : {}),
    ...(scaleQuality ? { scaleQuality } : {}),
    ...(dateFilter ? { dateFilter } : {}),
    failures,
  };
}
