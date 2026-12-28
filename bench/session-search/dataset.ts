import fs from 'node:fs';
import path from 'node:path';

const MB = 1024 * 1024;

export interface BenchSession {
  index: number;
  sessionId: string;
  filePath: string;
  sizeBytes: number;
  kind: 'big' | 'small' | 'medium' | 'large';
  projectId: string;
  projectName: string;
  mtimeMs: number;
}

export interface BenchDataset {
  rootDir: string;
  sessionsDir: string;
  sessions: BenchSession[];
  totalBytes: number;
  bigSessionIds: { a: string; b: string; c: string };
  subsetDirs: Record<50 | 150 | 300, string>;
  generationMs: number;
}

export interface GenerateDatasetOptions {
  sessionCount: number;
  bigMb: [number, number, number];
  quick: boolean;
}

const FRAGMENTS = [
  '排查跨会话搜索的冷查询与热查询延迟，记录 P50 和 P95。',
  'Reviewed src/main/services/workspaceSearchIndex.ts and @shared/workspaceSearch for duplicate tokenization.',
  'Ran pnpm test and traced SessionManager.listAll reading every jsonl file into allMessagesText.',
  'The worker crashed with ECONNRESET_9472 after retrying the upstream request.',
  '中文分词按 CJK 2-gram 处理，需要覆盖中英文混合内容与路径符号。',
  'Checked buildColdSearchDocs and searchWorkspace behavior on 300 sessions.',
  'Memory usage peaked while joining allMessagesText for large transcripts.',
  'The transcript reader streams the whole file before slicing the last turns.',
  'Need incremental FTS indexing and single-flight to avoid blocking the main thread.',
  'Updated package metadata in pnpm-lock.yaml and verified scripts/test.mjs.',
  '查询包含英文标识符、中文短语和符号路径，例如 @shared/workspaceSearch。',
  'Profiling event loop lag showed long synchronous parse and SQLite insert blocks.',
  '用户反馈搜索结果返回较慢，尤其是在大文件追加内容之后。',
  'SessionManager and better-sqlite3 operate on the Main process event loop.',
  'Use P50/P95 over multiple runs and clean up the temporary benchmark directory.',
  '测试数据包含 300 个会话，其中 3 个大 jsonl 文件合计约 90MB。',
  'Identifier tokenizer splits camelCase and underscore names for FTS5 search_tokens.',
  'The LRU cache holds 64 files or 4MB total with a 512KB single-file limit.',
  '零命中查询会回退到内存扫描并受 64MB 与 3 秒预算限制。',
  'Windowed transcript_read with includeTools re-parses the full file each call.',
  '检查 dist 构建产物与原生模块加载，不涉及本次基准范围。',
  'The benchmark measures cold index build, warm queries, append reindex, and concurrency.',
  '路径 /tmp/enso-bench-session-search 下的数据在测试结束后删除。',
  'Concurrency without single-flight can duplicate full index rebuild work.',
  'Observed tool call output containing long paths and JSON arguments.',
  '记录中文和英文标识符混合的查询词，覆盖多个会话的匹配排序。',
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickFragment(rng: () => number, seq: number): string {
  const base = FRAGMENTS[Math.floor(rng() * FRAGMENTS.length)] ?? FRAGMENTS[0];
  return `${base} [turn ${seq}]`;
}

function buildContent(rng: () => number, seq: number, markerPrefix: string): string {
  const parts: string[] = [];
  if (markerPrefix) parts.push(markerPrefix);
  const count = 3 + Math.floor(rng() * 4);
  for (let i = 0; i < count; i++) {
    parts.push(pickFragment(rng, seq + i));
  }
  return parts.join(' ');
}

function writeSessionFile(opts: {
  filePath: string;
  sessionId: string;
  targetBytes: number;
  index: number;
  rng: () => number;
  mtimeMs: number;
  startMs: number;
}): { sizeBytes: number; lines: number; toolCalls: number } {
  const { filePath, sessionId, targetBytes, index, rng, mtimeMs, startMs } = opts;
  const fd = fs.openSync(filePath, 'w');
  let writtenBytes = 0;
  let chunk = '';
  let chunkBytes = 0;
  let lines = 0;
  let toolCalls = 0;
  let tsMs = startMs;
  let msgIndex = 0;

  const flush = () => {
    if (!chunk) return;
    const buf = Buffer.from(chunk);
    fs.writeSync(fd, buf);
    writtenBytes += buf.length;
    chunk = '';
    chunkBytes = 0;
  };
  const emit = (obj: Record<string, unknown>) => {
    const line = `${JSON.stringify(obj)}\n`;
    chunk += line;
    chunkBytes += Buffer.byteLength(line);
    lines += 1;
    if (chunkBytes >= 256 * 1024) flush();
  };

  try {
    emit({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: new Date(startMs).toISOString(),
      cwd: '/work/bench-project',
    });

    const markerParts: string[] = [];
    if (index % 7 === 0 || index < 3) markerParts.push('permission gate');
    if (index % 9 === 0 || index < 3) markerParts.push('公证 密码过期');
    if (index % 5 === 0 || index < 3) markerParts.push('sync_session_fts_index ECONNRESET_9472');
    if (index % 11 === 0 || index < 3) {
      markerParts.push('notarization workspaceSearchIndex.ts syncSessionFtsIndex');
    }
    const markerPrefix = markerParts.length > 0 ? `基准标记：${markerParts.join('；')}。` : '';

    while (writtenBytes + chunkBytes < targetBytes) {
      const role = msgIndex % 2 === 0 ? 'user' : 'assistant';
      const content = buildContent(rng, msgIndex, msgIndex === 0 ? markerPrefix : '');
      if (role === 'assistant' && msgIndex % 12 === 11) {
        const toolCallId = `call_${sessionId}_${msgIndex}`;
        toolCalls += 1;
        emit({
          type: 'message',
          id: `${sessionId}-m${msgIndex}`,
          timestamp: new Date(tsMs).toISOString(),
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: content },
              {
                type: 'toolCall',
                id: toolCallId,
                name: 'bash',
                arguments: {
                  cmd: 'rg -n "workspaceSearch" src/main/services/workspaceSearchIndex.ts',
                },
              },
            ],
          },
        });
        tsMs += 60_000;
        emit({
          type: 'message',
          id: `${sessionId}-m${msgIndex}-tr`,
          timestamp: new Date(tsMs).toISOString(),
          message: {
            role: 'toolResult',
            toolCallId,
            toolName: 'bash',
            content: [
              {
                type: 'text',
                text: `tool output ${msgIndex}: ${'x'.repeat(160)} ${content.slice(0, 80)}`,
              },
            ],
          },
        });
        tsMs += 60_000;
      } else {
        emit({
          type: 'message',
          id: `${sessionId}-m${msgIndex}`,
          timestamp: new Date(tsMs).toISOString(),
          message: { role, content },
        });
        tsMs += 60_000;
      }
      msgIndex += 1;
    }
    flush();
  } finally {
    fs.closeSync(fd);
  }
  const dt = new Date(mtimeMs);
  fs.utimesSync(filePath, dt, dt);
  return { sizeBytes: writtenBytes, lines, toolCalls };
}

