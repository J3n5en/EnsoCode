import { describe, expect, it } from 'vitest';
import {
  base64ToUint8Array,
  clipboardContentFingerprint,
  createClipboardSyncGate,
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

  it('never pushes remote-applied content back, even after the local clipboard re-encodes it', () => {
    let now = 1_000;
    const gate = createClipboardSyncGate({ windowMs: 1_500, now: () => now });
    // 远端写进来的原图与本地读回来的重编码图，指纹不同
    const remote = clipboardContentFingerprint(undefined, 'iVBORw0KGgoAAAANSUhEUgAAAAE=');
    const reencoded = clipboardContentFingerprint(undefined, 'iVBORw0KGgoAAAANSUhEUgAAAAFFF');
    const localCopy = clipboardContentFingerprint('typed on the phone');

    gate.noteRemoteApplied(remote);
    expect(gate.shouldPush(remote)).toBe(false);
    // 刚写完的一小段时间里，读回什么都不推：系统可能正在重编码
    expect(gate.shouldPush(reencoded)).toBe(false);

    // 写完把本地真实内容记下来，之后一直不推它
    gate.noteRemoteApplied(reencoded);
    now += 10_000;
    expect(gate.shouldPush(reencoded)).toBe(false);
    expect(gate.shouldPush(localCopy)).toBe(true);
  });

  it('holds pushes briefly after a remote write, then lets real local copies through', () => {
    let now = 0;
    const gate = createClipboardSyncGate({ windowMs: 1_500, now: () => now });
    const local = clipboardContentFingerprint('copied locally');

    gate.noteRemoteApplied(clipboardContentFingerprint('from the host'));
    now = 200;
    expect(gate.shouldPush(local)).toBe(false);
    now = 1_500;
    expect(gate.shouldPush(local)).toBe(true);

    // 推过一次的本地内容，重复获焦不再推
    gate.notePushed(local);
    expect(gate.shouldPush(local)).toBe(false);
  });
});
