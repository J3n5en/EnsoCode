import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ProjectedMessage,
  parseProjectedImagePart,
  type RendererAgentEvent,
} from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHAT_IMAGE_EXTERNALIZE_MIN_BYTES,
  cacheBase64Image,
  externalizeAgentEvent,
  externalizePriorGenerationEntries,
  externalizeProjectedImages,
  pruneChatImageCache,
  resetChatImageCacheStateForTest,
  resolveChatImageCachePath,
} from './chatImageCache';

function makePayload(
  bytes: number,
  fillByte = 0xab
): { buf: Buffer; base64: string; hash: string } {
  const buf = Buffer.alloc(bytes, fillByte);
  const hash = createHash('sha256').update(buf).digest('hex');
  return { buf, base64: buf.toString('base64'), hash };
}

describe('chatImageCache', () => {
  let cacheDir: string;

  beforeEach(() => {
    resetChatImageCacheStateForTest();
    cacheDir = mkdtempSync(join(tmpdir(), 'enso-chat-img-cache-'));
  });

  afterEach(() => {
    resetChatImageCacheStateForTest();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it('keeps small images (<=32KB) inline without writing to disk', () => {
    const exactBoundary = makePayload(CHAT_IMAGE_EXTERNALIZE_MIN_BYTES, 0x11);
    const tiny = makePayload(256, 0x22);

    expect(
      cacheBase64Image(exactBoundary.base64, 'image/png', { cacheDir, skipAutoPrune: true })
    ).toBeNull();
    expect(
      cacheBase64Image(tiny.base64, 'image/png', { cacheDir, skipAutoPrune: true })
    ).toBeNull();
    expect(readdirSync(cacheDir)).toEqual([]);

    const messages: ProjectedMessage[] = [
      {
        role: 'user',
        content: [{ type: 'image', mimeType: 'image/png', data: exactBoundary.base64 }],
      },
    ];
    const out = externalizeProjectedImages(messages, { cacheDir, skipAutoPrune: true });
    expect(out).toBe(messages);
  });

  it('externalizes large images (>32KB) to content-addressed sha256 files and deduplicates', () => {
    const large = makePayload(CHAT_IMAGE_EXTERNALIZE_MIN_BYTES + 1, 0x33);
    const messages: ProjectedMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check this' },
          { type: 'image', mimeType: 'image/png', data: large.base64 },
        ],
      },
      {
        role: 'toolResult',
        toolName: 'screenshot',
        content: [{ type: 'image', mimeType: 'image/png', data: large.base64 }],
      },
    ];

    const out = externalizeProjectedImages(messages, { cacheDir, skipAutoPrune: true });
    const expectedUrl = `local-image://chat-image/${large.hash}.png`;
    expect(out[0]?.content[1]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      imageUrl: expectedUrl,
    });
    expect(out[1]?.content[0]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      imageUrl: expectedUrl,
    });
    expect(out[0]?.content[1]).not.toHaveProperty('data');

    const files = readdirSync(cacheDir);
    expect(files).toEqual([`${large.hash}.png`]);
    expect(readFileSync(join(cacheDir, `${large.hash}.png`))).toEqual(large.buf);
  });

  it('leaves unsupported MIME types and already-externalized parts untouched', () => {
    const large = makePayload(CHAT_IMAGE_EXTERNALIZE_MIN_BYTES + 1024, 0x44);
    expect(
      cacheBase64Image(large.base64, 'image/svg+xml', { cacheDir, skipAutoPrune: true })
    ).toBeNull();
    const messages: ProjectedMessage[] = [
      {
        role: 'toolResult',
        content: [
          { type: 'image', mimeType: 'application/octet-stream', data: large.base64 },
          {
            type: 'image',
            mimeType: 'image/png',
            imageUrl: `local-image://chat-image/${large.hash}.png`,
          },
        ],
      },
    ];
    const out = externalizeProjectedImages(messages, { cacheDir, skipAutoPrune: true });
    expect(out).toBe(messages);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it('externalizes message-upsert and snapshot events without touching other events', () => {
    const large = makePayload(CHAT_IMAGE_EXTERNALIZE_MIN_BYTES + 512, 0x55);
    const expectedUrl = `local-image://chat-image/${large.hash}.webp`;
    const identity = {
      sessionId: 's1',
      instanceId: 'inst-1',
      generation: 1,
      agentTypeKey: 'default',
    } as const;

    const upsert = {
      type: 'message-upsert',
      seq: 1,
      identity,
      index: 0,
      message: {
        role: 'toolResult',
        content: [{ type: 'image', mimeType: 'image/webp', data: large.base64 }],
      },
    } as unknown as RendererAgentEvent;

    const outUpsert = externalizeAgentEvent(upsert, { cacheDir, skipAutoPrune: true });
    expect(outUpsert).not.toBe(upsert);
    expect(
      (outUpsert as Extract<RendererAgentEvent, { type: 'message-upsert' }>).message.content
    ).toEqual([{ type: 'image', mimeType: 'image/webp', imageUrl: expectedUrl }]);

    const snapshot = {
      type: 'snapshot',
      seq: 2,
      sessions: [
        {
          identity,
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', mimeType: 'image/webp', data: large.base64 }],
            },
          ],
        },
      ],
    } as unknown as RendererAgentEvent;

    const outSnapshot = externalizeAgentEvent(snapshot, { cacheDir, skipAutoPrune: true });
    expect(
      (outSnapshot as Extract<RendererAgentEvent, { type: 'snapshot' }>).sessions[0]?.messages[0]
        ?.content
    ).toEqual([{ type: 'image', mimeType: 'image/webp', imageUrl: expectedUrl }]);

    const status = {
      type: 'status',
      seq: 3,
      identity,
      status: 'idle',
    } as unknown as RendererAgentEvent;
    expect(externalizeAgentEvent(status, { cacheDir, skipAutoPrune: true })).toBe(status);
  });

  it('externalizes prior generation entries while preserving divider entries', () => {
    const large = makePayload(CHAT_IMAGE_EXTERNALIZE_MIN_BYTES + 128, 0x66);
    const divider = {
      kind: 'generation' as const,
      generation: 1,
      at: 1000,
    };
    const msg: ProjectedMessage = {
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/jpeg', data: large.base64 }],
    };
    const out = externalizePriorGenerationEntries([divider, msg], {
      cacheDir,
      skipAutoPrune: true,
    });
    expect(out[0]).toBe(divider);
    expect((out[1] as ProjectedMessage).content[0]).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
      imageUrl: `local-image://chat-image/${large.hash}.jpg`,
    });
  });

  it('strictly validates sha256 cache filenames against path traversal', () => {
    const valid = `${'a'.repeat(64)}.png`;
    expect(resolveChatImageCachePath(valid, cacheDir)).toBe(join(cacheDir, valid));
    expect(resolveChatImageCachePath(`../${valid}`, cacheDir)).toBeNull();
    expect(
      resolveChatImageCachePath(`${'a'.repeat(64)}.png/../../etc/passwd`, cacheDir)
    ).toBeNull();
    expect(resolveChatImageCachePath(`${'A'.repeat(64)}.png`, cacheDir)).toBeNull();
    expect(resolveChatImageCachePath('short.png', cacheDir)).toBeNull();
    expect(resolveChatImageCachePath(`${'a'.repeat(64)}.exe`, cacheDir)).toBeNull();
    expect(resolveChatImageCachePath(`${'a'.repeat(64)}.png\0.jpg`, cacheDir)).toBeNull();
  });

  it('prunes expired (>maxAgeMs) and oldest LRU files above maxBytes, plus stale tmp files', async () => {
    const now = 1_700_000_000_000;
    const oldFile = `${'1'.repeat(64)}.png`;
    const midFile = `${'2'.repeat(64)}.png`;
    const newFile = `${'3'.repeat(64)}.png`;
    const staleTmp = '.tmp-999-1';

    writeFileSync(join(cacheDir, oldFile), Buffer.alloc(100));
    writeFileSync(join(cacheDir, midFile), Buffer.alloc(100));
    writeFileSync(join(cacheDir, newFile), Buffer.alloc(100));
    writeFileSync(join(cacheDir, staleTmp), Buffer.alloc(50));

    // oldFile: 10 days old (expired); midFile: 2 days old; newFile: 1 hour old; staleTmp: 2 hours old
    const setAge = (name: string, ageMs: number) => {
      const t = new Date(now - ageMs);
      utimesSync(join(cacheDir, name), t, t);
    };
    setAge(oldFile, 10 * 24 * 60 * 60 * 1000);
    setAge(midFile, 2 * 24 * 60 * 60 * 1000);
    setAge(newFile, 60 * 60 * 1000);
    setAge(staleTmp, 2 * 60 * 60 * 1000);

    // maxBytes = 150 forces midFile to be LRU-evicted after oldFile is expired
    const result = await pruneChatImageCache(cacheDir, {
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      maxBytes: 150,
      now,
    });

    expect(result.removedCount).toBe(2);
    expect(result.remainingBytes).toBe(100);
    expect(existsSync(join(cacheDir, oldFile))).toBe(false);
    expect(existsSync(join(cacheDir, midFile))).toBe(false);
    expect(existsSync(join(cacheDir, staleTmp))).toBe(false);
    expect(existsSync(join(cacheDir, newFile))).toBe(true);
  });

  it('本次运行已发给渲染层的图片不被清理，下次启动才可淘汰（界面上不出裂图）', async () => {
    const large = makePayload(CHAT_IMAGE_EXTERNALIZE_MIN_BYTES + 2048, 0x77);
    const url = cacheBase64Image(large.base64, 'image/png', { cacheDir, skipAutoPrune: true });
    expect(url).toBe(`local-image://chat-image/${large.hash}.png`);
    const file = join(cacheDir, `${large.hash}.png`);
    const far = Date.now() + 30 * 24 * 60 * 60 * 1000;

    const during = await pruneChatImageCache(cacheDir, { maxBytes: 0, maxAgeMs: 0, now: far });
    expect(during.removedCount).toBe(0);
    expect(existsSync(file)).toBe(true);

    resetChatImageCacheStateForTest();
    const nextLaunch = await pruneChatImageCache(cacheDir, { maxBytes: 0, maxAgeMs: 0, now: far });
    expect(nextLaunch.removedCount).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it('parseProjectedImagePart accepts inline data, imageUrl, or both, and rejects malformed parts', () => {
    expect(parseProjectedImagePart({ type: 'image', mimeType: 'image/png', data: 'AAAA' })).toEqual(
      {
        type: 'image',
        mimeType: 'image/png',
        data: 'AAAA',
      }
    );
    expect(
      parseProjectedImagePart({
        type: 'image',
        mimeType: 'image/png',
        imageUrl: `local-image://chat-image/${'b'.repeat(64)}.png`,
      })
    ).toEqual({
      type: 'image',
      mimeType: 'image/png',
      imageUrl: `local-image://chat-image/${'b'.repeat(64)}.png`,
    });
    expect(parseProjectedImagePart({ type: 'image', mimeType: 'image/png' })).toBeNull();
    expect(
      parseProjectedImagePart({ type: 'image', mimeType: 'image/png', imageUrl: '' })
    ).toBeNull();
    expect(parseProjectedImagePart({ type: 'image', mimeType: 'image/png', data: 123 })).toBeNull();
  });
});
