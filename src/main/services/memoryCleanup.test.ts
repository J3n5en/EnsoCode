import { afterEach, describe, expect, it, vi } from 'vitest';

const removeMemoryV2Space = vi.fn<(spaceId: string) => { removed: boolean; docs: number }>();

vi.mock('./memoryHost', () => ({ removeMemoryV2Space }));

const { removeMemorySpace } = await import('./memoryCleanup');

afterEach(() => {
  removeMemoryV2Space.mockReset();
  vi.restoreAllMocks();
});

describe('removeMemorySpace', () => {
  it('没有 v1 memory.db 也照样清 v2 空间（旧实现的提前返回会跳过一切）', async () => {
    removeMemoryV2Space.mockReturnValue({ removed: true, docs: 3 });

    await removeMemorySpace('bot:11111111-1111-4111-8111-111111111111');

    expect(removeMemoryV2Space).toHaveBeenCalledWith('bot:11111111-1111-4111-8111-111111111111');
  });

  it('清理失败只记日志，不把用户已完成的删除变成失败', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    removeMemoryV2Space.mockImplementation(() => {
      throw new Error('index.db is locked');
    });

    await expect(removeMemorySpace('chat:22222222-2222-4222-8222-222222222222')).resolves.toBe(
      undefined
    );
    expect(warn).toHaveBeenCalled();
  });
});
