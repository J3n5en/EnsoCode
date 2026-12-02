import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeTurnsCache } from '../extract';
import type { InboundTurn } from '../types';

const completeMock = vi.hoisted(() => vi.fn());
vi.mock('../modelClient', () => ({ complete: completeMock }));

import { run } from './gold';

function turn(index: number, kind: string, reaction: InboundTurn['reaction']): InboundTurn {
  return {
    key: `default:conv:${index}`,
    member: 'default',
    conversationId: 'conv',
    generation: 0,
    sessionFile: '/tmp/x.jsonl',
    entryId: String(index),
    tsMs: Date.UTC(2030, 0, 1) + index * 3_600_000,
    endMs: Date.UTC(2030, 0, 1) + index * 3_600_000,
    durationMs: 1,
    origin: 'system',
    role: null,
    pluginId: null,
    rawText: '',
    events: [
      {
        tag: 'session-updates',
        kind,
        session: `s${index}`,
        head: `示例 ${kind} 联系 demo@fakemail.io`,
        body: '',
        pluginId: null,
        hostVerified: false,
      },
    ],
    steps: [],
    finalText: reaction === 'speak' ? '已处理' : '',
    reaction,
    silence: reaction === 'silence',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 },
    model: null,
    forkDuplicate: false,
  };
}

const VERDICT = (expectValue: string) =>
  JSON.stringify({
    expect: { value: expectValue, reason: '' },
    speakNecessity: { value: 2, reason: '' },
    missed: { value: 0, reason: '' },
    needsUser: { value: [], reason: '' },
    verifyBeforeAssert: { value: 'NA', reason: '' },
    concision: { value: 2, reason: '' },
  });

function stderr(): string {
  return vi
    .mocked(console.error)
    .mock.calls.map((call) => call.map((part) => String(part)).join(' '))
    .join('\n');
}

/** 去掉文件路径后再对行号，避免临时目录里的数字干扰。 */
function lineDetail(text: string, file: string): string {
  return text.split(file).join('');
}

