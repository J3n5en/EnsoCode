import { describe, expect, it } from 'vitest';
import { nextClearLayerState } from './autocompleteClearLayers';

describe('nextClearLayerState', () => {
  it('有值时镜像层不复制文字：值只由输入框画一份', () => {
    expect(nextClearLayerState({ value: '/Users/a b', mirrorText: '', clearing: false })).toEqual({
      mirrorText: '',
      superseded: false,
    });
  });

  it('非动画期间的残留文字一律清掉', () => {
    expect(nextClearLayerState({ value: '', mirrorText: '/old', clearing: false })).toEqual({
      mirrorText: '',
      superseded: false,
    });
  });

  it('清除动画期间把要飞走的文字留在镜像层，且不擦除动画自己的文本', () => {
    expect(
      nextClearLayerState({ value: '', mirrorText: '/Users/old path', clearing: true })
    ).toEqual({ mirrorText: '/Users/old path', superseded: false });
  });

  it('动画期间写入新值：放弃动画并清空镜像层', () => {
    expect(
      nextClearLayerState({
        value: '/Users/new-path',
        mirrorText: '/Users/old-path',
        clearing: true,
      })
    ).toEqual({ mirrorText: '', superseded: true });
  });

  it('动画期间值与镜像层一致时不算被顶替', () => {
    expect(
      nextClearLayerState({ value: '/Users/same', mirrorText: '/Users/same', clearing: true })
    ).toEqual({ mirrorText: '/Users/same', superseded: false });
  });
});
