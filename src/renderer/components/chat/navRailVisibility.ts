export type NavRailSide = 'left' | 'right' | 'off';

export function navRailSideOf(value: unknown): NavRailSide {
  return value === 'right' || value === 'off' ? value : 'left';
}

/** 关闭或不足两轮时不显示。铺满宽度下也显示，感应带与按钮的指针命中范围由 NavRail 收窄。 */
export function navRailEnabled(side: NavRailSide, turnCount: number): boolean {
  return side !== 'off' && turnCount >= 2;
}