describe('gold command', () => {
  let dir: string;
  const gold = (name: string) => path.join(dir, 'gold', name);
  const readRows = () =>
    readFileSync(gold('labels.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'gold-cmd-'));
    vi.stubEnv('ENSO_SECRETARY_AUDIT_DIR', dir);
    vi.stubEnv('ENSO_APP_DATA_DIR', path.join(dir, 'app'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    completeMock.mockReset();
    writeTurnsCache([
      turn(1, 'goal-blocked', 'speak'),
      turn(2, 'goal-complete', 'silence'),
      turn(3, 'stalled', 'silence'),
    ]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('samples a redacted table, refuses to overwrite human labels without --force', async () => {
    expect(await run(['sample'])).toBe(0);
    const rows = readRows();
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain('demo@fakemail.io');
    expect(rows.every((row) => row.expect === null && row.missed === null)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(gold('samples.json'), 'utf8')))).toEqual(
      rows.map((row) => row.id)
    );
    expect(existsSync(gold('README.md'))).toBe(true);
    const meta = JSON.parse(readFileSync(gold('sample-meta.json'), 'utf8'));
    expect(
      meta.gaps.find((gap: { stratum: string }) => gap.stratum === 'goal-blocked')
    ).toMatchObject({
      got: 1,
    });

    rows[0].expect = 'speak';
    writeFileSync(gold('labels.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    expect(await run(['sample'])).toBe(1);
    expect(readRows()[0].expect).toBe('speak');
    expect(await run(['sample', '--force'])).toBe(0);
    expect(readRows()[0].expect).toBeNull();
  });

  it('merges rule-audit unsure samples outside the quota', async () => {
    const p0 = path.join(dir, 'p0');
    await import('node:fs').then((fs) => fs.mkdirSync(p0, { recursive: true }));
    writeFileSync(
      path.join(p0, 'rule-audit.jsonl'),
      `${JSON.stringify({ rule: 'r1', key: 'default:conv:3', verdict: 'unsure', reason: '' })}\n{bad\n`
    );
    writeTurnsCache([turn(1, 'goal-blocked', 'speak'), turn(3, 'interrupted', 'silence')]);
    expect(await run(['sample'])).toBe(0);
    const rows = readRows();
    expect(rows.map((row) => [row.id, row.source])).toEqual([
      ['g01', 'gold'],
      ['r01', 'rule-audit'],
    ]);
  });

  it('calibrate exits 0 with a hint when nothing is labeled, then judges and calibrates', async () => {
    expect(await run(['calibrate'])).toBe(0);
    expect(await run(['sample'])).toBe(0);
    expect(await run(['calibrate'])).toBe(0);
    expect(existsSync(gold('calibration.json'))).toBe(false);

    completeMock.mockImplementation(async () => ({
      message: { content: [{ type: 'text', text: VERDICT('speak') }], stopReason: 'stop' },
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
      model: 'm',
      latencyMs: 1,
      redactedPayloadHash: 'h',
    }));
    expect(await run(['judge', '--run-id', 't1'])).toBe(0);
    expect(completeMock).toHaveBeenCalledTimes(3);
    expect(completeMock.mock.calls[0][0]).toMatchObject({
      purpose: 'judge',
      softCapUsd: 4,
      runId: 't1',
    });
    const judged = readFileSync(gold('judge-t1.jsonl'), 'utf8').trim().split('\n');
    expect(judged.map((line) => JSON.parse(line).status)).toEqual([
      'provisional',
      'provisional',
      'provisional',
    ]);

    const rows = readRows().map((row) => ({ ...row, expect: 'speak' }));
    writeFileSync(gold('labels.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    // 名字排序更靠后但更旧的评审文件不应被选中
    writeFileSync(gold('judge-zz-old.jsonl'), '');
    utimesSync(gold('judge-zz-old.jsonl'), new Date(2000, 0, 1), new Date(2000, 0, 1));
    expect(await run(['calibrate'])).toBe(0);
    const calibration = JSON.parse(readFileSync(gold('calibration.json'), 'utf8'));
    expect(calibration).toMatchObject({ judgeRunId: 't1', labeled: 3, usable: false });
    expect(calibration.missDirection).toMatchObject({ comparable: 3, agree: 3 });
    expect(calibration.falsePositiveDirection.comparable).toBe(0);
  });

  it('refuses to overwrite labels.jsonl when a non-blank line is unparseable', async () => {
    expect(await run(['sample'])).toBe(0);
    const rows = readRows();
    const bad = '{"id":"g02","expect":"speak","note":"手写标注" oops';
    const body = [JSON.stringify(rows[0]), '', bad, JSON.stringify(rows[2]), ''].join('\n');
    writeFileSync(gold('labels.jsonl'), body);
    const beforeLabels = readFileSync(gold('labels.jsonl'));
    const beforeSamples = readFileSync(gold('samples.json'));
    vi.mocked(console.error).mockClear();

    expect(await run(['sample'])).toBe(1);
    expect(readFileSync(gold('labels.jsonl'))).toEqual(beforeLabels);
    expect(readFileSync(gold('samples.json'))).toEqual(beforeSamples);
    const err = stderr();
    expect(err).toContain(gold('labels.jsonl'));
    const detail = lineDetail(err, gold('labels.jsonl'));
    expect(detail).toMatch(/(^|\D)3(\D|$)/);
    expect(detail).not.toMatch(/(^|\D)2(\D|$)/);

    expect(await run(['sample', '--force'])).toBe(0);
    expect(readFileSync(gold('labels.jsonl'))).not.toEqual(beforeLabels);
  });

  it('calibrate rejects unparseable labels and does not write calibration.json', async () => {
    mkdirSync(path.join(dir, 'gold'), { recursive: true });
    const labels = [
      JSON.stringify({ id: 'g01', expect: 'silent', missed: false, needsUser: [] }),
      '{broken-label',
      JSON.stringify({ id: 'g02', expect: 'speak', missed: true, needsUser: [] }),
      '',
    ].join('\n');
    writeFileSync(gold('labels.jsonl'), labels);
    const judge = [judgeRow('g01', 'silent'), judgeRow('g02', 'speak')]
      .map((row) => JSON.stringify(row))
      .join('\n');
    writeFileSync(gold('judge-t1.jsonl'), `${judge}\n`);
    vi.mocked(console.error).mockClear();
    vi.mocked(console.log).mockClear();

    expect(await run(['calibrate', '--run', 't1'])).toBe(1);
    expect(existsSync(gold('calibration.json'))).toBe(false);
    const err = stderr();
    expect(err).toContain(gold('labels.jsonl'));
    expect(lineDetail(err, gold('labels.jsonl'))).toMatch(/(^|\D)2(\D|$)/);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('可用：是');
  });

  it('calibrate rejects unparseable judge lines and does not write calibration.json', async () => {
    mkdirSync(path.join(dir, 'gold'), { recursive: true });
    writeFileSync(
      gold('labels.jsonl'),
      `${[
        JSON.stringify({ id: 'g01', expect: 'silent', missed: false, needsUser: [] }),
        JSON.stringify({ id: 'g02', expect: 'speak', missed: true, needsUser: [] }),
      ].join('\n')}\n`
    );
    const judge = [
      JSON.stringify(judgeRow('g01', 'silent')),
      '{broken-judge',
      JSON.stringify(judgeRow('g02', 'speak')),
      '',
    ].join('\n');
    writeFileSync(gold('judge-t1.jsonl'), judge);
    vi.mocked(console.error).mockClear();
    vi.mocked(console.log).mockClear();

    expect(await run(['calibrate', '--run', 't1'])).toBe(1);
    expect(existsSync(gold('calibration.json'))).toBe(false);
    const err = stderr();
    expect(err).toContain(gold('judge-t1.jsonl'));
    expect(lineDetail(err, gold('judge-t1.jsonl'))).toMatch(/(^|\D)2(\D|$)/);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('可用：是');
  });
});

function judgeRow(id: string, expectValue: 'speak' | 'silent') {
  return {
    runId: 't1',
    id,
    key: `k-${id}`,
    status: 'provisional' as const,
    rubric: 'v',
    verdict: JSON.parse(VERDICT(expectValue)),
    unsureFields: [],
    needsHuman: false,
    parseError: null,
    callError: null,
    model: 'm',
    cost: 0,
    latencyMs: 1,
  };
}
