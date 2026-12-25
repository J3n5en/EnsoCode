import type {
  RemoteScreenInputCommand,
  RemoteScreenInputErrorCode,
} from '@shared/computer/remoteScreen';

const REPEAT_AFTER_MS = 3_000;

/** 悬停每秒二十多次，被拒也没有后果，不提示；滚动等连发操作同一原因 3 秒内只提示一次 */
export function createInputRejectionNotice(
  notify: (code: RemoteScreenInputErrorCode | undefined) => void,
  now: () => number = Date.now
): (command: RemoteScreenInputCommand, code: RemoteScreenInputErrorCode | undefined) => void {
  let last: { code: RemoteScreenInputErrorCode | undefined; at: number } | null = null;
  return (command, code) => {
    if (command.kind === 'move') return;
    if (last && last.code === code && now() - last.at < REPEAT_AFTER_MS) return;
    last = { code, at: now() };
    notify(code);
  };
}
