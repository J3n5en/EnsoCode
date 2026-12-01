import type { MemoryV2Category } from '@shared/memory/v2';

/**
 * Memory v2 双语 FTS5 分词、意图清洗与开发领域双语概念扩展。
 *
 * 设计要点：
 * 1. 索引仅切「英文词（按 . : / - _ 拆分，跳过单字符）+ CJK 2-gram」，去掉查询端不使用的 CJK 3-gram，
 *    索引体积与写入/重建耗时大幅下降；
 * 2. 先做零成本规则意图识别，再在保留核心主题词的前提下剥离自然语言意图壳词（如「为什么决定用」「报错怎么修」），
 *    避免壳词碎片污染覆盖度门控；
 * 3. 内置零依赖中英双语软件工程概念同义表，以概念组（AND-of-tokens 变体）参与召回与覆盖度门控，
 *    既打通中英跨语种查询，又不稀释覆盖度分母，守住 0% 误报拒答边界。
 */

const EN_STOPWORDS = new Set([
  'a',
  'about',
  'all',
  'also',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'been',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'into',
  'is',
  'it',
  'just',
  'me',
  'my',
  'not',
  'of',
  'on',
  'or',
  'our',
  'should',
  'some',
  'that',
  'the',
  'this',
  'to',
  'us',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const CJK_STOP_2GRAMS = new Set([
  '怎么',
  '怎样',
  '什么',
  '如何',
  '为什',
  '可以',
  '进行',
  '关于',
  '一个',
  '一下',
  '以及',
  '是否',
  '需要',
  '应该',
  '使用',
  '通过',
  '这个',
  '那个',
  '现在',
  '以前',
  '之前',
  '之后',
  '上次',
  '相关',
  '问题',
  '方式',
  '方法',
  '时候',
  '如果',
  '或者',
  '没有',
  '已经',
  '还是',
  '所有',
  '就是',
  '不是',
  '我们',
  '我的',
  '哪些',
  '哪里',
  '记得',
  '请问',
  '帮我',
  '注意',
  '导致',
  '出现',
  '经常',
  '一直',
  '一般',
  '容易',
  '可能',
  '以后',
  '这里',
  '那里',
  '这样',
  '那样',
  '为了',
  '因为',
  '所以',
  '但是',
  '不过',
  '其实',
  '然后',
]);

const GENERIC_SINGLE_TERMS = new Set(['memory', 'error', 'code']);

const INTENT_DECISIONS_RE =
  /(?:为什么(?:选|用|不用|决定|放弃|改用|采用|切换)|为何(?:选|用|不用|改用|放弃)|决策|选型|方案对比|架构决定|权衡|取舍)|\b(?:why\s+(?:did\s+we|do\s+we|choose|chose|use|avoid|not\s+use|switch|pick|drop)|decisions?|trade-?offs?|architecture\s+choice|rationale|instead\s+of)\b/i;

const INTENT_PREFERENCES_RE =
  /(?:偏好|习惯|规范|风格|原则|规则|约定|(?:回复|审查|代码|编码|格式|提交|测试|输出)要求|总是|不要(?:输出|使用|做)|喜欢用)|\b(?:preferences?|habits?|conventions?|style\s+guide|coding\s+style|rules?|workflow\s+preference|always\s+use|never\s+use)\b/i;

const INTENT_EXPERIENCES_RE =
  /(?:报错|错误|排障|排查|修复|怎么修|故障|崩溃|异常|踩坑|避坑|复盘|坑)|\b(?:errors?|bugs?|fix(?:ed|ing)?|troubleshoot(?:ing)?|crash(?:ed)?|fail(?:ure|ed)?|pitfalls?|workarounds?|gotchas?|postmortems?|debug(?:ging)?|exceptions?)\b/i;

const INTENT_PROFILE_RE =
  /(?:我的(?:角色|身份|背景|信息|画像)|我是谁|个人信息)|\b(?:my\s+(?:role|profile|background|identity)|who\s+am\s+i)\b/i;

// 通用自然语言壳词（剥离时替换为空格，防止相邻中文拼出垃圾跨界 2-gram）
const UNIVERSAL_SCAFFOLDING_RE =
  /(?:为什么(?:决定不用|决定用|决定|不用|选用|采用|选择|改用|放弃|切换|选|用)?|为何(?:决定|不用|选用|采用|改用|放弃|选|用)?|怎么(?:修复|解决|排查|定位|处理|查|办|修)|如何(?:修复|解决|排查|定位|处理)|上次|之前|以前|我们的|我的|请问|帮我(?:查|找)?)/g;

const INTENT_SCAFFOLDING_MAP: Record<MemoryV2Category, RegExp | null> = {
  decisions: /(?:方案对比|架构决定|选型|决策|决定用|决定|权衡|取舍|方案)/g,
  preferences: /(?:偏好规范|规范偏好|偏好设置|回复要求|偏好|规范|习惯|约定|风格|原则|规则|要求)/g,
  experiences: /(?:报错|错误|排障|排查|修复|故障|崩溃|异常|踩坑|避坑|复盘)/g,
  profile: /(?:我是谁|个人信息|角色|身份|背景|画像)/g,
  context: null,
};

const INTENT_EN_SCAFFOLDING_MAP: Record<MemoryV2Category, RegExp | null> = {
  decisions:
    /\b(?:choose|chose|avoid|switch|pick|drop|decisions?|rationale|trade-?offs?|instead\s+of)\b/gi,
  preferences: /\b(?:preferences?|habits?|conventions?|style\s+guide|coding\s+style|rules?)\b/gi,
  experiences:
    /\b(?:errors?|bugs?|fix(?:ed|ing)?|troubleshoot(?:ing)?|crash(?:ed)?|fail(?:ure|ed)?|pitfalls?|workarounds?|gotchas?|postmortems?|debug(?:ging)?|exceptions?)\b/gi,
  profile: /\b(?:role|profile|background|identity)\b/gi,
  context: null,
};

const DEFAULT_KEYWORDS_RE = /[a-z][a-z0-9_-]{2,24}/g;

export const QUERY_INTENT_BOOST = 1.5;

export interface QueryIntentResult {
  categories: MemoryV2Category[];
  boost: number;
}

/**
 * 零成本规则意图识别：仅在查询明确指向决策/偏好/排障/画像时给出类别加权。
 * 绝不绕过相关性门控，无关查询仍 100% 拒答。
 */
export function detectQueryIntent(query: string): QueryIntentResult {
  const trimmed = query.trim();
  if (!trimmed) return { categories: [], boost: 1 };
  const categories: MemoryV2Category[] = [];
  if (INTENT_DECISIONS_RE.test(trimmed)) categories.push('decisions');
  if (INTENT_PREFERENCES_RE.test(trimmed)) categories.push('preferences');
  if (INTENT_EXPERIENCES_RE.test(trimmed)) categories.push('experiences');
  if (INTENT_PROFILE_RE.test(trimmed)) categories.push('profile');
  return categories.length > 0
    ? { categories, boost: QUERY_INTENT_BOOST }
    : { categories, boost: 1 };
}

function isAsciiLower(c: number): boolean {
  return c >= 97 && c <= 122;
}

function isAsciiAlnum(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

function isIndexSep(c: number): boolean {
  // '.'=46, ':'=58, '/'=47, '-'=45, '_'=95
  return c === 46 || c === 58 || c === 47 || c === 45 || c === 95;
}

function isIndexCont(c: number): boolean {
  return isAsciiAlnum(c) || isIndexSep(c);
}

function isCjk(c: number): boolean {
  return c >= 0x3400 && c <= 0x9fff;
}

function isStrongSingleTerm(term: string): boolean {
  if (term.length < 4 || GENERIC_SINGLE_TERMS.has(term)) return false;
  for (let i = 0; i < term.length; i++) {
    if (!isAsciiAlnum(term.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * 从文本提取用于 FTS5 unicode61 与内存倒排索引的 token 数组：
 * - 英文词按 `. : / - _` 拆分，仅保留含字母且长度>=2 或 纯数字且长度>=4 的词；
 * - 中文连续串切 2-gram（单字仅在 runLen===1 时保留）；不再输出未使用的 3-gram。
 */
export function tokenizeToArray(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const len = lower.length;
  const out: string[] = [];

  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      let hasSep = false;
      i += 1;
      while (i < len) {
        const nc = lower.charCodeAt(i);
        if (!isIndexCont(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        if (!hasSep && isIndexSep(nc)) hasSep = true;
        i += 1;
      }
      if (!hasSep) {
        const wLen = i - start;
        if ((hasLetter && wLen >= 2) || (!hasLetter && wLen >= 4)) {
          out.push(lower.slice(start, i));
        }
      } else {
        let segStart = start;
        let segHasLetter = false;
        for (let k = start; k <= i; k++) {
          const isEnd = k === i || isIndexSep(lower.charCodeAt(k));
          if (isEnd) {
            const segLen = k - segStart;
            if ((segHasLetter && segLen >= 2) || (!segHasLetter && segLen >= 4)) {
              out.push(lower.slice(segStart, k));
            }
            segStart = k + 1;
            segHasLetter = false;
          } else if (!segHasLetter && isAsciiLower(lower.charCodeAt(k))) {
            segHasLetter = true;
          }
        }
      }
      continue;
    }

    if (isCjk(c)) {
      const start = i;
      i += 1;
      while (i < len && isCjk(lower.charCodeAt(i))) i += 1;
      const runLen = i - start;
      if (runLen === 1) {
        out.push(lower.slice(start, i));
      } else {
        for (let k = start; k + 1 < i; k++) {
          out.push(lower.slice(k, k + 2));
        }
      }
      continue;
    }

    i += 1;
  }

  return out;
}

/** 从文本提取用于 FTS5 unicode61 索引的空格分隔 token 串（英文词 + CJK 2-gram） */
export function tokenizeForFtsIndex(text: string): string {
  return tokenizeToArray(text).join(' ');
}

// ---------------------------------------------------------------------------
// 内置零依赖中英双语软件工程概念同义表（~160 个通用研发概念）
// 每个概念组由若干规范化表达组成：多词表达采用 AND 变体，避免单词误召回。
// ---------------------------------------------------------------------------

const DEV_CONCEPT_SYNONYMS: readonly (readonly string[])[] = [
  // Git / Code Review / VCS
  ['合并请求', '拉取请求', 'pr', 'pull request'],
  ['代码审查', '代码评审', 'code review', 'review', '审查'],
  ['改动', '变更', '差异', 'diff', 'diffs'],
  ['改动范围', '变更范围', '范围', 'scope', 'scoped'],
  ['最小', '极简', '精简', 'minimal', 'concise'],
  ['重构', 'refactor', 'refactoring'],
  ['提交', 'commit', 'commits'],
  ['分支', 'branch', 'branches'],
  ['工作树', 'worktree', 'worktrees'],
  ['合并', 'merge', 'merging'],
  ['变基', 'rebase'],
  ['冲突', 'conflict', 'conflicts'],
  ['回滚', '撤回', 'revert', 'rollback'],
  ['强推', '强制推送', 'force push'],
  ['锁文件', 'lockfile', 'pnpm lock'],

  // Testing / QA
  ['单元测试', '单测', 'unit test', 'unit testing', 'testing'],
  ['集成测试', 'integration test'],
  ['端到端测试', '端到端', 'e2e'],
  ['临时目录', 'temp dir', 'tmpdir', 'temporary directory'],
  ['隔离', 'isolated', 'isolate'],
  ['确定性', 'deterministic'],
  ['压测', '基准测试', '性能测试', 'benchmark', 'benchmarks'],
  ['模拟', 'mock', 'stub'],
  ['快照', 'snapshot'],
  ['覆盖率', 'coverage'],
  ['回归测试', 'regression'],
  ['断言', 'assert', 'assertion'],

  // Containers / Docker / Infra / Build
  [
    '容器镜像',
    '镜像',
    '容器',
    'docker',
    'dockerfile',
    'container',
    'containers',
    'docker image',
    'container image',
  ],
  ['分层', '镜像层', '多阶段', 'layer', 'layers', 'multi stage'],
  ['缓存', 'cache', 'caching', 'cached'],
  ['瘦身', '轻量', 'slim', 'shrink'],
  ['优化', '提速', '加速', 'optimization', 'optimize', 'acceleration'],
  ['依赖', 'dependency', 'dependencies'],
  ['单仓', '多包仓库', '多包', 'monorepo', 'workspace'],
  ['增量编译', '增量构建', 'incremental', 'incremental build'],
  ['持续集成', '流水线', 'pipeline', 'ci'],
  ['构建', '打包', 'build', 'bundle', 'bundler', 'packaging'],
  ['编译', 'compile', 'compiler', 'recompilation'],
  ['调度', '编排', 'orchestrate', 'orchestration'],
  ['包管理器', '包管理', 'package manager'],
  ['发布', '发版', '部署', 'release', 'deploy', 'deployment', 'distribution'],
  ['产物', '构件', 'artifact', 'artifacts'],
  ['摘要', '校验和', 'digest', 'checksum'],
  ['只读挂载', '挂载', 'mount', 'readonly'],

  // Observability / Telemetry / Queues / Distributed Systems
  ['遥测', 'telemetry'],
  ['链路追踪', '追踪', 'trace', 'tracing', 'span'],
  ['可观测性', '可观测', 'observability', 'metrics'],
  ['背压', '反压', 'backpressure'],
  ['积压', '堆积', 'lag', 'backlog', 'queue'],
  ['丢弃', '抛弃', 'drop', 'dropped', 'discard'],
  ['环形缓冲', '有界队列', '缓冲区', 'ring buffer', 'bounded queue'],
  ['队列', '消息队列', 'queue'],
  ['消息', '帧', 'frames', 'frame', 'messages'],
  ['策略', 'policy'],
  ['日志', '结构化日志', 'logging', 'structured json'],
  ['采样', '采样率', 'sampling'],
  ['告警', '报警', 'alert', 'alerts', 'pager'],
  ['告警风暴', 'alert storm', 'suppression'],
  ['值班', 'oncall', 'escalation'],
  ['静默时段', 'quiet hours'],
  ['去重', 'dedup', 'deduplicate', 'fingerprint'],
  ['熔断', '断路器', 'circuit breaker'],
  ['限流', '速率限制', 'rate limit', 'throttle'],
  ['分布式锁', '锁租约', 'distributed lock', 'lease'],
  ['续期', 'renew', 'renewal'],
  ['死锁', 'deadlock'],
  ['超时', 'timeout', 'timeouts'],
  ['重试', '退避', 'retry', 'backoff'],
  ['心跳', 'heartbeat'],
  ['挂起', '卡死', '阻塞', 'stall', 'stalling', 'hang', 'blocking'],
  ['重入', 'reentrant'],

  // Web / Frontend / SSR / Network
  ['服务端渲染', 'ssr', 'server render', 'server side rendering'],
  ['水合', '注水', 'hydration', 'hydrate'],
  ['不一致', '不匹配', '不兼容', 'mismatch', 'incompatible'],
  ['日期', '时间', '时区', 'date', 'timezone', 'timestamp'],
  ['警告', 'warning', 'warnings'],
  ['跨域', 'cors'],
  ['跨域预检', '预检', 'preflight'],
  ['反向代理', '代理', 'proxy'],
  ['缓冲', 'buffering', 'flush'],
  ['流式', '流式推送', '事件流', 'sse', 'streaming', 'event stream'],
  ['重连', '断线重连', '断点续传', 'reconnect', 'resumption'],
  ['认证', '鉴权', '登录态', 'auth', 'authentication', 'jwt'],
  ['令牌', '刷新令牌', 'token', 'refresh token', 'token rotation'],
  ['会话', 'session'],
  ['状态管理', 'state management', 'store'],
  ['前端', 'frontend'],
  ['后端', '服务端', 'backend', 'server'],
  ['客户端', 'client', 'http client'],
  ['连接池', 'pool', 'connection pool'],
  ['热更新', 'hmr', 'hot reload'],
  ['拦截器', 'interceptor'],
  ['网关', 'gateway'],
  ['端口', 'port'],

  // Native / Electron / Desktop / macOS
  ['原生扩展', '原生模块', '原生插件', 'native addon', 'native module'],
  ['二进制', 'abi', 'binary'],
  ['版本', 'version'],
  ['公证', '苹果公证', 'notarization', 'notarytool'],
  ['签名', '代码签名', 'codesign', 'signing'],
  ['证书', 'certificate', 'cert'],
  ['沙箱', 'sandbox'],
  ['预加载', 'preload'],
  ['进程通信', '跨进程', '主进程通信', 'ipc'],
  ['通道', 'channel'],
  ['主进程', 'main process'],
  ['渲染进程', 'renderer'],
  ['子进程', '工作进程', 'worker', 'child process'],
  ['白屏', 'blank screen'],
  ['托盘', '状态栏', 'tray', 'status bar'],
  ['增量更新', '自动更新', 'updater'],

  // Storage / Databases
  ['本地数据库', '嵌入式数据库', 'sqlite', 'embedded database'],
  ['数据库', 'database', 'db'],
  ['全文检索', '全文索引', 'fts', 'fts5', 'full text'],
  ['分词', '分词器', 'tokenizer'],
  ['主库', '权威源', 'source of truth', 'primary store'],
  ['迁移', '表结构演进', 'migration', 'migrate', 'schema'],
  ['索引', 'index', 'indexing'],
  ['锁表', '表锁', 'table lock'],
  ['锁冲突', '数据库锁', 'busy timeout'],
  ['并发', 'concurrent', 'concurrency', 'wal'],
  ['事务', 'transaction'],
  ['持久化', '存储引擎', '存储', 'storage', 'persistence'],
  ['检查点', 'checkpoint'],

  // Memory / Runtime / Tooling / Security
  ['内存泄漏', '泄漏', 'listener leak', 'memory leak', 'leak'],
  ['内存溢出', '内存暴涨', 'oom', 'heap', 'rss'],
  ['事件监听', '监听器', 'eventemitter', 'listener', 'listeners'],
  ['内存限额', '堆上限', 'cgroup', 'memory limit'],
  ['流式读取', '逐行读取', 'readline', 'line by line'],
  ['垃圾回收', 'gc'],
  ['格式化', '代码格式', 'format', 'formatting'],
  ['代码检查', '静态检查', 'lint', 'linter'],
  ['类型检查', '静态类型', 'typecheck', 'typescript'],
  ['校验库', '参数校验', 'schema validation', 'json schema'],
  ['缩进', 'indent', 'indentation'],
  ['行宽', 'line width', 'linewidth'],
  ['快捷键', '键位', 'shortcuts', 'keymap'],
  ['多光标', 'multicursor'],
  ['安全边界', '权限边界', 'security', 'boundary'],
  ['密钥', '脱敏', 'secret', 'secrets', 'redact'],
  ['环境变量', 'env', 'environment'],
  ['配置文件', '配置', 'config', 'configuration'],
  ['代理地址', 'proxy'],
  ['排障记录', '故障排查', 'troubleshooting', 'incident'],
  ['回复风格', '输出风格', 'reply style'],
  ['简洁中文', '中文回复', 'concise chinese'],
];

interface CompiledConceptEntry {
  variants: string[][];
  isStrongDomain: boolean;
}

const MAX_CJK_CONCEPT_LEN = 6;
const cjkConceptMap = new Map<string, CompiledConceptEntry>();
const cjkConceptFirstChar = new Set<number>();
const enWordConceptMap = new Map<string, CompiledConceptEntry>();
const enBigramConceptMap = new Map<string, CompiledConceptEntry>();

function isAllCjk(s: string): boolean {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    if (!isCjk(s.charCodeAt(i))) return false;
  }
  return true;
}

function phraseToVariantTokens(phrase: string): string[] {
  const toks = tokenizeToArray(phrase);
  if (toks.length === 0) return [];
  // Deduplicate while keeping order
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

function isStrongVariant(variant: readonly string[]): boolean {
  if (variant.length >= 2) return true;
  if (variant.length === 1) {
    const t = variant[0];
    return t.length >= 5 && isStrongSingleTerm(t);
  }
  return false;
}

// 仅对高区分度技术英文单词启用 EN->CN 反向扩展，避免 build/release/date/store 等通用词拉入无关中文文档
const EN_SINGLE_CONCEPT_ALLOWLIST = new Set([
  'pr',
  'e2e',
  'ci',
  'ssr',
  'abi',
  'ipc',
  'cors',
  'sse',
  'oom',
  'oomkilled',
  'jwt',
  'auth',
  'authentication',
  'docker',
  'dockerfile',
  'container',
  'containers',
  'monorepo',
  'worktree',
  'worktrees',
  'notarization',
  'notarytool',
  'codesign',
  'stapler',
  'sqlite',
  'fts',
  'fts5',
  'backpressure',
  'telemetry',
  'observability',
  'hydration',
  'hydrate',
  'deadlock',
  'benchmark',
  'benchmarks',
  'migration',
  'sandbox',
  'preload',
  'preflight',
  'watchdog',
  'debounce',
  'throttle',
  'dedup',
  'deduplicate',
  'oncall',
  'hmr',
  'cgroup',
  'readline',
  'eventemitter',
  'lockfile',
  'tmpdir',
  'vitest',
  'playwright',
]);

// Pre-compile bilingual concept maps once at module load (< 0.5ms)
(function initConceptTables() {
  for (let g = 0; g < DEV_CONCEPT_SYNONYMS.length; g++) {
    const group = DEV_CONCEPT_SYNONYMS[g];
    const variants: string[][] = [];
    const seenVariantKeys = new Set<string>();
    let hasStrong = false;

    for (let i = 0; i < group.length; i++) {
      const v = phraseToVariantTokens(group[i]);
      if (v.length === 0) continue;
      const key = v.join('\0');
      if (seenVariantKeys.has(key)) continue;
      seenVariantKeys.add(key);
      variants.push(v);
      if (!hasStrong && isStrongVariant(v)) hasStrong = true;
    }
    if (variants.length === 0) continue;

    const entry: CompiledConceptEntry = { variants, isStrongDomain: hasStrong };

    const mergeInto = (map: Map<string, CompiledConceptEntry>, key: string) => {
      const existing = map.get(key);
      if (!existing) {
        map.set(key, entry);
        return;
      }
      const mergedKeys = new Set(existing.variants.map((v) => v.join('\0')));
      const mergedVariants = [...existing.variants];
      for (const v of variants) {
        const vk = v.join('\0');
        if (!mergedKeys.has(vk)) {
          mergedKeys.add(vk);
          mergedVariants.push(v);
        }
      }
      map.set(key, {
        variants: mergedVariants,
        isStrongDomain: existing.isStrongDomain || hasStrong,
      });
    };

    for (let i = 0; i < group.length; i++) {
      const raw = group[i].trim().toLowerCase();
      if (!raw) continue;
      if (isAllCjk(raw)) {
        if (raw.length >= 2 && raw.length <= MAX_CJK_CONCEPT_LEN) {
          cjkConceptFirstChar.add(raw.charCodeAt(0));
          mergeInto(cjkConceptMap, raw);
        }
      } else {
        const parts = raw.split(/[\s_-]+/).filter(Boolean);
        if (
          parts.length === 1 &&
          parts[0].length >= 2 &&
          !EN_STOPWORDS.has(parts[0]) &&
          EN_SINGLE_CONCEPT_ALLOWLIST.has(parts[0])
        ) {
          mergeInto(enWordConceptMap, parts[0]);
        } else if (parts.length === 2) {
          mergeInto(enBigramConceptMap, `${parts[0]} ${parts[1]}`);
        }
      }
    }
  }
})();

export type QueryConceptKind = 'ascii' | 'cjk_concept' | 'cjk_uncovered';

export interface QueryConceptGroup {
  /** 查询原文切出的核心词（不含同义词扩展） */
  originalTokens: string[];
  /** 命中该概念的候选变体列表；每个变体需全部 token 命中（AND），变体之间为 OR */
  variants: string[][];
  /** 原词本身是否为高区分度单英文实词 */
  isStrongOriginal: boolean;
  /** 该概念组是否包含明确技术领域多词/高区分度同义变体 */
  isStrongDomain: boolean;
  /** 概念组结构权重：显式英文/已识别 CJK 概念为 1.0，未覆盖连续 CJK 重叠 2-gram 按片段长度降权 */
  weight: number;
  /** 概念组来源类型 */
  kind: QueryConceptKind;
}

export interface ParseSearchQueryOptions {
  /** 是否剥离自然语言意图壳词（默认 true；精确日志检索或内容留存对比应设为 false） */
  stripIntentScaffolding?: boolean;
  /** 是否构建 FTS5 MATCH 串（默认 true；内存倒排索引检索可传 false 省去字符串拼接） */
  buildFtsMatch?: boolean;
}

export interface ParsedSearchQuery {
  /** 用于 FTS5 MATCH 的安全查询串（OR 召回候选，再由覆盖度 + BM25 精筛） */
  ftsMatch: string;
  /** 查询中的实义核心词（原文切词，用于向后兼容的覆盖度门控与 dream 对比） */
  substantiveTerms: string[];
  /** 查询中所有原子检索词（原文切词，含 CJK 2-gram 与英文词） */
  queryUnits: string[];
  /** 概念组（用于双语同义扩展检索与无分母稀释的覆盖度门控） */
  conceptGroups: QueryConceptGroup[];
  /** 检测到的查询意图 */
  intent: QueryIntentResult;
  /** 被剥离的意图壳词（可选弱加分线索，绝不计入覆盖度门控分母） */
  optionalCueTerms: string[];
}

function stripScaffoldingForSearch(
  lower: string,
  intent: QueryIntentResult
): { cleaned: string; cueTerms: string[] } {
  const cueSet = new Set<string>();
  let cleaned = lower.replace(UNIVERSAL_SCAFFOLDING_RE, ' ');

  if (intent.categories.length > 0) {
    const applyEnglishStrip = lower.length <= 120;
    for (let i = 0; i < intent.categories.length; i++) {
      const cat = intent.categories[i];
      const cjkRe = INTENT_SCAFFOLDING_MAP[cat];
      if (cjkRe) {
        cjkRe.lastIndex = 0;
        cleaned = cleaned.replace(cjkRe, (match) => {
          for (const tok of tokenizeToArray(match)) {
            if (!CJK_STOP_2GRAMS.has(tok) && tok.length >= 2) cueSet.add(tok);
          }
          return ' ';
        });
      }
      if (applyEnglishStrip) {
        const enRe = INTENT_EN_SCAFFOLDING_MAP[cat];
        if (enRe) {
          enRe.lastIndex = 0;
          cleaned = cleaned.replace(enRe, (match) => {
            for (const tok of tokenizeToArray(match)) {
              if (!EN_STOPWORDS.has(tok) && tok.length >= 3) cueSet.add(tok);
            }
            return ' ';
          });
        }
      }
    }
  }

  return { cleaned: cleaned.trim(), cueTerms: [...cueSet] };
}

interface ExtractedUnitsAndGroups {
  queryUnits: string[];
  conceptGroups: QueryConceptGroup[];
}

function extractUnitsAndConceptGroups(lower: string): ExtractedUnitsAndGroups {
  const units = new Set<string>();
  const conceptGroups: QueryConceptGroup[] = [];
  const seenGroupKeys = new Set<string>();
  const len = lower.length;

  const pushGroup = (group: QueryConceptGroup) => {
    const key = group.originalTokens.join('\0');
    if (!key || seenGroupKeys.has(key)) return;
    seenGroupKeys.add(key);
    conceptGroups.push(group);
  };

  // 先收集连续的 ASCII 词序列（用于识别 2-word 英文概念如 "pull request", "unit test"）
  const asciiTokens: { word: string; endIdx: number }[] = [];
  const flushAsciiTokens = () => {
    let idx = 0;
    while (idx < asciiTokens.length) {
      if (idx + 1 < asciiTokens.length) {
        const pairKey = `${asciiTokens[idx].word} ${asciiTokens[idx + 1].word}`;
        const biEntry = enBigramConceptMap.get(pairKey);
        if (biEntry) {
          const orig = [asciiTokens[idx].word, asciiTokens[idx + 1].word];
          units.add(orig[0]);
          units.add(orig[1]);
          pushGroup({
            originalTokens: orig,
            variants: reorderVariantsWithOriginal(orig, biEntry.variants),
            isStrongOriginal: true,
            isStrongDomain: true,
            weight: 1,
            kind: 'ascii',
          });
          idx += 2;
          continue;
        }
      }
      const w = asciiTokens[idx].word;
      units.add(w);
      const wordEntry = enWordConceptMap.get(w);
      if (wordEntry) {
        pushGroup({
          originalTokens: [w],
          variants: reorderVariantsWithOriginal([w], wordEntry.variants),
          isStrongOriginal: isStrongSingleTerm(w),
          isStrongDomain: wordEntry.isStrongDomain,
          weight: 1,
          kind: 'ascii',
        });
      } else {
        pushGroup({
          originalTokens: [w],
          variants: [[w]],
          isStrongOriginal: isStrongSingleTerm(w),
          isStrongDomain: false,
          weight: 1,
          kind: 'ascii',
        });
      }
      idx += 1;
    }
    asciiTokens.length = 0;
  };

  const emitUncoveredCjk = (seg: string, totalLen: number) => {
    if (seg.length === 1) {
      if (totalLen <= 2) {
        units.add(seg);
        pushGroup({
          originalTokens: [seg],
          variants: [[seg]],
          isStrongOriginal: false,
          isStrongDomain: false,
          weight: 1,
          kind: 'cjk_uncovered',
        });
      }
      return;
    }
    const bigrams: string[] = [];
    for (let k = 0; k + 1 < seg.length; k++) {
      const bg = seg.slice(k, k + 2);
      if (!CJK_STOP_2GRAMS.has(bg)) {
        bigrams.push(bg);
      }
    }
    if (bigrams.length === 0) return;
    // 连续未覆盖 CJK 片段的重叠 2-gram 共享字符且约半数跨词界：将整段总权重按上限封顶，防止长中文自然句撑爆分母
    const perBigramWeight =
      bigrams.length === 1 ? 0.8 : Math.min(1.5, 0.55 + 0.22 * bigrams.length) / bigrams.length;
    for (let k = 0; k < bigrams.length; k++) {
      const bg = bigrams[k];
      units.add(bg);
      pushGroup({
        originalTokens: [bg],
        variants: [[bg]],
        isStrongOriginal: false,
        isStrongDomain: false,
        weight: perBigramWeight,
        kind: 'cjk_uncovered',
      });
    }
  };

  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      i += 1;
      while (i < len) {
        const nc = lower.charCodeAt(i);
        if (!isAsciiAlnum(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        i += 1;
      }
      const wLen = i - start;
      if ((hasLetter && wLen >= 2) || (!hasLetter && wLen >= 4)) {
        const w = lower.slice(start, i);
        if (!EN_STOPWORDS.has(w)) {
          asciiTokens.push({ word: w, endIdx: i });
        } else {
          flushAsciiTokens();
        }
      } else {
        flushAsciiTokens();
      }
      continue;
    }

    if (isCjk(c)) {
      flushAsciiTokens();
      const start = i;
      i += 1;
      while (i < len && isCjk(lower.charCodeAt(i))) i += 1;
      const run = lower.slice(start, i);
      if (run.length === 1) {
        emitUncoveredCjk(run, len);
        continue;
      }

      // 最长优先匹配 CJK 领域概念，未匹配片段照常切 2-gram
      let pos = 0;
      let uncoveredStart = 0;
      while (pos < run.length) {
        let matchedPhrase: string | null = null;
        let matchedEntry: CompiledConceptEntry | undefined;
        if (cjkConceptFirstChar.has(run.charCodeAt(pos))) {
          const maxTry = Math.min(MAX_CJK_CONCEPT_LEN, run.length - pos);
          for (let tryLen = maxTry; tryLen >= 2; tryLen--) {
            const sub = run.slice(pos, pos + tryLen);
            const found = cjkConceptMap.get(sub);
            if (found) {
              matchedPhrase = sub;
              matchedEntry = found;
              break;
            }
          }
        }
        if (matchedPhrase && matchedEntry) {
          if (pos > uncoveredStart) {
            emitUncoveredCjk(run.slice(uncoveredStart, pos), len);
          }
          const origTokens = phraseToVariantTokens(matchedPhrase);
          for (let t = 0; t < origTokens.length; t++) {
            if (!CJK_STOP_2GRAMS.has(origTokens[t])) units.add(origTokens[t]);
          }
          if (origTokens.length > 0) {
            pushGroup({
              originalTokens: origTokens,
              variants: reorderVariantsWithOriginal(origTokens, matchedEntry.variants),
              isStrongOriginal: false,
              isStrongDomain: matchedEntry.isStrongDomain,
              weight: 1,
              kind: 'cjk_concept',
            });
          }
          pos += matchedPhrase.length;
          uncoveredStart = pos;
        } else {
          pos += 1;
        }
      }
      if (uncoveredStart < run.length) {
        emitUncoveredCjk(run.slice(uncoveredStart), len);
      }
      continue;
    }

    // 空格或连字符/下划线保持英文 2-word 概念连续性，其它标点断开
    if (c !== 32 && c !== 45 && c !== 95 && c !== 9) {
      flushAsciiTokens();
    }
    i += 1;
  }

  flushAsciiTokens();

  // 整句未覆盖 CJK 总权重封顶（满足单调性：识别出更多领域概念不应反而把切碎的未覆盖中文段权重翻倍）
  let hasStructuredConcept = false;
  let uncoveredWeightSum = 0;
  for (let idx = 0; idx < conceptGroups.length; idx++) {
    const g = conceptGroups[idx];
    if (g.kind === 'cjk_uncovered') {
      uncoveredWeightSum += g.weight;
    } else {
      hasStructuredConcept = true;
    }
  }
  const maxUncoveredTotal = hasStructuredConcept ? 1.2 : 1.5;
  if (uncoveredWeightSum > maxUncoveredTotal) {
    const scale = maxUncoveredTotal / uncoveredWeightSum;
    for (let idx = 0; idx < conceptGroups.length; idx++) {
      if (conceptGroups[idx].kind === 'cjk_uncovered') {
        conceptGroups[idx].weight *= scale;
      }
    }
  }

  return { queryUnits: [...units], conceptGroups };
}

function reorderVariantsWithOriginal(
  originalTokens: string[],
  compiledVariants: readonly string[][]
): string[][] {
  const origKey = originalTokens.join('\0');
  const out: string[][] = [originalTokens];
  for (let i = 0; i < compiledVariants.length; i++) {
    const v = compiledVariants[i];
    if (v.join('\0') !== origKey) {
      out.push(v);
    }
  }
  return out;
}

/**
 * 解析用户输入查询：
 * 1. 先识别查询意图；
 * 2. 剥离自然语言意图壳词（仅当剥离后仍保留核心主题词时生效，避免纯意图查询变空）；
 * 3. 抽出高区分度实词与双语概念组，过滤停用词和单数字噪声。
 */
export function parseSearchQuery(query: string, opts?: ParseSearchQueryOptions): ParsedSearchQuery {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const intent = detectQueryIntent(trimmed);
  if (!lower) {
    return {
      ftsMatch: '',
      substantiveTerms: [],
      queryUnits: [],
      conceptGroups: [],
      intent,
      optionalCueTerms: [],
    };
  }

  const stripIntent = opts?.stripIntentScaffolding ?? true;
  let extracted: ExtractedUnitsAndGroups | null = null;
  let optionalCueTerms: string[] = [];

  if (stripIntent) {
    const { cleaned, cueTerms } = stripScaffoldingForSearch(lower, intent);
    extracted = cleaned ? extractUnitsAndConceptGroups(cleaned) : null;
    optionalCueTerms = cueTerms;
  }

  // 若未启用剥离，或剥离壳词后无剩余实词（如用户只搜「我的偏好」），使用原查询切词
  if (!extracted || extracted.queryUnits.length === 0) {
    extracted = extractUnitsAndConceptGroups(lower);
    optionalCueTerms = [];
  }

  const { queryUnits, conceptGroups } = extracted;
  if (queryUnits.length === 0) {
    return {
      ftsMatch: '',
      substantiveTerms: [],
      queryUnits: [],
      conceptGroups: [],
      intent,
      optionalCueTerms: [],
    };
  }

  let ftsMatch = '';
  if (opts?.buildFtsMatch !== false) {
    // 构建 FTS5 MATCH 串（含概念同义词 token，供外置/回退 FTS5 查询复用）
    const ftsTokens = new Set<string>();
    for (let i = 0; i < queryUnits.length && ftsTokens.size < 32; i++) {
      ftsTokens.add(queryUnits[i]);
    }
    for (let g = 0; g < conceptGroups.length && ftsTokens.size < 40; g++) {
      const vars = conceptGroups[g].variants;
      for (let v = 1; v < vars.length && ftsTokens.size < 40; v++) {
        for (let t = 0; t < vars[v].length && ftsTokens.size < 40; t++) {
          ftsTokens.add(vars[v][t]);
        }
      }
    }

    const ftsParts: string[] = [];
    for (const t of ftsTokens) {
      ftsParts.push(t.includes('"') ? `"${t.replace(/"/g, '""')}"` : `"${t}"`);
    }
    ftsMatch = ftsParts.join(' OR ');
  }

  return {
    ftsMatch,
    substantiveTerms: queryUnits,
    queryUnits,
    conceptGroups,
    intent,
    optionalCueTerms,
  };
}

/**
 * 覆盖度门控：计算某篇文档命中了多少比例的查询实词（字符串子串版，供 sessionSearch 等调用方复用）。
 */
export function computeTermCoverage(
  substantiveTerms: readonly string[],
  docTextLower: string
): { matchedCount: number; coverage: number; hasStrongSingleMatch: boolean } {
  const total = substantiveTerms.length;
  if (total === 0) {
    return { matchedCount: 0, coverage: 0, hasStrongSingleMatch: false };
  }
  let matchedCount = 0;
  let hasStrongSingleMatch = false;
  for (let i = 0; i < total; i++) {
    const term = substantiveTerms[i];
    if (docTextLower.includes(term)) {
      matchedCount += 1;
      if (!hasStrongSingleMatch && isStrongSingleTerm(term)) {
        hasStrongSingleMatch = true;
      }
    }
  }
  return {
    matchedCount,
    coverage: matchedCount / total,
    hasStrongSingleMatch,
  };
}

/**
 * 决定候选文档是否通过「相关性下限」：
 * - 单实词查询：命中即可；
 * - 2–3 实词查询：至少命中 1 个高区分度词 或 覆盖 >= 50%；
 * - 4+ 实词长查询（如自然语言整句）：至少命中 2 个实词 且 覆盖 >= 22%（避免沾边 1 个泛词就吐出垃圾）。
 */
export function passesRelevanceGate(
  substantiveTerms: readonly string[],
  docTextLower: string
): { pass: boolean; matchedCount: number; coverage: number } {
  const { matchedCount, coverage, hasStrongSingleMatch } = computeTermCoverage(
    substantiveTerms,
    docTextLower
  );
  if (matchedCount === 0) return { pass: false, matchedCount: 0, coverage: 0 };
  const total = substantiveTerms.length;
  if (total <= 1) return { pass: true, matchedCount, coverage };
  if (total <= 3) {
    return {
      pass: matchedCount >= 2 || hasStrongSingleMatch || coverage >= 0.5,
      matchedCount,
      coverage,
    };
  }
  return {
    pass: matchedCount >= 2 && coverage >= 0.22,
    matchedCount,
    coverage,
  };
}

export interface ConceptGateResult {
  pass: boolean;
  matchedCount: number;
  coverage: number;
  headerCoverage: number;
}

/**
 * 概念组级覆盖度与相关性门控（供内存倒排索引 O(groups) 评估）：
 * - 概念扩展绝不增加分母（`groups.length` 始终等于查询核心概念数）；
 * - 每个变体要求全部 token 同时命中（AND），防止多词概念退化为泛词误匹配；
 * - 4+ 概念查询严格要求命中 >=2 个概念且覆盖 >= 22%，确保无关查询 0% FPR。
 */
export function evaluateConceptGate(
  groups: readonly QueryConceptGroup[],
  hasToken: (tok: string) => boolean,
  hasHeaderToken?: (tok: string) => boolean
): ConceptGateResult {
  const total = groups.length;
  if (total === 0) {
    return { pass: false, matchedCount: 0, coverage: 0, headerCoverage: 0 };
  }

  let matchedCount = 0;
  let totalWeight = 0;
  let matchedWeight = 0;
  let headerMatchedWeight = 0;
  let hasStrongSingleMatch = false;

  for (let g = 0; g < total; g++) {
    const group = groups[g];
    const w = group.weight;
    totalWeight += w;
    const variants = group.variants;
    let groupMatched = false;
    let groupHeaderMatched = false;

    for (let v = 0; v < variants.length; v++) {
      const variant = variants[v];
      let allPresent = true;
      for (let t = 0; t < variant.length; t++) {
        if (!hasToken(variant[t])) {
          allPresent = false;
          break;
        }
      }
      if (allPresent) {
        groupMatched = true;
        if (
          !hasStrongSingleMatch &&
          ((v === 0 && group.isStrongOriginal) || (v > 0 && isStrongVariant(variant)))
        ) {
          hasStrongSingleMatch = true;
        }
        if (hasHeaderToken && !groupHeaderMatched) {
          let allHeader = true;
          for (let t = 0; t < variant.length; t++) {
            if (!hasHeaderToken(variant[t])) {
              allHeader = false;
              break;
            }
          }
          if (allHeader) groupHeaderMatched = true;
        }
      }
    }

    if (groupMatched) {
      matchedCount += 1;
      matchedWeight += w;
    }
    if (groupHeaderMatched) headerMatchedWeight += w;
  }

  if (matchedCount === 0 || totalWeight <= 0) {
    return { pass: false, matchedCount: 0, coverage: 0, headerCoverage: 0 };
  }

  const coverage = matchedWeight / totalWeight;
  const headerCoverage = headerMatchedWeight / totalWeight;
  let pass: boolean;
  if (total <= 1) {
    pass = true;
  } else if (totalWeight <= 3.2) {
    pass = matchedCount >= 2 || hasStrongSingleMatch || coverage >= 0.5;
  } else {
    pass = matchedCount >= 2 && coverage >= 0.22;
  }

  return { pass, matchedCount, coverage, headerCoverage };
}

/** 从标题与正文启发式抽取默认关键词（当模型未显式提供 keywords 时兜底） */
export function extractDefaultKeywords(title: string, body: string, max = 6): string[] {
  const text = `${title}\n${body}`.toLowerCase();
  const counts = new Map<string, number>();
  DEFAULT_KEYWORDS_RE.lastIndex = 0;
  let m: RegExpExecArray | null = DEFAULT_KEYWORDS_RE.exec(text);
  while (m !== null) {
    const w = m[0];
    if (!EN_STOPWORDS.has(w)) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    m = DEFAULT_KEYWORDS_RE.exec(text);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => w);
}
