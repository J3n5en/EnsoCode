import { createContext } from 'react';

/** 解除时间线的贴底跟随：行内展开前调用，否则长高后会被拉到底部，刚点的那一行跟着跑掉 */
export const ReleaseTimelineFollowContext = createContext<() => void>(() => {});
