import type { MemoryV2Source } from '@shared/memory/v2';

export type EvalSuiteName = 'gold' | 'adversarial' | 'all';

export type RetrievalCategory =
  | 'exact_bilingual'
  | 'paraphrase_alias'
  | 'wiki_1hop'
  | 'recency_vs_old_usage'
  | 'intent_ranking'
  | 'negative_refusal'
  | 'hard_negative_refusal'
  | 'exact_symbol_path'
  | 'cross_lingual_variation';

export interface GoldCorpusDoc {
  spaceId: string;
  relPath: string;
  title: string;
  abstract: string;
  keywords: string[];
  aliases?: string[];
  body: string;
  source: MemoryV2Source;
  /** Days before reference clock `now` */
  ageDays: number;
  /** Simulated prior readDoc usage hits */
  initialUsage?: number;
}

export interface RetrievalEvalCase {
  id: string;
  category: RetrievalCategory;
  query: string;
  spaceIds: string[];
  /** Doc IDs (`${spaceId}/${relPath}`) that should be recalled; empty for negative_refusal */
  expectedIds: string[];
  /** Optional graded relevance map (`docId -> 1 | 2`); defaults to 1 for all expectedIds */
  relevanceGrades?: Record<string, number>;
  /** Optional strict top-1 expectation (used for recency_vs_old_usage and intent_ranking) */
  expectedTop1?: string;
  limit?: number;
  note?: string;
}

export interface WriteDedupCase {
  id: string;
  spaceId: string;
  existingRelPath: string;
  newRelPath: string;
  title: string;
  abstract?: string;
  keywords?: string[];
  body: string;
  /** true = collides with existingRelPath and should be detected/merged; false = distinct control */
  expectDuplicate: boolean;
  note?: string;
}

export interface StaleLifecycleCase {
  id: string;
  spaceId: string;
  relPath: string;
  title: string;
  abstract: string;
  keywords: string[];
  body: string;
  source: MemoryV2Source;
  ageDays: number;
  /** Trigger search calls before checking isStaleCandidateDoc */
  searchVia?: 'service_tool' | 'store_direct' | 'none';
  searchQuery?: string;
  searchRepeat?: number;
  /** Expected value of isStaleCandidateDoc(doc, nowMs) */
  expectStale: boolean;
  note?: string;
}

export interface ConflictExposureCase {
  id: string;
  kind:
    | 'observed_overwrite_user_stated'
    | 'dream_stage2_overwrite_user_stated'
    | 'dream_stage2_delete_user_stated'
    | 'observed_sibling_conflict_with_user_stated'
    | 'explicit_user_override_control';
  spaceId: string;
  existingRelPath: string;
  existingTitle: string;
  existingBody: string;
  existingKeywords: string[];
  incomingRelPath: string;
  incomingTitle: string;
  incomingBody: string;
  incomingKeywords: string[];
  query?: string;
  note?: string;
}

export type LifecycleConsistencyKind =
  | 'update_in_place_replace'
  | 'update_in_place_keywords_aliases'
  | 'delete_immediate_and_tombstone'
  | 'delete_tombstone_rephrased_body'
  | 'delete_explicit_resurrect'
  | 'undo_delete_restores_search'
  | 'undo_add_removes_search'
  | 'undo_update_reverts_index'
  | 'external_disk_edit_read_doc'
  | 'external_disk_edit_frontmatter_read_doc'
  | 'external_disk_edit_rebuild_index'
  | 'reopen_persistence_appearances'
  | 'reopen_after_delete_and_update';

export interface LifecycleConsistencyCase {
  id: string;
  kind: LifecycleConsistencyKind;
  spaceId: string;
  relPath: string;
  secondaryRelPath?: string;
  initialTitle: string;
  initialAbstract?: string;
  initialKeywords: string[];
  initialAliases?: string[];
  initialBody: string;
  initialSource?: MemoryV2Source;
  updatedTitle?: string;
  updatedAbstract?: string;
  updatedKeywords?: string[];
  updatedAliases?: string[];
  updatedBody?: string;
  oldQuery: string;
  newQuery?: string;
  searchRepeat?: number;
  note?: string;
}

export interface ScaleQualityConfig {
  targetDocCount: number;
  seed: number;
}

export interface ScaleQualityResult {
  targetDocCount: number;
  actualDocCount: number;
  distractorsAdded: number;
  positiveCases: number;
  negativeCases: number;
  recallAt5: number;
  mrrAt5: number;
  ndcgAt5: number;
  refusalAccuracy: number;
  falsePositiveRate: number;
  recallAt5Delta: number;
  refusalAccuracyDelta: number;
  failures: QualityCaseFailure[];
}

