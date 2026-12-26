import { describe, expect, it } from 'vitest';
import { type FingerPair, isTwoFingerTap, judgeTwoFingers } from './screenTwoFingerGesture';

/** 两指起点相距 100px，左右摆放；参数是各自移动了多少 */
const judge = (first: [number, number], second: [number, number]) => {
  const start: FingerPair = [
    { x: 100, y: 100 },
    { x: 200, y: 100 },
  ];
  return judgeTwoFingers(start, [
    { x: 100 + first[0], y: 100 + first[1] },
    { x: 200 + second[0], y: 100 + second[1] },
  ]);
};

describe('judging two fingers', () => {
  it.each([
    ['still', [0, 0], [0, 0], null],
    ['together, just short', [0, 9.9], [0, 9.9], null],
    ['together, just enough', [0, 10], [0, 10], 'slide'],
    ['together sideways, along the line between them', [-10, 0], [-10, 0], 'slide'],
    ['together, one finger faster', [0, 30], [0, 12], 'slide'],
    ['together, drifting apart a little', [-4, 40], [4, 40], 'slide'],
    ['apart, just short', [-4.9, 0], [4.9, 0], null],
    ['apart, just enough', [-5, 0], [5, 0], 'pinch'],
    ['closer', [5, 0], [-5, 0], 'pinch'],
    ['one finger still, the other moving away', [0, 0], [10, 0], 'pinch'],
    ['turning around each other', [0, 12], [0, -12], null],
    ['one finger still, the other passing by', [0, 0], [0, 25], null],
  ] as const)('%s', (_name, first, second, kind) => {
    expect(judge([...first], [...second])).toBe(kind);
  });

  it.each([
    [9.9, 300, true],
    [10, 300, false],
    [0, 301, false],
    [0, 0, true],
  ])('%fpx within %ims is a tap: %s', (travelPx, heldMs, tap) => {
    expect(isTwoFingerTap({ travelPx, heldMs })).toBe(tap);
  });
});
