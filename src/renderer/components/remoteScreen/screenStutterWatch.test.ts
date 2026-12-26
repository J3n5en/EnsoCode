import { describe, expect, it } from 'vitest';
import { createStutterWatch } from './screenStutterWatch';

/** 按发送节奏喂帧；late 返回这一帧在路上多耽搁了多久 */
function play(
  watch: ReturnType<typeof createStutterWatch>,
  opts: {
    from?: number;
    seconds: number;
    gap: number;
    late?: (sent: number) => number;
    rtp?: number;
  }
): number | null {
  const { from = 0, seconds, gap, late = () => 0, rtp = 0 } = opts;
  let arrived = 0;
  for (let sent = from; sent < from + seconds * 1000; sent += gap) {
    arrived = Math.max(arrived, sent + late(sent));
    if (watch.onFrame((rtp + sent * 90) % 2 ** 32, arrived)) return sent - from;
  }
  return null;
}
/** 苹果设备的 Wi-Fi：每 524 毫秒停 90 毫秒，停的时候到的包攒着一起到 */
const pausing = (sent: number) => {
  const into = sent % 524;
  return into < 90 ? 90 - into : 0;
};

describe('stutter watch', () => {
  it('notices a network that keeps pausing, within ten seconds', () => {
    const noticed = play(createStutterWatch(), { seconds: 30, gap: 33, late: pausing });
    expect(noticed).not.toBeNull();
    expect(noticed as number).toBeLessThan(10_000);
  });

  it('ignores a still screen, where a frame a second is all there is', () => {
    expect(play(createStutterWatch(), { seconds: 120, gap: 1_000, late: pausing })).toBeNull();
  });

  it('ignores the computer itself making no frames for a while', () => {
    const watch = createStutterWatch();
    let sent = 0;
    for (let i = 0; i < 400; i += 1) {
      sent += i % 8 === 0 ? 180 : 33;
      expect(watch.onFrame(sent * 90, sent + 20)).toBe(false);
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
    expect(play(watch, { seconds: 4.5, gap: 33, late: pausing })).toBeNull();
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

  it('stays quiet when the browser leaves the fields out', () => {
    const watch = createStutterWatch();
    for (let i = 0; i < 600; i += 1) {
      const at = i * 33 + pausing(i * 33);
      expect(watch.onFrame(undefined, at)).toBe(false);
      expect(watch.onFrame(i * 33 * 90, undefined)).toBe(false);
      expect(watch.onFrame(Number.NaN, at)).toBe(false);
    }
  });
});
