import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export type NativeBinaryFormat = 'mach-o' | 'fat-mach-o' | 'elf' | 'pe';

export type AgyExecutableInspection =
  | { ok: true; kind: 'native'; format: NativeBinaryFormat; path: string; resolvedPath: string }
  | {
      ok: true;
      kind: 'wrapper';
      format: NativeBinaryFormat;
      path: string;
      resolvedPath: string;
      targetPath: string;
    }
  | {
      ok: false;
      reason: 'missing' | 'not-file' | 'unreadable' | 'ide-shim' | 'not-native';
      path: string;
      resolvedPath?: string;
      /** 带 `#!` 的普通脚本，认不出它最终启动什么 */
      script?: true;
    };

export type AgyBinaryLookupResult =
  | { ok: true; path: string; format?: NativeBinaryFormat }
  | { ok: false; reason: 'ide-shim-only' | 'not-found'; rejectedShims: string[] };

const HEADER_PROBE_BYTES = 4096;
const MAX_WRAPPER_DEPTH = 3;

const IDE_SHIM_SCRIPT_PATTERNS: readonly RegExp[] = [
  /\bELECTRON_RUN_AS_NODE\b/,
  /Contents\/MacOS\//i,
  /Contents\/Resources\/app\b/i,
  /\.app\/Contents\//i,
  /\bresources[/\\]app[/\\]/i,
  /\bout[/\\]cli\.js\b/i,
  /\bopen\s+-[a-zA-Z]*a\b/,
  /\bosascript\b/,
  /\bxdg-open\b/,
  /--(?:new-window|reuse-window|openExternal)\b/,
];

const APP_BUNDLE_SCRIPT_PATH = /\.app\/Contents\//i;
const SHELL_EXEC_TARGET = /^\s*exec\s+(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`;&|<>()]+))(?:\s|$)/;

export interface AgyExtraArgs {
  geminiDir?: string;
  addDirs?: readonly string[];
  disableDefaultCustomizations?: boolean;
}

const acpHelpCache = new Map<string, string>();

/** 按二进制路径 + mtime 缓存一次 `agy acp --help` 输出，判断当前版本支持的官方参数（如 --include-default-customizations）。 */
export function agySupportsAcpFlag(binaryPath: string, flagName: string): boolean {
  let cacheKey = binaryPath;
  try {
    const st = statSync(binaryPath);
    cacheKey = `${binaryPath}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return false;
  }
  let help = acpHelpCache.get(cacheKey);
  if (help === undefined) {
    try {
      const res = spawnSync(binaryPath, ['acp', '--help'], {
        timeout: 3_000,
        encoding: 'utf8',
        windowsHide: true,
      });
      help = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    } catch {
      help = '';
    }
    if (acpHelpCache.size > 16) acpHelpCache.clear();
    acpHelpCache.set(cacheKey, help);
  }
  return help.includes(flagName);
}

export function agyCommandArgs(skipPermissions: boolean, extra?: AgyExtraArgs): string[] {
  const args = ['acp', '--disable-telemetry'];
  if (extra?.disableDefaultCustomizations) {
    args.push('--include-default-customizations=false');
  }
  if (skipPermissions) args.push('--dangerously-skip-permissions');
  if (extra?.geminiDir) args.push(`--gemini-dir=${extra.geminiDir}`);
  if (extra?.addDirs) {
    for (const dir of extra.addDirs) {
      const trimmed = dir.trim();
      if (trimmed) args.push('--add-dir', trimmed);
    }
  }
  return args;
}

export function agyChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    // 剥离父 Electron 进程的 Crashpad 管道变量，防止钩子 ELECTRON_RUN_AS_NODE 子进程向 stderr 打印失效管道错误
    if (key.toUpperCase() === 'CHROME_CRASHPAD_PIPE_NAME') continue;
    cleaned[key] = value;
  }
  const hasAutoCompactOverride = Object.keys(cleaned).some(
    (key) => key.toUpperCase() === 'AGY_CLI_AUTO_COMPACT_OVERRIDE'
  );
  const rawDisableUpdate = cleaned.AGY_CLI_DISABLE_AUTO_UPDATE?.trim();
  // agy 文档与实测仅认 "true"（传 "1" 仍会触发后台自更新）
  const disableAutoUpdate =
    !rawDisableUpdate || rawDisableUpdate === '1' ? 'true' : rawDisableUpdate;
  return {
    ...cleaned,
    AGY_CLI_DISABLE_AUTO_UPDATE: disableAutoUpdate,
    // agy 默认在 50% 窗口（Gemini 1M 的 524K）提前内部压缩打碎缓存；未显式设置时推迟到 95%
    ...(hasAutoCompactOverride ? {} : { AGY_CLI_AUTO_COMPACT_OVERRIDE: '95%' }),
    // Windows 下供 cmd .cmd 钩子经 UTF-16 环境变量安全读取含中文/非 ASCII 路径的运行时
    AGY_ENSO_NODE_EXEC: cleaned.AGY_ENSO_NODE_EXEC ?? process.execPath,
  };
}

