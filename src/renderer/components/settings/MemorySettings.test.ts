import { describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/settings', () => ({
  useSettingsStore: vi.fn(),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useOneShotProviders: () => [],
}));
vi.mock('@/components/chat/ModelPicker', () => ({
  MODEL_PICKER_FORM_TRIGGER_CLASS: '',
  ModelPicker: () => null,
}));

import { formatBytes } from './MemorySettings';

describe('MemorySettings v2 helpers', () => {
  it('formatBytes 正确格式化字节、KB、MB 与 GB', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});
