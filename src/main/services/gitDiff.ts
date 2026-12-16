import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { GitDiffFile, GitDiffResult } from '@shared/types/gitDiff';
import { gitCommand } from '../../shared/gitExecutable';
import { classifyGitFailure, type GitFailureKind } from './gitFailure';

export type { GitDiffFile, GitDiffResult };

const MAX_BYTES = 2_000_000;

export interface GitRunResult {
  /** 真实退出码；spawn 失败或被我们杀掉时为 null——绝不伪造 1 */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 进程没正常跑完的原因。正常退出（无论退出码）时没有 */
  failure?: GitRunFailure;
  /** 原始 error.code（ENOENT 等），排障用 */
  errorCode?: string;
  /** 原始 error.message */
  errorMessage?: string;
}

/** runGit 能给出的失败原因；git 自己说清楚的措辞也归到具体码上 */
export type GitRunFailure = GitFailureKind | 'git-error';

export interface GitDiffHost {
  isDir(dir: string): boolean;
  run(args: string[], cwd: string): Promise<GitRunResult>;
  readFile(absPath: string): Promise<string | null>;
}

function splitNul(buf: string): string[] {
  return buf.split('\0').filter((part) => part.length > 0);
}

export function parseNameStatus(buf: string): { status: string; path: string }[] {
  const tokens = splitNul(buf);
  const out: { status: string; path: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    const code = status[0];
    if ((code === 'R' || code === 'C') && i + 2 < tokens.length) {
      i += 2;
      continue;
    }
    const filePath = tokens[i + 1];
    if (!filePath) break;
    i += 1;
    out.push({ status: code, path: filePath });
  }
  return out;
}

function mapStatus(code: string): GitDiffFile['status'] | null {
  if (code === 'M' || code === 'T') return 'modified';
  if (code === 'A') return 'added';
  if (code === 'D') return 'deleted';
  return null;
}

export async function diffHead(cwd: string, host: GitDiffHost): Promise<GitDiffResult> {
  if (!host.isDir(cwd)) return { ok: false, error: 'unavailable' };

  const inside = await host.run(['rev-parse', '--is-inside-work-tree'], cwd);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { ok: false, error: diffFailureOf(inside) };
  }

  // 项目可能是仓库子目录：diff 默认输出相对仓库根、且含子目录外的改动，而 ls-files 输出相对 cwd；
  // --relative 让两者都只取 cwd 之下、路径相对 cwd，与读文件时 path.join(cwd, rel) 一致
  const [named, others] = await Promise.all([
    host.run(['diff', 'HEAD', '--name-status', '-z', '--no-renames', '--relative'], cwd),
    host.run(['ls-files', '--others', '--exclude-standard', '-z'], cwd),
  ]);

  const files: GitDiffFile[] = [];
  const seen = new Set<string>();

  for (const entry of parseNameStatus(named.stdout)) {
    const status = mapStatus(entry.status);
    if (!status) continue;
    const file = await loadFile(cwd, entry.path, status, host);
    if (!file) continue;
    seen.add(entry.path);
    files.push(file);
  }

  for (const rel of splitNul(others.stdout)) {
    if (seen.has(rel)) continue;
    const file = await loadFile(cwd, rel, 'untracked', host);
    if (file) files.push(file);
  }

  return { ok: true, files };
}

/**
 * rev-parse 失败的原因：只有 git 真的答了「不是仓库」才算 not-repo，其余（找不到 git、
 * 被 dubious ownership 拒绝、超时）各有各的码，UI 上才不用一句「不是仓库」打发用户。
 */
function diffFailureOf(run: GitRunResult): Extract<GitDiffResult, { ok: false }>['error'] {
  switch (run.failure) {
    case 'missing-git':
    case 'dubious-ownership':
    case 'timeout':
      return run.failure;
    case 'git-error':
      return 'git-error';
    default:
      return 'not-repo';
  }
}

async function loadFile(
  cwd: string,
  rel: string,
  status: GitDiffFile['status'],
  host: GitDiffHost
): Promise<GitDiffFile | null> {
  const abs = path.join(cwd, rel);
  let oldText = '';
  let newText = '';

  if (status === 'modified' || status === 'deleted') {
    // `HEAD:path` 按仓库根解析，`HEAD:./path` 才按 cwd 解析，与上面相对 cwd 的路径对应
    const shown = await host.run(['show', `HEAD:./${rel}`], cwd);
    if (shown.code !== 0) return null;
    oldText = shown.stdout;
  }
  if (status !== 'deleted') {
    const current = await host.readFile(abs);
    if (current == null) return null;
    newText = current;
  }
  if (oldText === newText) return null;
  return { path: rel, status, oldText, newText };
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function localGitDiffHost(): GitDiffHost {
  return {
    isDir,
    run: (args, cwd) => runGit(args, cwd),
    readFile: async (absPath) => readUtf8(absPath),
  };
}

function readUtf8(filePath: string): string | null {
  try {
    // 不跟随符号链接：仓库里的链接可指向工作区外的任意文件（与 gitVersionControl 的 workingText 一致）
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const buf = readFileSync(filePath);
    if (buf.includes(0)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

export function runGit(
  args: string[],
  cwd: string,
  opts?: { maxBuffer?: number; timeoutMs?: number }
): Promise<GitRunResult> {
  const maxBuffer = opts?.maxBuffer ?? GIT_MAX_BUFFER_BYTES;
  const timeoutMs = opts?.timeoutMs ?? GIT_TIMEOUT_MS;
  return new Promise((resolve) => {
    const child = spawn(gitCommand(), args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const finish = (result: GitRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish({
        code: null,
        stdout: '',
        stderr: 'git timed out',
        failure: 'timeout',
        errorMessage: `git 在 ${timeoutMs}ms 内没有结束`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        try {
          child.kill('SIGKILL');
        } catch {}
        finish({
          code: null,
          stdout: '',
          stderr: 'git output exceeded maxBuffer',
          failure: 'git-error',
          errorMessage: `git 输出超过 ${maxBuffer} 字节`,
        });
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (stderrBytes + chunk.length <= maxBuffer) {
        stderr.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    // spawn 失败（git 不在 PATH）没有退出码，也没有 stderr：原样保留 error.code/message
    child.on('error', (error: NodeJS.ErrnoException) => {
      const errorCode = typeof error.code === 'string' ? error.code : undefined;
      const kind =
        classifyGitFailure({ errorCode, stderr: '', message: error.message }) ?? 'git-error';
      finish({
        code: null,
        stdout: '',
        stderr: Buffer.concat(stderr).toString('utf8'),
        failure: kind,
        ...(errorCode ? { errorCode } : {}),
        errorMessage: error.message,
      });
    });
    child.on('close', (code, signal) => {
      const stdoutText = Buffer.concat(stdout).toString('utf8');
      const stderrText = Buffer.concat(stderr).toString('utf8');
      if (code === null && signal) {
        // 被外部信号杀掉：没有退出码，不给它编一个
        const kind =
          classifyGitFailure({ stderr: stderrText, message: `git 被信号 ${signal} 终止` }) ??
          'git-error';
        finish({
          code: null,
          stdout: stdoutText,
          stderr: stderrText,
          failure: kind,
          errorMessage: `git 被信号 ${signal} 终止`,
        });
        return;
      }
      if (code === 0) {
        finish({ code, stdout: stdoutText, stderr: stderrText });
        return;
      }
      const kind =
        classifyGitFailure({
          stderr: stderrText,
          message: stderrText,
        }) ?? 'git-error';
      finish({
        code,
        stdout: stdoutText,
        stderr: stderrText,
        failure: kind,
      });
    });
  });
}
