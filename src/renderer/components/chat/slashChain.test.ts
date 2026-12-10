import { describe, expect, it } from 'vitest';
import { pickSlashChip, pushSlash, splitSlashChain } from './slashChain';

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

describe('pickSlashChip', () => {
  // pushSlash 的整组替换是有意互斥，但 pickSlash 不能因此静默丢掉用户已经选好的芯片
  it('选技能不会挤掉已有的非 skill 命令，而是把代价报出来', () => {
    expect(pickSlashChip(['/goal'], '/skill:a')).toEqual({
      slashes: ['/goal'],
      dropped: ['/goal'],
    });
  });

  it('选非 skill 命令不会挤掉已有的技能', () => {
    expect(pickSlashChip(['/skill:a', '/skill:b'], '/goal')).toEqual({
      slashes: ['/skill:a', '/skill:b'],
      dropped: ['/skill:a', '/skill:b'],
    });
  });

  it('重复选同一个芯片或同类芯片不丢东西', () => {
    expect(pickSlashChip([], '/skill:a')).toEqual({ slashes: ['/skill:a'], dropped: [] });
    expect(pickSlashChip(['/goal'], '/goal')).toEqual({ slashes: ['/goal'], dropped: [] });
    expect(pickSlashChip(['/skill:a'], '/skill:a')).toEqual({ slashes: ['/skill:a'], dropped: [] });
    expect(pickSlashChip(['/skill:a'], '/skill:b')).toEqual({
      slashes: ['/skill:a', '/skill:b'],
      dropped: [],
    });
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
