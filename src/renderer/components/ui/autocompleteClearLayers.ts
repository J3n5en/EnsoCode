export interface ClearLayerState {
  /** 镜像层要画的文字；空字符串表示这一层不画字 */
  mirrorText: string;
  /** 清除动画还没结束就被程序化改了值（如点「浏览」选了新目录），需要放弃这段动画 */
  superseded: boolean;
}

/**
 * 镜像层只在清除动画期间代显示那段要飞走的文字。
 * 平时值是输入框自己画的唯一一份，镜像层保持空白——同一个值绝不允许出现在两层里。
 */
export function nextClearLayerState(input: {
  value: string;
  mirrorText: string;
  clearing: boolean;
}): ClearLayerState {
  if (!input.clearing) return { mirrorText: '', superseded: false };
  const next = input.value.replace(/ /g, '\u00a0');
  // 动画期间被写入了别的值：那段旧文字已经不成立，放弃动画并把层清空
  if (next !== '' && next !== input.mirrorText) return { mirrorText: '', superseded: true };
  // 动画自己的文本归动画所有，别擦掉
  return { mirrorText: input.mirrorText, superseded: false };
}
