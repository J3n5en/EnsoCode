import { describe, expect, it } from 'vitest';
import { decompressDeflate } from './screenCrispCanvas';

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  void writer.write(copy).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

describe('screenCrispCanvas deflate tiles', () => {
  it('refuses to inflate a tile past its pixel budget', async () => {
    const tilePixels = new Uint8Array(4 * 4 * 4).fill(0x11);
    const bomb = await deflateRaw(new Uint8Array(4 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(16 * 1024);
    expect(await decompressDeflate(bomb, tilePixels.byteLength)).toBeNull();

    const ok = await deflateRaw(tilePixels);
    const inflated = await decompressDeflate(ok, tilePixels.byteLength);
    expect(inflated?.byteLength).toBe(tilePixels.byteLength);
    expect(Array.from(inflated ?? [])).toEqual(Array.from(tilePixels));
  });
});
