import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WTS_CURRENT_SESSION = 0xffffffff;
const WTSSessionInfoEx = 25;
const INFO_WORDS = 5;

// x64/arm64 的 WTSINFOEXW 在 Level 后补齐到 8 字节，再排 SessionId、SessionState、SessionFlags。
export function sessionLockedFromInfo(info: ArrayLike<number>): boolean | null {
  if (info.length < INFO_WORDS || info[0] !== 1 || info[3] !== 0 /* WTSActive */) return null;
  const flags = info[4];
  return flags === 0 ? true : flags === 1 ? false : null;
}

function bindSessionProbe(): () => boolean | null {
  const koffi = require('koffi') as typeof import('koffi');
  const wts = koffi.load('wtsapi32.dll');
  const query = wts.func(
    'int __stdcall WTSQuerySessionInformationW(void *server, uint32 session, int infoClass, _Out_ void **buffer, _Out_ uint32 *bytes)'
  );
  const free = wts.func('void __stdcall WTSFreeMemory(void *buffer)');
  return () => {
    const buffer = [null];
    const bytes = [0];
    try {
      if (!query(null, WTS_CURRENT_SESSION, WTSSessionInfoEx, buffer, bytes)) return null;
      if (!buffer[0] || bytes[0] < INFO_WORDS * Uint32Array.BYTES_PER_ELEMENT) return null;
      return sessionLockedFromInfo(koffi.decode(buffer[0], 'uint32', INFO_WORDS));
    } finally {
      if (buffer[0]) free(buffer[0]);
    }
  };
}

let probe: (() => boolean | null) | undefined;

export function winSessionLockedState(): boolean | null {
  if (process.platform !== 'win32') return null;
  try {
    probe ??= bindSessionProbe();
    return probe();
  } catch {
    return null;
  }
}
