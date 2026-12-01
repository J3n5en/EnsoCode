import { secretaryRequestKey } from '@shared/secretary/tools';
import { describe, expect, it } from 'vitest';
import { callKey, ToolReplayer } from './recorded';
import { fakeCall, fakeTurn, toolStep } from './testing';

describe('只读工具录制回放', () => {
  it('秘书 op 的键与宿主 secretaryRequestKey 一致，且与参数键序无关', () => {
    expect(callKey('session_read', { sessionId: 's', limit: 5 })).toBe(
      secretaryRequestKey('session_read', { limit: 5, sessionId: 's' })
    );
    expect(callKey('memory_search', { a: 1, b: 2 })).toBe(callKey('memory_search', { b: 2, a: 1 }));
    expect(callKey('memory_search', { a: 1 })).not.toBe(callKey('memory_search', { a: 2 }));
  });

  it('同参命中样本回合自己的录制，不计偏离；多次同参按录制顺序返回', () => {
    const turn = fakeTurn({
      steps: [
        toolStep(fakeCall('session_list', { state: 'running' }, 'first')),
        toolStep(fakeCall('session_list', { state: 'running' }, 'second')),
      ],
    });
    const replayer = new ToolReplayer(turn, []);
    expect(replayer.lookup('session_list', { state: 'running' })).toMatchObject({
      text: 'first',
      source: 'exact',
    });
    expect(replayer.lookup('session_list', { state: 'running' }).text).toBe('second');
    expect(replayer.lookup('session_list', { state: 'running' }).text).toBe('second');
    expect(replayer.deviations).toBe(0);
  });

  it('未命中退回同名工具最近一次结果（本回合优先，其次历史），每次记一步偏离', () => {
    const old = fakeTurn({ steps: [toolStep(fakeCall('repo_status', { projectId: 'p' }, 'old'))] });
    const newer = fakeTurn({
      steps: [toolStep(fakeCall('repo_status', { projectId: 'q' }, 'newer'))],
    });
    const turn = fakeTurn({ steps: [toolStep(fakeCall('session_read', { id: 'a' }, 'own'))] });
    const replayer = new ToolReplayer(turn, [old, newer]);
    expect(replayer.lookup('repo_status', { projectId: 'zzz' })).toMatchObject({
      text: 'newer',
      source: 'fallback',
    });
    expect(replayer.lookup('session_read', { id: 'b' })).toMatchObject({
      text: 'own',
      source: 'fallback',
    });
    expect(replayer.deviations).toBe(2);
  });

  it('完全没有同名录制时返回错误结果并记偏离', () => {
    const replayer = new ToolReplayer(fakeTurn(), []);
    const result = replayer.lookup('github_pr_view', { number: 1 });
    expect(result.source).toBe('missing');
    expect(result.isError).toBe(true);
    expect(replayer.deviations).toBe(1);
  });
});