/** 依据文件头魔数识别原生可执行文件：ELF、Mach-O（32/64 大小端）、Fat Mach-O、PE/MZ。 */
export function detectNativeBinaryFormat(header: Uint8Array): NativeBinaryFormat | undefined {
  if (header.length >= 4) {
    const b0 = header[0]!;
    const b1 = header[1]!;
    const b2 = header[2]!;
    const b3 = header[3]!;
    if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return 'elf';
    if (
      (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && (b3 === 0xce || b3 === 0xcf)) ||
      ((b0 === 0xce || b0 === 0xcf) && b1 === 0xfa && b2 === 0xed && b3 === 0xfe)
    ) {
      return 'mach-o';
    }
    if (
      (b0 === 0xca && b1 === 0xfe && b2 === 0xba && (b3 === 0xbe || b3 === 0xbf)) ||
      ((b0 === 0xbe || b0 === 0xbf) && b1 === 0xba && b2 === 0xfe && b3 === 0xca)
    ) {
      return 'fat-mach-o';
    }
  }
  if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) return 'pe';
  return undefined;
}

/** 判断脚本文本/真实路径是否为会拉起 GUI 窗口并挂起的 IDE 启动壳。 */
export function isIdeLauncherScript(script: string, resolvedPath?: string): boolean {
  if (resolvedPath && APP_BUNDLE_SCRIPT_PATH.test(resolvedPath.replace(/\\/g, '/'))) return true;
  return IDE_SHIM_SCRIPT_PATTERNS.some((pattern) => pattern.test(script));
}

function readHeader(target: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(target, 'r');
    const buf = Buffer.alloc(HEADER_PROBE_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEADER_PROBE_BYTES, 0);
    if (bytesRead <= 0) return undefined;
    return buf.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function resolveRealPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function extractWrapperExecTarget(script: string, scriptPath: string): string | undefined {
  for (const rawLine of script.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = SHELL_EXEC_TARGET.exec(line);
    if (!match) continue;
    const rawTarget = match[1] ?? match[2] ?? match[3];
    if (!rawTarget) continue;
    return path.isAbsolute(rawTarget)
      ? rawTarget
      : path.resolve(path.dirname(scriptPath), rawTarget);
  }
  return undefined;
}

function isScriptText(header: Buffer, target: string): boolean {
  if (header.length >= 2 && header[0] === 0x23 && header[1] === 0x21) return true; // #!
  const ext = path.extname(target).toLowerCase();
  if (ext === '.cmd' || ext === '.bat' || ext === '.ps1' || ext === '.sh') return true;
  const text = header.toString('utf8');
  return /^\s*@?(?:echo\s+off|setlocal)\b/im.test(text);
}

/** 检查候选可执行文件是否为原生 agy CLI（或直连原生二进制的薄封装），识别并拒绝 IDE shell shim。 */
export function inspectAgyExecutable(
  target: string,
  depth = 0,
  visited = new Set<string>()
): AgyExecutableInspection {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(target);
  } catch {
    return { ok: false, reason: 'missing', path: target };
  }
  if (!stat.isFile()) return { ok: false, reason: 'not-file', path: target };

  const resolvedPath = resolveRealPath(target);
  if (visited.has(resolvedPath)) {
    return { ok: false, reason: 'not-native', path: target, resolvedPath };
  }
  visited.add(resolvedPath);

  const header = readHeader(target);
  if (!header) return { ok: false, reason: 'unreadable', path: target, resolvedPath };

  const format = detectNativeBinaryFormat(header);
  if (format) {
    return { ok: true, kind: 'native', format, path: target, resolvedPath };
  }

  if (isScriptText(header, resolvedPath) || !header.includes(0)) {
    const script = header.toString('utf8');
    if (isIdeLauncherScript(script, resolvedPath)) {
      return { ok: false, reason: 'ide-shim', path: target, resolvedPath };
    }
    if (depth < MAX_WRAPPER_DEPTH && isScriptText(header, resolvedPath)) {
      const execTarget = extractWrapperExecTarget(script, resolvedPath);
      if (execTarget) {
        const inner = inspectAgyExecutable(execTarget, depth + 1, visited);
        if (inner.ok) {
          return {
            ok: true,
            kind: 'wrapper',
            format: inner.format,
            path: target,
            resolvedPath,
            targetPath: inner.kind === 'wrapper' ? inner.targetPath : inner.resolvedPath,
          };
        }
        if (inner.reason === 'ide-shim') {
          return { ok: false, reason: 'ide-shim', path: target, resolvedPath };
        }
      }
    }
  }

  return {
    ok: false,
    reason: 'not-native',
    path: target,
    resolvedPath,
    ...(header[0] === 0x23 && header[1] === 0x21 ? { script: true as const } : {}),
  };
}

