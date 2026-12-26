interface KoffiApi {
  load(path: string): {
    func: (name: string, ret: string, args: string[]) => (...args: unknown[]) => unknown;
  };
}

/** 读系统当前光标是不是 I 形。只能在主进程用：NSCursor 要有 NSApplication */
export async function loadTextCursorProbe(): Promise<() => boolean> {
  const koffi = (await import('koffi')).default as unknown as KoffiApi;
  koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const getClass = objc.func('objc_getClass', 'void *', ['str']);
  const selector = objc.func('sel_registerName', 'void *', ['str']);
  const send = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
  const sendIsEqual = objc.func('objc_msgSend', 'bool', ['void *', 'void *', 'void *']);
  const pushPool = objc.func('objc_autoreleasePoolPush', 'void *', []);
  const popPool = objc.func('objc_autoreleasePoolPop', 'void', ['void *']);
  const NSCursor = getClass('NSCursor');
  const picture = (cursor: unknown) => {
    const image = send(cursor, selector('image'));
    return image ? send(image, selector('TIFFRepresentation')) : null;
  };
  return () => {
    const pool = pushPool();
    try {
      const current = send(NSCursor, selector('currentSystemCursor'));
      const shown = current ? picture(current) : null;
      const beam = picture(send(NSCursor, selector('IBeamCursor')));
      return Boolean(shown && beam && sendIsEqual(shown, selector('isEqualToData:'), beam));
    } finally {
      popPool(pool);
    }
  };
}
