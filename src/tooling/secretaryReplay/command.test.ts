import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeTurnsCache } from '../secretaryAudit/extract';
import { parseResultRow, run } from './command';
import { filteredResult } from './invoker';
import { scoreReplay } from './score';
import type { Scorecard } from './scorecard';
import { fakeEvent, fakeTurn } from './testing';
import type { SampleResult } from './types';

let root: string;
const env = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'replay-cmd-'));
  process.env.ENSO_APP_DATA_DIR = path.join(root, 'app');
  process.env.ENSO_SECRETARY_AUDIT_DIR = path.join(root, 'audit');
  mkdirSync(process.env.ENSO_APP_DATA_DIR, { recursive: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...env };
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function result(turnKey: string, decision: SampleResult['decision']): SampleResult {
  const turn = fakeTurn();
  return {
    ...filteredResult({ turn, split: 'test', kind: 'failed' }),
    key: turnKey,
    filtered: false,
    decision,
    finalText: decision === 'speak' ? '会话失败了' : '',
    modelCalls: 1,
    costUsd: 0.1,
    usageCostUsd: 0.1,
  };
}

describe('replay rescore', () => {
  it('只用已保存结果与当前规则重算成绩单，不调用模型，旧成绩单留备份', async () => {
    const failed = fakeTurn({ events: [fakeEvent('failed')], reaction: 'speak' });
    const done = fakeTurn({ events: [fakeEvent('goal-complete')] });
    writeTurnsCache([failed, done]);
    const runDir = path.join(root, 'audit', 'replay', 'runs', 'r1');
    mkdirSync(runDir, { recursive: true });
    const rows = [result(failed.key, 'silent'), result(done.key, 'speak')];
    writeFileSync(
      path.join(runDir, 'results.jsonl'),
      `${rows.map((r) => JSON.stringify({ v: 2, result: r })).join('\n')}\n`
    );
    const old: Scorecard = {
      version: 1,
      runId: 'r1',
      createdAt: '2026-12-01T00:00:00.000Z',
      tier: 'A',
      split: 'test',
      model: 'p/m',
      promptHashes: {},
      samples: 2,
      sampleSetHash: 'x',
      hostFilter: null,
      options: { maxDeviation: 1, recallFloor: 0.9, historyTurns: 10, historyTokenLimit: 15000 },
      metrics: scoreReplay([]),
      compare: null,
    };
    writeFileSync(path.join(runDir, 'scorecard.json'), JSON.stringify(old));

    expect(await run(['rescore', 'r1'])).toBe(0);
    const card = JSON.parse(readFileSync(path.join(runDir, 'scorecard.json'), 'utf8')) as Scorecard;
    expect(card.createdAt).toBe(old.createdAt);
    expect(card.metrics.samples).toBe(2);
    // failed 首次到达被回放静默：漏报 + 关键事件否决
    expect(card.metrics.confusion.fn).toBe(1);
    expect(card.metrics.critical.veto).toBe(true);
    expect(card.metrics.cost.spentUsd).toBeCloseTo(0.2);
    expect(readFileSync(path.join(runDir, 'scorecard.md'), 'utf8')).toContain('[否决]');
    expect(readdirSync(runDir).filter((f) => /^scorecard\..+\.json$/.test(f))).toHaveLength(1);
  });

  it('找不到运行时报错退出', async () => {
    expect(await run(['rescore', 'nope'])).toBe(1);
  });

  it('refuses to rewrite when results.jsonl has an unparseable non-blank line', async () => {
    const failed = fakeTurn({ events: [fakeEvent('failed')], reaction: 'speak' });
    writeTurnsCache([failed]);
    const runDir = path.join(root, 'audit', 'replay', 'runs', 'r1');
    mkdirSync(runDir, { recursive: true });
    const good = JSON.stringify({ v: 2, result: result(failed.key, 'silent') });
    writeFileSync(path.join(runDir, 'results.jsonl'), `${good}\n\n{not-json\n`);
    writeScorecard(runDir);
    const resultsBefore = readFileSync(path.join(runDir, 'results.jsonl'));
    const cardBefore = readFileSync(path.join(runDir, 'scorecard.json'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(console.log).mockClear();

    expect(await run(['rescore', 'r1'])).toBe(1);
    expect(readFileSync(path.join(runDir, 'results.jsonl'))).toEqual(resultsBefore);
    expect(readFileSync(path.join(runDir, 'scorecard.json'))).toEqual(cardBefore);
    expect(readdirSync(runDir).sort()).toEqual(['results.jsonl', 'scorecard.json']);
    const resultsFile = path.join(runDir, 'results.jsonl');
    const err = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(err).toContain(resultsFile);
    expect(err.split(resultsFile).join('')).toMatch(/(^|\D)3(\D|$)/);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('漏报 0');
  });

  it('refuses an all-corrupt results.jsonl instead of emptying it', async () => {
    writeTurnsCache([fakeTurn({ events: [fakeEvent('failed')], reaction: 'speak' })]);
    const runDir = path.join(root, 'audit', 'replay', 'runs', 'r1');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'results.jsonl'), '{not-json\n\n{"still":\n');
    writeScorecard(runDir);
    const resultsBefore = readFileSync(path.join(runDir, 'results.jsonl'));
    const cardBefore = readFileSync(path.join(runDir, 'scorecard.json'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(console.log).mockClear();

    expect(resultsBefore.byteLength).toBeGreaterThan(0);
    expect(await run(['rescore', 'r1'])).toBe(1);
    expect(readFileSync(path.join(runDir, 'results.jsonl'))).toEqual(resultsBefore);
    expect(readFileSync(path.join(runDir, 'scorecard.json'))).toEqual(cardBefore);
    expect(readdirSync(runDir).sort()).toEqual(['results.jsonl', 'scorecard.json']);
    const resultsFile = path.join(runDir, 'results.jsonl');
    const detail = errorSpy.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n')
      .split(resultsFile)
      .join('');
    expect(errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')).toContain(
      resultsFile
    );
    expect(detail).toMatch(/(^|\D)1(\D|$)/);
    expect(detail).toMatch(/(^|\D)3(\D|$)/);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('漏报 0');
  });

  it('backs up results.jsonl with the same stamp as the scorecard backup', async () => {
    const failed = fakeTurn({ events: [fakeEvent('failed')], reaction: 'speak' });
    writeTurnsCache([failed]);
    const runDir = path.join(root, 'audit', 'replay', 'runs', 'r1');
    mkdirSync(runDir, { recursive: true });
    const missingKey = 'missing:conv:e9';
    const original = `${[
      JSON.stringify({ v: 2, result: result(failed.key, 'silent') }),
      JSON.stringify({ v: 2, result: result(missingKey, 'speak') }),
    ].join('\n')}\n`;
    writeFileSync(path.join(runDir, 'results.jsonl'), original);
    writeScorecard(runDir);

    expect(await run(['rescore', 'r1'])).toBe(0);
    const cardBackups = readdirSync(runDir).filter((name) => /^scorecard\..+\.json$/.test(name));
    expect(cardBackups).toHaveLength(1);
    const stamp = cardBackups[0].slice('scorecard.'.length, -'.json'.length);
    expect(readFileSync(path.join(runDir, `results.${stamp}.jsonl`), 'utf8')).toBe(original);
    const rewritten = readFileSync(path.join(runDir, 'results.jsonl'), 'utf8');
    expect(rewritten).toContain(failed.key);
    expect(rewritten).not.toContain(missingKey);
  });
});

function writeScorecard(runDir: string): void {
  const old: Scorecard = {
    version: 1,
    runId: 'r1',
    createdAt: '2026-12-01T00:00:00.000Z',
    tier: 'A',
    split: 'test',
    model: 'p/m',
    promptHashes: {},
    samples: 2,
    sampleSetHash: 'x',
    hostFilter: null,
    options: { maxDeviation: 1, recallFloor: 0.9, historyTurns: 10, historyTokenLimit: 15000 },
    metrics: scoreReplay([]),
    compare: null,
  };
  writeFileSync(path.join(runDir, 'scorecard.json'), JSON.stringify(old));
}

describe('结果行解析', () => {
  it('v2 原样还原；v1 旧格式补上空参数；坏行返回 null', () => {
    const r = result('k1', 'speak');
    expect(parseResultRow(JSON.stringify({ v: 2, result: r }))).toEqual(r);
    const v1 = parseResultRow(
      JSON.stringify({
        ...r,
        tools: [{ name: 'silence_turn', source: 'decision' }],
        expected: { decision: 'speak', source: 'rules' },
        critical: false,
        criticalMissed: false,
        historical: 'speak',
      })
    );
    expect(v1?.tools).toEqual([{ name: 'silence_turn', source: 'decision', args: {} }]);
    expect(v1).not.toHaveProperty('expected');
    expect(parseResultRow('{bad')).toBeNull();
    expect(parseResultRow('{}')).toBeNull();
  });
});
