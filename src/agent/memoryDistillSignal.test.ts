import { describe, expect, it } from 'vitest';
import {
  MEMORY_DISTILL_SIGNAL_INTERVAL_MS,
  throttledMemoryDistillSignal,
} from './memoryDistillSignal';

describe('throttledMemoryDistillSignal', () => {
  it('一阵信号只发一次，满间隔后才放下一次', () => {
    let clock = 1_000;
    let fired = 0;
    const signal = throttledMemoryDistillSignal(
      () => {
        fired += 1;
      },
      () => clock
    );
    signal();
    signal();
    clock += MEMORY_DISTILL_SIGNAL_INTERVAL_MS - 1;
    signal();
    expect(fired).toBe(1);
    clock += 1;
    signal();
    signal();
    expect(fired).toBe(2);
  });

  it('时钟从 0 起也立即发出首个信号', () => {
    let fired = 0;
    const signal = throttledMemoryDistillSignal(
      () => {
        fired += 1;
      },
      () => 0
    );
    signal();
    expect(fired).toBe(1);
  });

  it('系统时钟回拨后不会把信号压到时钟追回原值为止', () => {
    let clock = Date.UTC(2031, 5, 1);
    let fired = 0;
    const signal = throttledMemoryDistillSignal(
      () => {
        fired += 1;
      },
      () => clock
    );
    signal();
    clock = Date.UTC(2027, 5, 1);
    signal();
    signal();
    expect(fired).toBe(2);
    clock += MEMORY_DISTILL_SIGNAL_INTERVAL_MS;
    signal();
    expect(fired).toBe(3);
  });
});
