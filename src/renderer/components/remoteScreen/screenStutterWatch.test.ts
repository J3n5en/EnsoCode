import { describe, expect, it } from 'vitest';
import { createStutterWatch } from './screenStutterWatch';

/** 光标移动、打字时一帧大概这么大；整屏滚动要大十倍 */
const SMALL = 4_000;
const LARGE = 40_000;

/** 按发送节奏喂帧，每两秒结一次账；late 返回这一帧在路上多耽搁了多久 */
function play(
  watch: ReturnType<typeof createStutterWatch>,
  opts: {
    from?: number;
    seconds: number;
    gap: number;
    late?: (sent: number) => number;
    rtp?: number;
    size?: number;
  }
): number | null {
  const { from = 0, seconds, gap, late = () => 0, rtp = 0, size = SMALL } = opts;
  let arrived = 0;
  let nextCheck = from + 2_000;
  const traffic = trafficOf.get(watch) ?? { bytes: 0, frames: 0 };
  trafficOf.set(watch, traffic);
  for (let sent = from; sent < from + seconds * 1000; sent += gap) {
    arrived = Math.max(arrived, sent + late(sent));
    watch.onFrame((rtp + sent * 90) % 2 ** 32, arrived);
    traffic.bytes += size;
    traffic.frames += 1;
    if (sent < nextCheck) continue;
    nextCheck += 2_000;
    if (watch.settle(traffic.bytes, traffic.frames)) return sent - from;
  }
  return null;
}
const trafficOf = new WeakMap<object, { bytes: number; frames: number }>();
/** 苹果设备的 Wi-Fi：每 524 毫秒停 90 毫秒，停的时候到的包攒着一起到 */
const pausing = (sent: number) => {
  const into = sent % 524;
  return into < 90 ? 90 - into : 0;
};

describe('stutter watch', () => {
  it('notices a network that keeps pausing, within ten seconds', () => {
    const noticed = play(createStutterWatch(), { seconds: 30, gap: 33, late: pausing });
    expect(noticed).not.toBeNull();
    expect(noticed as number).toBeLessThan(12_000);
  });

  it('ignores a still screen, where a frame a second is all there is', () => {
    expect(play(createStutterWatch(), { seconds: 120, gap: 1_000, late: pausing })).toBeNull();
  });

  it('ignores a picture that only changes now and then', () => {
    const late = (sent: number) => (sent % 600 === 0 ? 100 : 0);
    expect(play(createStutterWatch(), { seconds: 60, gap: 200, late })).toBeNull();
    expect(play(createStutterWatch(), { seconds: 60, gap: 50, late })).not.toBeNull();
  });

  it('ignores the computer itself making no frames for a while', () => {
    const watch = createStutterWatch();
    let sent = 0;
    for (let i = 1; i <= 400; i += 1) {
      sent += i % 8 === 0 ? 180 : 33;
      watch.onFrame(sent * 90, sent + 20);
      if (i % 40 === 0) expect(watch.settle(i * SMALL, i)).toBe(false);
    }
  });

  it('ignores one pause, even a long one, and a few far apart', () => {
    const once = (sent: number) => (sent >= 9_000 && sent < 9_400 ? 9_400 - sent : 0);
    expect(play(createStutterWatch(), { seconds: 60, gap: 33, late: once })).toBeNull();
    const rare = (sent: number) => (sent % 4_000 < 120 ? 120 - (sent % 4_000) : 0);
    expect(play(createStutterWatch(), { seconds: 60, gap: 33, late: rare })).toBeNull();
  });

  it('ignores ordinary jitter', () => {
    const small = (sent: number) => (sent * 7919) % 41;
    expect(play(createStutterWatch(), { seconds: 60, gap: 16, late: small })).toBeNull();
  });

  it('ignores outages too long for any buffer to hide', () => {
    const outage = (sent: number) => (sent % 1_500 < 900 ? 900 - (sent % 1_500) : 0);
    expect(play(createStutterWatch(), { seconds: 60, gap: 33, late: outage })).toBeNull();
  });

  it('does not count the first seconds of a new video', () => {
    const watch = createStutterWatch();
    const rough = (sent: number) => (sent % 330 === 0 ? 100 : 0);
    expect(play(watch, { seconds: 4.5, gap: 33, late: rough })).toBeNull();
    expect(play(watch, { from: 4_500, seconds: 10, gap: 33 })).toBeNull();
  });

  it('forgets stutter that has passed', () => {
    const watch = createStutterWatch();
    const burst = (sent: number) => (sent % 15_000 < 2_000 ? pausing(sent) : 0);
    expect(play(watch, { seconds: 90, gap: 33, late: burst })).toBeNull();
  });

  it('keeps counting when the 32-bit timestamp wraps around', () => {
    const rtp = 2 ** 32 - 8_000 * 90;
    expect(play(createStutterWatch(), { seconds: 30, gap: 33, late: pausing, rtp })).not.toBeNull();
    expect(play(createStutterWatch(), { seconds: 30, gap: 33, rtp })).toBeNull();
  });

  it('ignores big pictures, which take long on any network', () => {
    const watch = createStutterWatch();
    expect(play(watch, { seconds: 60, gap: 33, late: pausing, size: LARGE })).toBeNull();
    // Back to small ones, the same pauses count again
    expect(play(watch, { from: 60_000, seconds: 20, gap: 33, late: pausing })).not.toBeNull();
  });

  it('stays quiet when the browser leaves the fields out', () => {
    const watch = createStutterWatch();
    for (let i = 1; i <= 1_200; i += 1) {
      const at = i * 33 + pausing(i * 33);
      watch.onFrame(undefined, at);
      watch.onFrame(i * 33 * 90, undefined);
      watch.onFrame(Number.NaN, at);
      if (i % 60 === 0) expect(watch.settle(i * SMALL, i)).toBe(false);
    }
    for (const [bytes, frames] of [
      [undefined, 1],
      [1, undefined],
      [Number.NaN, Number.NaN],
    ]) {
      const blind = createStutterWatch();
      for (let i = 1; i <= 1_200; i += 1) {
        blind.onFrame(i * 33 * 90, i * 33 + pausing(i * 33));
        if (i % 60 === 0) expect(blind.settle(bytes, frames)).toBe(false);
      }
    }
  });
});
