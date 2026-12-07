import { describe, expect, it } from 'vitest';
import {
  applyHeaderPreset,
  type HeaderRow,
  PROVIDER_HEADER_PRESETS,
  type ProviderHeaderPreset,
  presetCompanionNames,
  presetUserAgent,
} from './providerHeaderPresets';
import { HEADER_NAME_RE, isSendableHeaderValue } from './providerHeaders';

function preset(id: ProviderHeaderPreset['id']): ProviderHeaderPreset {
  const found = PROVIDER_HEADER_PRESETS.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing preset ${id}`);
  return found;
}

const claude = preset('claude-code');
const openrouter = preset('openrouter-attribution');

function keys() {
  let n = 0;
  return () => `new-${++n}`;
}

function lowerNames(rows: readonly HeaderRow[]): string[] {
  return rows.map((row) => row.name.trim().toLowerCase()).filter((name) => name !== '');
}

describe('applyHeaderPreset', () => {
  it('空表：按表内顺序追加全部头，key 来自 newKey', () => {
    const { rows, skipped } = applyHeaderPreset([], claude, keys());
    expect(rows).toEqual([
      { key: 'new-1', name: 'User-Agent', value: 'claude-cli/2.1.337 (external, sdk-cli)' },
      { key: 'new-2', name: 'x-app', value: 'cli' },
    ]);
    expect(skipped).toEqual([]);
  });

  it('复用完全空行（保留 key），不够时再追加', () => {
    const { rows, skipped } = applyHeaderPreset(
      [
        { key: 'a', name: 'X-Trace', value: '1' },
        { key: 'blank', name: '  ', value: ' ' },
      ],
      claude,
      keys()
    );
    expect(rows).toEqual([
      { key: 'a', name: 'X-Trace', value: '1' },
      { key: 'blank', name: 'User-Agent', value: 'claude-cli/2.1.337 (external, sdk-cli)' },
      { key: 'new-1', name: 'x-app', value: 'cli' },
    ]);
    expect(skipped).toEqual([]);
  });

  it('多个空行按出现顺序依次复用', () => {
    const { rows } = applyHeaderPreset(
      [
        { key: 'b1', name: '', value: '' },
        { key: 'b2', name: '', value: '' },
        { key: 'b3', name: '', value: '' },
      ],
      claude,
      keys()
    );
    expect(rows.map((row) => [row.key, row.name])).toEqual([
      ['b1', 'User-Agent'],
      ['b2', 'x-app'],
      ['b3', ''],
    ]);
  });

  it('同名（大小写、首尾空白不敏感）不覆盖，记进 skipped 用预设原拼写，配套头照常插入', () => {
    const mine = { key: 'ua', name: ' user-agent ', value: 'mine' };
    const { rows, skipped } = applyHeaderPreset([mine], claude, keys());
    expect(rows[0]).toBe(mine);
    expect(rows).toEqual([mine, { key: 'new-1', name: 'x-app', value: 'cli' }]);
    expect(skipped).toEqual(['User-Agent']);
  });

  it('有名无值的行也算已占用，不被改写', () => {
    const { rows, skipped } = applyHeaderPreset(
      [{ key: 'x', name: 'X-App', value: '' }],
      claude,
      keys()
    );
    expect(rows[0]).toEqual({ key: 'x', name: 'X-App', value: '' });
    expect(rows).toHaveLength(2);
    expect(rows[1]?.name).toBe('User-Agent');
    expect(skipped).toEqual(['x-app']);
  });

  it('名空但值已填的行不算空行，预设追加而不吞掉已填的值', () => {
    const typed = { key: 't', name: '', value: 'typed' };
    const { rows } = applyHeaderPreset([typed], claude, keys());
    expect(rows[0]).toBe(typed);
    expect(rows.map((row) => row.key)).toEqual(['t', 'new-1', 'new-2']);
  });

  it('不修改入参', () => {
    const input: HeaderRow[] = [{ key: 'blank', name: '', value: '' }];
    const snapshot = structuredClone(input);
    const { rows } = applyHeaderPreset(input, claude, keys());
    expect(input).toEqual(snapshot);
    expect(rows).not.toBe(input);
  });

  it('同一预设应用两次：第二次全部跳过，行数不变，没有同名重复行', () => {
    for (const entry of PROVIDER_HEADER_PRESETS) {
      const newKey = keys();
      const first = applyHeaderPreset([], entry, newKey);
      const second = applyHeaderPreset(first.rows, entry, newKey);
      expect(second.skipped).toEqual(entry.headers.map((header) => header.name));
      expect(second.rows).toEqual(first.rows);
      const names = lowerNames(second.rows);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('叠加不同预设：共享的 User-Agent 只保留先填的那条', () => {
    const newKey = keys();
    const first = applyHeaderPreset([], claude, newKey);
    const second = applyHeaderPreset(first.rows, preset('codex-cli'), newKey);
    expect(second.skipped).toEqual(['User-Agent']);
    expect(second.rows.find((row) => row.name === 'User-Agent')?.value).toBe(
      'claude-cli/2.1.337 (external, sdk-cli)'
    );
    expect(second.rows.at(-1)).toEqual({ key: 'new-3', name: 'originator', value: 'codex_exec' });
  });
});

describe('PROVIDER_HEADER_PRESETS 不变量', () => {
  it('id 唯一', () => {
    const ids = PROVIDER_HEADER_PRESETS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(PROVIDER_HEADER_PRESETS.map((entry) => [entry.id, entry] as const))(
    '%s：至少一个头，名合法、值可发送、名不重复',
    (_id, entry) => {
      expect(entry.headers.length).toBeGreaterThan(0);
      for (const header of entry.headers) {
        expect(header.name).toMatch(HEADER_NAME_RE);
        expect(header.value).not.toBe('');
        expect(header.value.trim()).toBe(header.value);
        expect(isSendableHeaderValue(header.value)).toBe(true);
      }
      const names = entry.headers.map((header) => header.name.toLowerCase());
      expect(new Set(names).size).toBe(names.length);
    }
  );

  it('客户端标识组都带 User-Agent', () => {
    for (const entry of PROVIDER_HEADER_PRESETS) {
      if (entry.group === 'client') expect(presetUserAgent(entry)).toBeTruthy();
    }
  });
});

describe('presetUserAgent / presetCompanionNames', () => {
  it('组合预设：返回 UA 原文与配套头名', () => {
    expect(presetUserAgent(claude)).toBe('claude-cli/2.1.337 (external, sdk-cli)');
    expect(presetCompanionNames(claude)).toEqual(['x-app']);
    expect(presetCompanionNames(preset('codex-cli'))).toEqual(['originator']);
  });

  it('只有 UA 的预设没有配套头', () => {
    expect(presetUserAgent(preset('opencode'))).toBe('opencode/1.19.6');
    expect(presetCompanionNames(preset('opencode'))).toEqual([]);
  });

  it('没有 UA 的预设：UA 为 undefined，其余头全部按表内顺序算配套', () => {
    expect(presetUserAgent(openrouter)).toBeUndefined();
    expect(presetCompanionNames(openrouter)).toEqual(['HTTP-Referer', 'X-OpenRouter-Title']);
  });
});
