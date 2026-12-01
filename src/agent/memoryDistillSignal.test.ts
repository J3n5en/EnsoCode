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
});
