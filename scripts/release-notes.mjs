#!/usr/bin/env node
// 内测 Release notes（.github/workflows/beta.yml 调用）：
//   node scripts/release-notes.mjs generate --prev <tag|空> --head <sha> --version <ver> --ipa <name> --repo <owner/name>
// stdout 是 release body。取数失败整篇回退旧格式，exit 0；只有参数错误 exit 1。
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const LIMIT = 50;

// 组顺序固定。值是 conventional type，比较前转小写。
const GROUPS = [
  ['新功能', ['feat']],
  ['修复', ['fix']],
  ['性能', ['perf']],
  ['维护', ['refactor', 'chore', 'docs', 'build', 'ci', 'test', 'style']],
  ['其他', []],
];

const TYPE_TO_GROUP = new Map(GROUPS.flatMap(([name, types]) => types.map((type) => [type, name])));

// GitHub squash 的 subject 以 `(#N)` 结尾。
const PR_TRAILER = /\(#(\d+)\)\s*$/;
// type:、type(scope):、type!:、type(scope)!:，冒号后至少一个空格。
const CONVENTIONAL = /^([A-Za-z]+)(?:\([^)]*\))?(?:!)?: +/;

const USAGE =
  'usage: release-notes.mjs generate --prev <tag> --head <sha> --version <ver> --ipa <name> --repo <owner/name>';

function sha7(sha) {
  return String(sha ?? '').slice(0, 7);
}

function iosLine(ipa) {
  return `iOS：\`${ipa}\` 是**未签名**的 ipa（文件名里 ios- 之后是 iOS 版本号与构建号），不能直接安装，需自行重签（AltStore、Sideloadly 或自有证书）。`;
}

function prNumber(subject) {
  const match = PR_TRAILER.exec(subject);
  return match ? Number(match[1]) : null;
}

function withoutTrailer(subject) {
  const match = PR_TRAILER.exec(subject);
  return (match ? subject.slice(0, match.index) : subject).trim();
}

function stripPrefix(text) {
  const match = CONVENTIONAL.exec(text);
  return match ? text.slice(match[0].length).trim() : text;
}

function groupName(text) {
  const match = CONVENTIONAL.exec(text);
  if (!match) return '其他';
  return TYPE_TO_GROUP.get(match[1].toLowerCase()) ?? '其他';
}

/** 旧 beta.yml 正文。prev 为空时没有提交段。 */
export function renderLegacy({ sha, ipa, prev, commits }) {
  const parts = [
    `内测版本（预发布），由 main 上的 ${sha7(sha)} 自动构建，只推送给在设置里把「更新渠道」选为「内测版」的用户。`,
    iosLine(ipa),
  ];
  if (prev) {
    const bullets = (commits ?? []).slice(0, LIMIT).map((subject) => `- ${subject}`);
    parts.push(
      bullets.length
        ? `## 自 ${prev} 以来的提交\n\n${bullets.join('\n')}`
        : `## 自 ${prev} 以来的提交`
    );
  }
  return `${parts.join('\n\n')}\n`;
}

/** 分组正文。commits 已是新→旧；titles 的键是 PR 号。0 条的组不输出。 */
export function renderStructured({ version, sha, ipa, commits, titles }) {
  const buckets = new Map(GROUPS.map(([name]) => [name, []]));
  for (const subject of (commits ?? []).slice(0, LIMIT)) {
    const n = prNumber(subject);
    const titled = n != null && titles && typeof titles[n] === 'string';
    const source = titled ? titles[n].trim() : withoutTrailer(subject);
    const text = stripPrefix(source);
    const line = n != null ? `${text}（#${n}）` : text;
    buckets.get(groupName(source)).push(`- ${line}`);
  }
  const parts = [
    `内测版本（预发布）${version}，由 main 上的 ${sha7(sha)} 自动构建，只推送给内测渠道用户。`,
  ];
  for (const [name] of GROUPS) {
    const items = buckets.get(name);
    if (items.length === 0) continue;
    parts.push(`## ${name} (${items.length})\n\n${items.join('\n')}`);
  }
  parts.push(iosLine(ipa));
  return `${parts.join('\n\n')}\n`;
}

