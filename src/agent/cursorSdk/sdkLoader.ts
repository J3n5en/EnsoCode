import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CURSOR_SDK_DIR_NAME,
  CURSOR_SDK_VERSION,
  cursorSdkPlatformPackage,
} from '@shared/cursorSdk/constants';

export const CURSOR_SDK_READY_MARKER = '.ready';

export interface CursorSdkTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface CursorSdkCustomToolContent {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface CursorSdkCustomTool {
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  execute: (
    args: Record<string, unknown>,
    context: { toolCallId?: string; sessionId?: string }
  ) =>
    | string
    | { content: CursorSdkCustomToolContent[]; isError?: boolean }
    | Promise<string | { content: CursorSdkCustomToolContent[]; isError?: boolean }>;
}

export interface CursorSdkModelSelection {
  id: string;
  params?: Array<{ id: string; value: string }>;
  maxMode?: boolean;
}

export interface CursorSdkDeltaUpdate {
  type?: string;
  text?: string;
  callId?: string;
  usage?: CursorSdkTokenUsage;
  [key: string]: unknown;
}

export interface CursorSdkStreamMessage {
  type: string;
  text?: string;
  usage?: CursorSdkTokenUsage;
  status?: string;
  message?: unknown;
  [key: string]: unknown;
}

export interface CursorSdkRunResult {
  id: string;
  status: 'finished' | 'error' | 'cancelled';
  result?: string;
  error?: { message: string; code?: string };
  usage?: CursorSdkTokenUsage;
}

export interface CursorSdkRun {
  readonly id: string;
  readonly agentId: string;
  readonly status: 'running' | 'finished' | 'error' | 'cancelled';
  stream(): AsyncGenerator<CursorSdkStreamMessage, void>;
  wait(): Promise<CursorSdkRunResult>;
  cancel(): Promise<void>;
  steer?(text: string): Promise<unknown>;
}

export interface CursorSdkUserMessage {
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
}

export interface CursorSdkSendOptions {
  model?: CursorSdkModelSelection;
  mode?: 'agent' | 'plan';
  onDelta?: (args: { update: CursorSdkDeltaUpdate }) => void | Promise<void>;
  local?: {
    force?: boolean;
    customTools?: Record<string, CursorSdkCustomTool>;
  };
}

export interface CursorSdkAgentOptions {
  model?: CursorSdkModelSelection;
  apiKey?: string;
  tools?: string[];
  disallowedTools?: string[];
  mode?: 'agent' | 'plan';
  local?: {
    cwd?: string;
    store?: unknown;
    settingSources?: string[];
    customTools?: Record<string, CursorSdkCustomTool>;
  };
}

export interface CursorSdkAgent {
  readonly agentId: string;
  send(
    message: string | CursorSdkUserMessage,
    options?: CursorSdkSendOptions
  ): Promise<CursorSdkRun>;
  summarize(): Promise<CursorSdkRun>;
  close(): void;
}

export interface CursorSdkModelListItem {
  id: string;
  displayName: string;
  description?: string;
  parameters?: Array<{
    id: string;
    displayName?: string;
    values: Array<{ value: string; displayName?: string }>;
  }>;
  variants?: Array<{
    params: Array<{ id: string; value: string }>;
    displayName: string;
    isDefault?: boolean;
    isMaxMode?: boolean;
  }>;
}

export interface CursorSdkModule {
  Agent: {
    create(options: CursorSdkAgentOptions): Promise<CursorSdkAgent>;
    resume(agentId: string, options?: Partial<CursorSdkAgentOptions>): Promise<CursorSdkAgent>;
  };
  Cursor: {
    me(options?: { apiKey?: string }): Promise<{
      apiKeyName: string;
      userEmail?: string;
    }>;
    models: {
      list(options?: { apiKey?: string }): Promise<CursorSdkModelListItem[]>;
    };
  };
  JsonlLocalAgentStore: new (stateRoot: string) => unknown;
  configureCursorSdk(options: {
    local?: {
      store?: unknown;
      useHttp1ForAgent?: boolean | null;
      diagnosticLogs?: boolean | null;
    };
  }): void;
}

function assertSafeSegment(value: string, label: string): void {
  if (
    !value ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`${label} escapes cursor-sdk root: ${value}`);
  }
}

export function cursorSdkBaseDir(agentDataDir: string): string {
  return path.resolve(agentDataDir, CURSOR_SDK_DIR_NAME);
}

export function cursorSdkInstallDir(
  agentDataDir: string,
  version: string = CURSOR_SDK_VERSION
): string {
  assertSafeSegment(version, 'version');
  const base = cursorSdkBaseDir(agentDataDir);
  const dest = path.resolve(base, version);
  if (dest !== base && !dest.startsWith(base + path.sep)) {
    throw new Error(`cursor-sdk version path escapes base dir: ${version}`);
  }
  return dest;
}

export function cursorSdkEntryFile(installDir: string): string {
  return path.join(installDir, 'node_modules', '@cursor', 'sdk', 'dist', 'esm', 'index.js');
}

export function isCursorSdkInstalled(
  agentDataDir: string,
  platform: string = process.platform,
  arch: string = process.arch,
  version: string = CURSOR_SDK_VERSION
): boolean {
  const platformPkg = cursorSdkPlatformPackage(platform, arch);
  if (!platformPkg) return false;
  let dir: string;
  try {
    dir = cursorSdkInstallDir(agentDataDir, version);
  } catch {
    return false;
  }
  if (!fs.existsSync(path.join(dir, CURSOR_SDK_READY_MARKER))) return false;
  if (!fs.existsSync(cursorSdkEntryFile(dir))) return false;
  const platformManifest = path.join(
    dir,
    'node_modules',
    ...platformPkg.name.split('/'),
    'package.json'
  );
  return fs.existsSync(platformManifest);
}

let cachedEntryPath: string | null = null;
let cachedModulePromise: Promise<CursorSdkModule> | null = null;

export function resetCursorSdkLoaderForTests(): void {
  cachedEntryPath = null;
  cachedModulePromise = null;
}

export async function loadCursorSdkModule(
  agentDataDir: string,
  options: { platform?: string; arch?: string; version?: string } = {}
): Promise<CursorSdkModule> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const version = options.version ?? CURSOR_SDK_VERSION;
  if (!isCursorSdkInstalled(agentDataDir, platform, arch, version)) {
    throw new Error('Cursor SDK runtime is not installed. Install it first in provider settings.');
  }
  const entry = cursorSdkEntryFile(cursorSdkInstallDir(agentDataDir, version));
  if (cachedModulePromise && cachedEntryPath === entry) {
    return cachedModulePromise;
  }
  cachedEntryPath = entry;
  const promise = import(pathToFileURL(entry).href) as Promise<CursorSdkModule>;
  cachedModulePromise = promise.catch((error) => {
    if (cachedModulePromise === promise) {
      cachedEntryPath = null;
      cachedModulePromise = null;
    }
    throw error;
  });
  return cachedModulePromise;
}
