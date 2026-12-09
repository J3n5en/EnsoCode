/**
 * 请求头「常用预设」：一键填入真实编码客户端发出的客户端标识头。
 * 有些中转/网关按 User-Agent 与配套头识别客户端，值必须与官方发布产物逐字一致，
 * 改动前先对照实测抓包，不要凭印象“修正”版本号或格式。
 */
export const PROVIDER_HEADER_PRESETS = [
  {
    id: 'claude-code',
    group: 'client',
    label: 'Claude Code',
    note: 'Sends the User-Agent and x-app header Claude Code itself sends.',
    headers: [
      { name: 'User-Agent', value: 'claude-cli/2.1.337 (external, sdk-cli)' },
      { name: 'x-app', value: 'cli' },
    ],
  },
  {
    id: 'codex-cli',
    group: 'client',
    label: 'Codex CLI',
    note: 'Sends the User-Agent and originator header the Codex CLI sends.',
    headers: [
      {
        name: 'User-Agent',
        value: 'codex_exec/0.174.0 (Debian 13.0.0; x86_64) xterm-256color (codex_exec; 0.174.0)',
      },
      { name: 'originator', value: 'codex_exec' },
    ],
  },
  {
    id: 'gemini-cli',
    group: 'client',
    label: 'Gemini CLI',
    note: 'Sends the User-Agent Gemini CLI sends from a terminal.',
    headers: [
      { name: 'User-Agent', value: 'GeminiCLI/0.72.0/gemini-2.5-pro (linux; x64; terminal)' },
    ],
  },
  {
    id: 'opencode',
    group: 'client',
    label: 'OpenCode',
    note: 'Sends the User-Agent OpenCode sends.',
    headers: [{ name: 'User-Agent', value: 'opencode/1.19.6' }],
  },
  {
    id: 'openrouter-attribution',
    group: 'attribution',
    label: 'OpenRouter attribution',
    note: 'Shows this app in OpenRouter app rankings and analytics.',
    headers: [
      { name: 'HTTP-Referer', value: 'https://github.com/J3n5en/EnsoCode' },
      { name: 'X-OpenRouter-Title', value: 'EnsoCode' },
    ],
  },
] as const;

export type ProviderHeaderPreset = (typeof PROVIDER_HEADER_PRESETS)[number];
export type HeaderPresetGroup = ProviderHeaderPreset['group'];

type PresetHeader = { readonly name: string; readonly value: string };

// as const 让每个预设的 headers 是不同的元组类型，联合上调用数组方法不稳；统一拓宽成只读数组。
function headersOf(preset: ProviderHeaderPreset): readonly PresetHeader[] {
  return preset.headers;
}

const isUserAgent = (name: string) => name.toLowerCase() === 'user-agent';

/** 列表里展示 UA 原文；归属类预设没有 UA。 */
export function presetUserAgent(preset: ProviderHeaderPreset): string | undefined {
  return headersOf(preset).find((header) => isUserAgent(header.name))?.value;
}

/** 除 User-Agent 外随预设一起插入的头，让用户看出一次会插多条。 */
export function presetCompanionNames(preset: ProviderHeaderPreset): string[] {
  return headersOf(preset)
    .filter((header) => !isUserAgent(header.name))
    .map((header) => header.name);
}

export type HeaderRow = { key: string; name: string; value: string };
export type ApplyPresetResult = { rows: HeaderRow[]; skipped: string[] };

/**
 * 把预设并入请求头草稿行。用户已填的同名头（大小写不敏感）一律保留并记进 skipped：
 * 用户手写的值代表明确意图，预设只是便捷填充，绝不能悄悄改掉它。
 * 只复用名和值都为空的行——名空但值已填的行可能是用户正在写的内容，复用会吞掉它。
 */
export function applyHeaderPreset(
  rows: readonly HeaderRow[],
  preset: ProviderHeaderPreset,
  newKey: () => string
): ApplyPresetResult {
  const next = [...rows];
  const taken = new Set(
    rows.map((row) => row.name.trim().toLowerCase()).filter((name) => name !== '')
  );
  const skipped: string[] = [];
  for (const header of headersOf(preset)) {
    const lower = header.name.toLowerCase();
    if (taken.has(lower)) {
      skipped.push(header.name);
      continue;
    }
    // 立刻占位，保证同一预设内不会插出同名行。
    taken.add(lower);
    // 填过的行名已非空，不会再被当成空行，天然满足“本次没用过”。
    const blank = next.findIndex((row) => row.name.trim() === '' && row.value.trim() === '');
    if (blank === -1) {
      next.push({ key: newKey(), name: header.name, value: header.value });
    } else {
      next[blank] = { ...next[blank], name: header.name, value: header.value };
    }
  }
  return { rows: next, skipped };
}
