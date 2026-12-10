import { describe, expect, it } from 'vitest';
import { lostSlashes, pushSlash, splitSlashChain } from './slashChain';

describe('pushSlash', () => {
  it('skill 追加到已有 skill 后，重复的忽略', () => {
    expect(pushSlash(['/skill:a'], '/skill:b')).toEqual(['/skill:a', '/skill:b']);
    expect(pushSlash(['/skill:a'], '/skill:a')).toEqual(['/skill:a']);
  });

  it('非 skill 命令独占', () => {
    expect(pushSlash(['/skill:a'], '/goal')).toEqual(['/goal']);
    expect(pushSlash(['/goal'], '/skill:a')).toEqual(['/skill:a']);
  });
});

describe('lostSlashes', () => {
  // pushSlash 的整组替换是有意互斥，但 pickSlash 不能因此静默丢掉用户已经选好的芯片
  it('选技能会丢掉已有的非 skill 命令', () => {
    expect(lostSlashes(['/goal'], '/skill:a')).toEqual(['/goal']);
  });

  it('选非 skill 命令会丢掉已有的技能', () => {
    expect(lostSlashes(['/skill:a', '/skill:b'], '/goal')).toEqual(['/skill:a', '/skill:b']);
  });

  it('重复选同一个芯片或同类芯片不丢东西', () => {
    expect(lostSlashes([], '/goal')).toEqual([]);
    expect(lostSlashes(['/goal'], '/goal')).toEqual([]);
    expect(lostSlashes(['/skill:a'], '/skill:a')).toEqual([]);
    expect(lostSlashes(['/skill:a'], '/skill:b')).toEqual([]);
  });
});

describe('splitSlashChain', () => {
  it('拆出开头连续的 skill 或单个命令', () => {
    expect(splitSlashChain('/skill:a /skill:b 做事')).toEqual({
      slashes: ['/skill:a', '/skill:b'],
      rest: '做事',
    });
    expect(splitSlashChain('/goal 跑完')).toEqual({ slashes: ['/goal'], rest: '跑完' });
    expect(splitSlashChain('做事')).toEqual({ slashes: [], rest: '做事' });
  });
});