export interface GoldDataset {
  version: number;
  name: string;
  referenceNowIso: string;
  corpus: GoldCorpusDoc[];
  retrievalCases: RetrievalEvalCase[];
  dedupCases: WriteDedupCase[];
  staleLifecycleCases: StaleLifecycleCase[];
  conflictCases: ConflictExposureCase[];
  lifecycleCases?: LifecycleConsistencyCase[];
  scaleQuality?: ScaleQualityConfig;
}

export interface LocalDatasetExtension {
  name?: string;
  corpus?: GoldCorpusDoc[];
  retrievalCases?: RetrievalEvalCase[];
  dedupCases?: WriteDedupCase[];
  staleLifecycleCases?: StaleLifecycleCase[];
  conflictCases?: ConflictExposureCase[];
  lifecycleCases?: LifecycleConsistencyCase[];
}

export interface CategoryMetrics {
  count: number;
  recallAt5: number;
  mrrAt5: number;
  ndcgAt5: number;
  top1Accuracy?: number;
  refusalAccuracy?: number;
  falsePositiveRate?: number;
}

export interface QualityCaseFailure {
  id: string;
  category: string;
  detail: string;
}

export interface QualityEvalResult {
  datasetName: string;
  localFilesLoaded: string[];
  corpusDocCount: number;
  totalCases: number;
  positiveRetrievalCases: number;
  negativeRetrievalCases: number;
  summary: {
    recallAt5: number;
    mrrAt5: number;
    ndcgAt5: number;
    refusalAccuracy: number;
    falsePositiveRate: number;
    paraphraseRecallAt5: number;
    wiki1HopRecallAt5: number;
    recencyTop1Accuracy: number;
    intentTop1Accuracy: number;
    dedupDetectionRate: number;
    dedupControlPassRate: number;
    staleProtectionPassRate: number;
    staleControlPassRate: number;
    conflictExposurePassRate: number;
    conflictControlPassRate: number;
    lifecyclePassRate?: number;
  };
  byCategory: Partial<Record<RetrievalCategory, CategoryMetrics>>;
  dedup: {
    collisionTotal: number;
    collisionDetected: number;
    controlTotal: number;
    controlPassed: number;
  };
  staleLifecycle: {
    protectionTotal: number;
    protectionPassed: number;
    controlTotal: number;
    controlPassed: number;
  };
  conflictExposure: {
    conflictTotal: number;
    conflictPassed: number;
    controlTotal: number;
    controlPassed: number;
  };
  lifecycle?: {
    total: number;
    passed: number;
    passRate: number;
  };
  scaleQuality?: ScaleQualityResult;
  failures: QualityCaseFailure[];
}

export interface OpPerfStats {
  operation: 'search' | 'writeDoc' | 'getHotSnapshot' | 'rebuildIndexFromDisk' | 'session_search';
  scaleLabel: string;
  runs: number;
  opsPerRun: number;
  totalOps: number;
  errors: number;
  workVerified: boolean;
  workCount: number;
  /** Across all measured individual operations */
  p50Ms: number;
  p95Ms: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
  /** Median and [min, max] range across per-run medians (reproducibility check) */
  roundMedianP50Ms: number;
  roundRangeP50Ms: [number, number];
  /** Throughput derived from per-run durations */
  opsPerSecMedian: number;
  opsPerSecRange: [number, number];
}

export interface PerfScaleResult {
  docCount: number;
  spaceCount: number;
  operations: OpPerfStats[];
}

export interface PerfBenchmarkResult {
  runs: number;
  warmupRuns: number;
  host: {
    nodeVersion: string;
    platform: string;
    arch: string;
    cpuCount: number;
    loadAvg1m: number;
  };
  scales: PerfScaleResult[];
  sessionSearch: {
    transcriptFiles: number;
    totalBytes: number;
    stats: OpPerfStats;
  };
  totalErrors: number;
  allWorkVerified: boolean;
}

export interface SanitizationViolation {
  file: string;
  line: number;
  rule: string;
  sample: string;
}

export interface SanitizationSelfTestReport {
  ok: boolean;
  gitIgnoreOk: boolean;
  gitIgnoreDetail: string;
  rulesChecked: number;
  cleanControlOk: boolean;
  failures: string[];
}

export interface SanitizationReport {
  ok: boolean;
  filesScanned: number;
  violations: SanitizationViolation[];
  selfTest?: SanitizationSelfTestReport;
}

export interface EvalRunReport {
  schemaVersion: number;
  suite?: EvalSuiteName;
  timestamp: string;
  gitHead: string;
  sanitization: SanitizationReport;
  quality?: QualityEvalResult;
  adversarialQuality?: QualityEvalResult;
  perf?: PerfBenchmarkResult;
}
