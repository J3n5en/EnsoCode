import { describe, expect, it } from 'vitest';
import {
  base64ToUint8Array,
  clipboardContentFingerprint,
  uint8ArrayToBase64,
} from './screenClipboardSync';

describe('screenClipboardSync helpers', () => {
  it('roundtrips base64 and binary image bytes accurately', () => {
    const src = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const b64 = uint8ArrayToBase64(src);
    expect(Array.from(base64ToUint8Array(b64))).toEqual(Array.from(src));
  });

  it('produces distinct stable fingerprints for text vs PNG images', () => {
    const a = clipboardContentFingerprint('hello');
    const b = clipboardContentFingerprint('hello');
    const c = clipboardContentFingerprint('world');
    const img = clipboardContentFingerprint(undefined, 'iVBORw0KGgoAAAANSUhEUgAAAAE=');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(img);
  });
});