/** 只排除 IDE 壳与跑不起来的文件；用户自己的启动脚本（设代理、node 启动器等）照常可用 */
function isUsable(
  result: AgyExecutableInspection,
  platform: NodeJS.Platform = process.platform
): boolean {
  // Windows 启动不了 #! 脚本
  return result.ok || (result.script === true && platform !== 'win32');
}

function pathCandidatesFor(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
  const delimiter = platform === 'win32' ? ';' : ':';
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

export function locateAgyBinary(input: {
  configured?: string;
  pathHit?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  exists: (target: string) => boolean;
  inspect?: (target: string) => AgyExecutableInspection;
}): AgyBinaryLookupResult {
  const inspect = input.inspect ?? (input.exists === existsSync ? inspectAgyExecutable : undefined);
  const rejectedShims: string[] = [];
  const seen = new Set<string>();

  const check = (
    candidate: string | undefined
  ): { ok: true; path: string; format?: NativeBinaryFormat } | undefined => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) return undefined;
    seen.add(trimmed);
    if (!input.exists(trimmed)) return undefined;
    if (!inspect) return { ok: true, path: trimmed };
    const result = inspect(trimmed);
    if (result.ok) return { ok: true, path: trimmed, format: result.format };
    if (isUsable(result, input.platform)) return { ok: true, path: trimmed };
    if (result.reason === 'ide-shim') rejectedShims.push(trimmed);
    return undefined;
  };

  const configuredHit = check(input.configured);
  if (configuredHit) return configuredHit;

  const explicitPathHit = check(input.pathHit);
  if (explicitPathHit) return explicitPathHit;

  if (input.env) {
    for (const candidate of pathCandidatesFor(input.env, input.platform)) {
      const hit = check(candidate);
      if (hit) return hit;
    }
  }

  if (input.home) {
    const fallbackNames =
      (input.platform ?? process.platform) === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
    for (const name of fallbackNames) {
      const hit = check(path.join(input.home, '.local', 'bin', name));
      if (hit) return hit;
    }
  }

  return rejectedShims.length > 0
    ? { ok: false, reason: 'ide-shim-only', rejectedShims }
    : { ok: false, reason: 'not-found', rejectedShims: [] };
}

export function agyBinaryNotFoundError(
  result: Extract<AgyBinaryLookupResult, { ok: false }>
): string {
  if (result.reason === 'ide-shim-only') {
    const shims = result.rejectedShims.join(', ');
    return (
      `Found an IDE launcher shell shim instead of the native agy CLI binary (${shims}). ` +
      'Install the standalone native agy CLI (for example to ~/.local/bin/agy) or configure the native binary path in settings.'
    );
  }
  return 'agy is not installed. Install the Antigravity CLI and detect again.';
}

export function resolveAgyBinary(input: {
  configured?: string;
  pathHit?: string;
  home?: string;
  exists: (target: string) => boolean;
  inspect?: (target: string) => AgyExecutableInspection;
}): string | undefined {
  const result = locateAgyBinary(input);
  return result.ok ? result.path : undefined;
}

export function agyOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  inspect: (target: string) => AgyExecutableInspection = inspectAgyExecutable
): string | undefined {
  for (const candidate of pathCandidatesFor(env, platform)) {
    if (!existsSync(candidate)) continue;
    if (isUsable(inspect(candidate), platform)) return candidate;
  }
  return undefined;
}
