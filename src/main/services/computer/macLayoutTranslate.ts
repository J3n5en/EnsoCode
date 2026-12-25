const CARBON = '/System/Library/Frameworks/Carbon.framework/Carbon';
const CORE_FOUNDATION = '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation';
const kUCKeyActionDisplay = 3;
const kUCKeyTranslateNoDeadKeysMask = 1;

interface KoffiApi {
  load(path: string): {
    func(name: string, result: string, args: string[]): (...args: unknown[]) => unknown;
    symbol(name: string): unknown;
  };
  decode(value: unknown, type: string): unknown;
}

/** 键码 + 修饰状态（1 = ⌘，2 = ⇧）→ 这个布局打出的字符 */
export type LayoutTranslate = (code: number, state: number) => string;

/**
 * 读布局数据（kTISPropertyUnicodeKeyLayoutData），不切换输入源也不发事件。
 * 符号缺失时返回 null，调用方退回美式键码。
 */
export function loadMacLayoutTranslate(
  koffi: KoffiApi
): ((inputSource: unknown) => LayoutTranslate | null) | null {
  try {
    const carbon = koffi.load(CARBON);
    const cf = koffi.load(CORE_FOUNDATION);
    const getProperty = carbon.func('TISGetInputSourceProperty', 'void *', ['void *', 'void *']);
    const layoutDataKey = koffi.decode(carbon.symbol('kTISPropertyUnicodeKeyLayoutData'), 'void *');
    const keyboardType = carbon.func('LMGetKbdType', 'uint8', []);
    const bytes = cf.func('CFDataGetBytePtr', 'void *', ['void *']);
    const translate = carbon.func('UCKeyTranslate', 'int32', [
      'void *',
      'uint16',
      'uint16',
      'uint32',
      'uint32',
      'uint32',
      'void *',
      'ulong',
      'void *',
      'void *',
    ]);
    return (inputSource) => {
      const data = getProperty(inputSource, layoutDataKey);
      if (!data) return null;
      const layout = bytes(data);
      const type = keyboardType();
      return (code, state) => {
        const deadKeys = Buffer.alloc(4);
        const length = Buffer.alloc(8);
        const chars = Buffer.alloc(8);
        const status = translate(
          layout,
          code,
          kUCKeyActionDisplay,
          state,
          type,
          kUCKeyTranslateNoDeadKeysMask,
          deadKeys,
          chars.length / 2,
          length,
          chars
        );
        if (Number(status) !== 0) return '';
        return chars.toString('utf16le', 0, Number(length.readBigUInt64LE()) * 2);
      };
    };
  } catch {
    return null;
  }
}