export function generateBenchDataset(rootDir: string, opts: GenerateDatasetOptions): BenchDataset {
  const startedAt = Date.now();
  const sessionsDir = path.join(rootDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rng = mulberry32(0x5eed1234);
  const baseMtime = Date.UTC(2026, 11, 1);
  const baseMsgTs = Date.UTC(2026, 0, 1);
  const sessions: BenchSession[] = [];

  for (let i = 0; i < opts.sessionCount; i++) {
    const sessionId = `bench-session-${String(i).padStart(3, '0')}`;
    const filePath = path.join(sessionsDir, `${sessionId}.jsonl`);
    let targetBytes: number;
    let kind: BenchSession['kind'];
    if (i < 3) {
      targetBytes = Math.round(opts.bigMb[i] * MB);
      kind = 'big';
    } else if (opts.quick) {
      targetBytes = Math.round((0.04 + rng() * 0.08) * MB);
      kind = 'small';
    } else if (i % 3 === 0) {
      targetBytes = Math.round((0.1 + rng() * 0.4) * MB);
      kind = 'small';
    } else if (i % 3 === 1) {
      targetBytes = Math.round((0.5 + rng() * 0.7) * MB);
      kind = 'medium';
    } else {
      targetBytes = Math.round((1.2 + rng() * 0.8) * MB);
      kind = 'large';
    }
    // 大文件设成较旧 mtime，零命中/回退内存扫描先遍历较新的中小会话。
    const mtimeMs = i < 3 ? baseMtime - (400 + i) * 60_000 : baseMtime - (i - 3) * 60_000;
    const written = writeSessionFile({
      filePath,
      sessionId,
      targetBytes,
      index: i,
      rng,
      mtimeMs,
      startMs: baseMsgTs + i * 3_600_000,
    });
    sessions.push({
      index: i,
      sessionId,
      filePath,
      sizeBytes: written.sizeBytes,
      kind,
      projectId: `proj-${i % 3}`,
      projectName: `project-${i % 3}`,
      mtimeMs,
    });
  }

  const totalBytes = sessions.reduce((sum, s) => sum + s.sizeBytes, 0);
  if (!opts.quick && (totalBytes < 300 * MB || totalBytes > 600 * MB)) {
    throw new Error(`dataset total ${(totalBytes / MB).toFixed(1)}MB is outside 300-600MB target`);
  }

  const subsetDirs = { 50: sessionsDir, 150: sessionsDir, 300: sessionsDir };
  for (const count of [50, 150] as const) {
    if (opts.sessionCount < count) continue;
    const dir = path.join(rootDir, `sessions-${count}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const session of sessions.slice(0, count)) {
      fs.linkSync(session.filePath, path.join(dir, path.basename(session.filePath)));
    }
    subsetDirs[count] = dir;
  }

  return {
    rootDir,
    sessionsDir,
    sessions,
    totalBytes,
    bigSessionIds: {
      a: sessions[0]!.sessionId,
      b: sessions[1]!.sessionId,
      c: sessions[2]!.sessionId,
    },
    subsetDirs,
    generationMs: Date.now() - startedAt,
  };
}
