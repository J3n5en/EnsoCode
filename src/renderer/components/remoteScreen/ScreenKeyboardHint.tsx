import {
  isMissingHandlerError,
  type RemoteScreenInputCommand,
  type RemoteScreenTappedInput,
} from '@shared/computer/remoteScreen';
import { Keyboard } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';

/** 点完等应用切好焦点再问；网页和弹出的输入框慢半拍，没有就再问一次 */
const ASK_AFTER_MS = [150, 450] as const;
const ANSWER_TIMEOUT_MS = 1_500;
/** 提示露着的时候隔一阵看一眼焦点还在不在 */
const RECHECK_MS = 1_500;
const SHOWN_MS = 5_000;

const HEIGHT = 40;
const EDGE_GAP = 8;
/** 落点和提示之间至少隔这么远，刚点的那一行输入框不会被压住 */
const TAP_GAP = 28;
/** 画面顶上留给卡顿、拖选这些状态提示 */
const TOP_ROOM = 48;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 没有触摸屏的设备自带键盘 */
const hasTouch = () => window.matchMedia?.('(any-pointer: coarse)').matches ?? true;

export interface KeyboardHint {
  /** 露出来时是手机刚点的位置，否则为 null */
  at: { fx: number; fy: number } | null;
  /** 每条发往电脑的操作都经过这里；点击会返回一个函数，电脑收下或拒绝后调用 */
  track: (command: RemoteScreenInputCommand) => ((accepted: boolean) => void) | undefined;
  /** 手指开始拖动或缩放时调用；这时可能还没有操作发往电脑 */
  hide: () => void;
}

/** 手机点中电脑里的输入框后，露出「打开键盘」 */
export function useKeyboardHint({
  enabled,
  ask,
}: {
  /** 为 false 时不查也不露 */
  enabled: boolean;
  /** 电脑没有这个功能时返回 undefined */
  ask: () => Promise<RemoteScreenTappedInput> | undefined;
}): KeyboardHint {
  const [at, setAt] = useState<KeyboardHint['at']>(null);
  const latest = useRef({ enabled, ask });
  latest.current = { enabled, ask };
  /** 每次操作加一，之前那次点击的查询随之作废 */
  const turnRef = useRef(0);
  const unsupportedRef = useRef(false);

  const hide = useCallback(() => {
    turnRef.current += 1;
    setAt(null);
  }, []);

  const watch = useCallback(async (turn: number, spot: { fx: number; fy: number }) => {
    const current = () => turnRef.current === turn;
    const focused = async () => {
      try {
        const answer = latest.current.ask();
        if (!answer) return false;
        const result = await Promise.race([answer, sleep(ANSWER_TIMEOUT_MS)]);
        return result?.editable === true;
      } catch (error) {
        unsupportedRef.current ||= isMissingHandlerError(error);
        return false;
      }
    };

    let found = false;
    for (const delay of ASK_AFTER_MS) {
      await sleep(delay);
      if (!current() || unsupportedRef.current) return;
      found = await focused();
      if (!current()) return;
      setAt(found ? spot : null);
      if (found) break;
    }
    while (found) {
      await sleep(RECHECK_MS);
      if (!current()) return;
      found = await focused();
    }
    if (current()) setAt(null);
  }, []);

  const track = useCallback<KeyboardHint['track']>(
    (command) => {
      if (command.kind !== 'tap' && command.kind !== 'doubleTap') {
        hide();
        return;
      }
      turnRef.current += 1;
      const turn = turnRef.current;
      if (!latest.current.enabled || unsupportedRef.current || !hasTouch()) return;
      // 已经露着的先留着，同一个输入框连点才不会闪
      return (accepted) => {
        if (turnRef.current !== turn) return;
        if (accepted) void watch(turn, { fx: command.fx, fy: command.fy });
        else hide();
      };
    },
    [hide, watch]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: enabled 一变就收起并作废在途的查询
  useEffect(() => hide, [enabled, hide]);

  useEffect(() => {
    if (!at) return;
    const timer = setTimeout(hide, SHOWN_MS);
    return () => clearTimeout(timer);
  }, [at, hide]);

  return { at: enabled ? at : null, track, hide };
}

export function ScreenKeyboardHint({
  tapY,
  stageHeight,
  onOpen,
}: {
  /** 刚点的位置离画面区顶部多远 */
  tapY: number;
  stageHeight: number;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const nearBottom = tapY > stageHeight - EDGE_GAP - HEIGHT - TAP_GAP;
  const bottom = nearBottom
    ? Math.min(stageHeight - tapY + TAP_GAP, stageHeight - HEIGHT - TOP_ROOM)
    : EDGE_GAP;
  return (
    <div
      data-enso="screen-keyboard-hint-place"
      style={{ bottom: Math.max(EDGE_GAP, bottom) }}
      className="pointer-events-none absolute inset-x-0 z-10 flex justify-center"
    >
      <button
        type="button"
        data-enso="screen-keyboard-hint"
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={onOpen}
        style={{ height: HEIGHT }}
        className="pointer-events-auto flex touch-manipulation items-center gap-2 whitespace-nowrap rounded-full border border-white/20 bg-neutral-950/90 px-4 font-medium text-white text-xs shadow-lg"
      >
        <Keyboard className="h-4 w-4 shrink-0 text-sky-400" />
        {t('Open keyboard')}
      </button>
    </div>
  );
}
