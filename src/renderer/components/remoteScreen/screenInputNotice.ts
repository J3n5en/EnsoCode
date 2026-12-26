import type { RemoteScreenInputCommand } from '@shared/computer/remoteScreen';
import type { ScreenFailureCode } from './screenFailure';

const QUIET_MS = 10_000;

/** 悬停和拖动每秒二十多次，被拒也没有后果，不提示；同一原因接连发生只提示一次，停歇一阵后再犯才重提 */
export function createInputRejectionNotice(
  notify: (code: ScreenFailureCode | undefined) => void,
  now: () => number = Date.now
): (command: RemoteScreenInputCommand, code: ScreenFailureCode | undefined) => void {
  const lastAt = new Map<ScreenFailureCode | undefined, number>();
  return (command, code) => {
    if (command.kind === 'move' || command.kind === 'dragMove') return;
    const at = now();
    const previous = lastAt.get(code);
    lastAt.set(code, at);
    if (previous !== undefined && at - previous < QUIET_MS) return;
    notify(code);
  };
}