function oneLine(err) {
  const stderr = err && err.stderr != null ? String(err.stderr).trim() : '';
  const msg = (stderr || (err && err.message) || String(err)).split('\n')[0].trim();
  return msg.length > 240 ? msg.slice(0, 240) : msg;
}

function legacyResult(fields, err) {
  return {
    body: renderLegacy({
      sha: fields.head,
      ipa: fields.ipa,
      prev: fields.prev,
      commits: fields.commits,
    }),
    fallback: true,
    reason: oneLine(err),
  };
}

export function gitLogSubjects(prev) {
  if (!prev) return [];
  const out = execFileSync('git', ['log', '--no-merges', '--pretty=%s', `${prev}..HEAD`], {
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out
    .split('\n')
    .filter((line) => line.length > 0)
    .slice(0, LIMIT);
}

export function ghTitle(repo, n) {
  const out = execFileSync('gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '.title'], {
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const text = out.trim();
  if (!text || text === 'null') throw new Error(`PR #${n} has no title`);
  // gh --jq 通常直接打原文；包了一层 JSON 字符串时解开，解析失败由调用方回退。
  if (text.startsWith('"') && text.endsWith('"')) {
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'string' || parsed.trim() === '')
      throw new Error(`PR #${n} has no title`);
    return parsed.trim();
  }
  return text;
}

/**
 * @param {{prev?: string, head?: string, version?: string, ipa?: string, repo?: string}} opts
 * @param {{listCommits?: (prev: string) => string[], fetchTitle?: (n: number) => string}} [deps]
 */
export function generate(opts = {}, deps = {}) {
  const prev = opts.prev ?? '';
  const head = opts.head ?? '';
  const version = opts.version ?? '';
  const ipa = opts.ipa ?? '';
  const repo = opts.repo ?? '';
  const listCommits = deps.listCommits ?? gitLogSubjects;
  const fetchTitle = deps.fetchTitle ?? ((n) => ghTitle(repo, n));

  let commits = [];
  try {
    const listed = listCommits(prev);
    if (!Array.isArray(listed)) throw new Error('commit list is not an array');
    commits = listed.slice(0, LIMIT);
  } catch (err) {
    return legacyResult({ head, ipa, prev, commits: [] }, err);
  }

  if (!repo) return legacyResult({ head, ipa, prev, commits }, new Error('missing --repo'));

  const titles = {};
  const seen = new Set();
  try {
    for (const subject of commits) {
      const n = prNumber(subject);
      if (n == null || seen.has(n)) continue;
      if (seen.size >= LIMIT) break;
      seen.add(n);
      const title = fetchTitle(n);
      if (typeof title !== 'string' || title.trim() === '')
        throw new Error(`PR #${n} has no title`);
      titles[n] = title.trim();
    }
  } catch (err) {
    return legacyResult({ head, ipa, prev, commits }, err);
  }

  return {
    body: renderStructured({ version, sha: head, ipa, commits, titles }),
    fallback: false,
    reason: '',
  };
}

class UsageError extends Error {}

function parseArgs(argv) {
  if (argv[0] !== 'generate') throw new UsageError(USAGE);
  const out = { prev: '', head: '', version: '', ipa: '', repo: '' };
  const keys = new Map([
    ['--prev', 'prev'],
    ['--head', 'head'],
    ['--version', 'version'],
    ['--ipa', 'ipa'],
    ['--repo', 'repo'],
  ]);
  for (let i = 1; i < argv.length; i += 2) {
    const key = keys.get(argv[i]);
    const value = argv[i + 1];
    if (!key || value == null) throw new UsageError(USAGE);
    out[key] = value;
  }
  if (!out.head || !out.version || !out.ipa) throw new UsageError(USAGE);
  return out;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : USAGE);
    process.exitCode = 1;
    return;
  }
  try {
    const { body, reason } = generate(args);
    if (reason) console.error(`release notes fallback: ${reason}`);
    process.stdout.write(body);
  } catch (err) {
    console.error(`release notes fallback: ${oneLine(err)}`);
    process.stdout.write(
      renderLegacy({ sha: args.head, ipa: args.ipa, prev: args.prev, commits: [] })
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
