import type { AskRequestInfo } from '@shared/types/agent';
import { ChevronRight, MessageCircleQuestion, Send } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EnsoCard } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { askFocusMove, askFocusStart, askOptionShortcut } from './askOptions';
import { RequestCountdown, useRemainingMs } from './RequestCountdown';

interface AskBarProps {
  asks: AskRequestInfo[];
  onAnswer: (requestId: string, answer: string) => void;
  /** 本机时钟 − host 时钟（手机伴侣显示剩余时间用） */
  clockOffset?: number;
  /** 桌面端提问出现时聚焦输入；手机传 false，避免立刻弹键盘挡住消息 */
  autoFocus?: boolean;
}

/** composer 上方的提问条(与审批条同构):agent 经 ask_user 提问,选项一键答或自由输入 */
export function AskBar({ asks, onAnswer, clockOffset, autoFocus = true }: AskBarProps) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const questionRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [text, setText] = useState('');
  // 正文没滚到底时底部渐隐，提示还有内容
  const [moreBelow, setMoreBelow] = useState(false);
  const [responding, setResponding] = useState<string | null>(null);
  const [later, setLater] = useState<ReadonlySet<string>>(() => new Set());
  // 已收尾的转交提问只留一行状态，不再占提问条
  const settled = asks.filter((ask) => ask.answered);
  const active = asks.find((ask) => !ask.answered);
  const requestId = active?.requestId;
  const remainingMs = useRemainingMs(active?.expiresAt, clockOffset);
  const folded = requestId !== undefined && later.has(requestId);
  const options = active?.options;
  const recommended = active?.recommended;
  // pi 扩展的 confirm/select 只能点选项，input 只能填文本；都多一个「取消」（答空串）
  const extension = active?.extension;
  const showInput = extension?.kind !== 'confirm' && extension?.kind !== 'select';
  const focusAt = (index: number) => {
    const option = optionRefs.current[index];
    if (options && index < options.length && option) option.focus();
    else inputRef.current?.focus();
  };
  // 打开时焦点落推荐项（没有推荐落第一项，没有选项落输入框），↑↓ 移动、↵ 选中
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在换提问或展开时落焦点
  useEffect(() => {
    if (!autoFocus || !requestId || folded) return;
    const start = askFocusStart(options, recommended);
    const option = optionRefs.current[start];
    if (options && start < options.length && option) option.focus();
    else inputRef.current?.focus();
  }, [autoFocus, requestId, folded]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 正文节点随换提问或展开重挂
  useLayoutEffect(() => {
    const body = questionRef.current;
    if (!body) return;
    const update = () => setMoreBelow(body.scrollHeight - body.scrollTop - body.clientHeight > 1);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(body);
    body.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      body.removeEventListener('scroll', update);
    };
  }, [requestId, folded]);
  if (!active) return settled.length > 0 ? <SettledAsks asks={settled} /> : null;
  const disabled =
    responding === active.requestId || (remainingMs !== undefined && remainingMs <= 0);
  const send = (value: string) => {
    setResponding(active.requestId);
    setText('');
    onAnswer(active.requestId, value);
  };
  // 扩展提问原样回传（选项要逐字对上）；普通提问照旧去首尾空白
  const answer = (value: string) => {
    if (!value.trim()) return;
    send(extension ? value : value.trim());
  };
  const fold = () =>
    setLater((prev) => (prev.has(active.requestId) ? prev : new Set(prev).add(active.requestId)));

  if (folded) {
    return (
      <>
        <SettledAsks asks={settled} />
        <button
          type="button"
          data-enso="ask-later"
          onClick={() =>
            setLater((prev) => {
              const next = new Set(prev);
              next.delete(active.requestId);
              return next;
            })
          }
          className="mb-1.5 flex w-full items-center gap-2 rounded-xl border border-dashed border-border/65 bg-card/70 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
        >
          <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-info" />
          <span className="min-w-0 flex-1 truncate">{active.question}</span>
          {asks.length > 1 && (
            <span className="shrink-0 text-[10px] tabular-nums">1/{asks.length}</span>
          )}
          <ChevronRight className="h-3 w-3 shrink-0" />
        </button>
      </>
    );
  }

  return (
    <>
      <SettledAsks asks={settled} />
      <EnsoCard variant="rail" accent="pending" className="mb-1.5">
        <div
          data-enso="ask"
          className="flex max-h-[60dvh] min-h-0 flex-col py-2.5 pr-3 pl-1 select-text"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || disabled) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              fold();
              return;
            }
            const target = event.target;
            const count = (options?.length ?? 0) + (showInput ? 1 : 0);
            const at =
              showInput && target === inputRef.current
                ? count - 1
                : optionRefs.current.indexOf(target as HTMLButtonElement);
            const next = at >= 0 ? askFocusMove(at, count, event.key) : null;
            if (next !== null) {
              event.preventDefault();
              focusAt(next);
              return;
            }
            if (
              target instanceof HTMLInputElement &&
              (target.value.length > 0 || event.key === 'Enter')
            ) {
              return;
            }
            const index = Number(event.key) - 1;
            const option = options?.[index];
            if (askOptionShortcut(index) && option) {
              event.preventDefault();
              answer(option);
              return;
            }
            // 焦点在选项上时开始打字：转进输入框（空格留给按钮自身）
            if (showInput && target instanceof HTMLButtonElement && at >= 0) {
              if (event.key === 'Process') {
                inputRef.current?.focus();
              } else if (
                event.key.length === 1 &&
                event.key !== ' ' &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey
              ) {
                event.preventDefault();
                setText((prev) => prev + event.key);
                inputRef.current?.focus();
              }
            }
          }}
        >
          <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
            <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-blue-500" />
            {active.relay && (
              <span
                data-enso="ask-relay"
                className="min-w-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground [overflow-wrap:anywhere]"
              >
                {t('Handed to {{name}}', { name: active.relay.name })}
              </span>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={fold}
                className="rounded-md px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {t('Later')}
              </button>
              <RequestCountdown remainingMs={remainingMs} expiredLabel="Timed out · no answer" />
              {asks.length > 1 && (
                <span className="text-[10px] text-muted-foreground tabular-nums">
                  1/{asks.length}
                </span>
              )}
            </div>
          </div>
          <div
            ref={questionRef}
            data-enso="ask-question"
            className={cn(
              'mt-1.5 min-h-5 min-w-0 overflow-y-auto overscroll-contain text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]',
              moreBelow &&
                '[mask-image:linear-gradient(to_bottom,#000_calc(100%_-_1.5rem),transparent)]'
            )}
          >
            {active.question}
          </div>
          {options && options.length > 0 && (
            <div
              data-enso="ask-options"
              className="mt-2 flex max-h-[30dvh] shrink-0 flex-col gap-1.5 overflow-y-auto overscroll-contain"
            >
              {options.map((option, index) => {
                const shortcut = askOptionShortcut(index);
                return (
                  <button
                    key={option}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    disabled={disabled}
                    onClick={() => answer(option)}
                    className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1 text-left text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus:border-ring focus:bg-muted focus:text-foreground disabled:opacity-50"
                  >
                    {shortcut && (
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-muted font-mono text-[10px] text-muted-foreground">
                        {shortcut}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {extension?.kind === 'confirm' ? t(option) : option}
                    </span>
                    {option === recommended && (
                      <span className="shrink-0 rounded bg-success/15 px-1.5 text-[10px] text-success">
                        {t('Recommended')}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
          <div className="mt-2 flex shrink-0 items-center gap-1.5">
            {showInput && (
              <>
                <input
                  ref={inputRef}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') answer(text);
                  }}
                  disabled={disabled}
                  placeholder={extension?.placeholder || t('Type an answer…')}
                  className="h-7 min-w-0 flex-1 rounded-md border bg-transparent px-2 text-xs outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={disabled || !text.trim()}
                  onClick={() => answer(text)}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            {extension && (
              <button
                type="button"
                data-enso="ask-cancel"
                disabled={disabled}
                onClick={() => send('')}
                className="ml-auto h-7 shrink-0 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
              >
                {t('Cancel')}
              </button>
            )}
          </div>
        </div>
      </EnsoCard>
    </>
  );
}

/** 已收尾的转交提问：谁答的、答了什么，或者超时没人答 */
function SettledAsks({ asks }: { asks: AskRequestInfo[] }) {
  const { t } = useI18n();
  if (asks.length === 0) return null;
  return (
    <div data-enso="ask-settled" className="mb-1 space-y-1 select-text">
      {asks.map((ask) => {
        const answered = ask.answered;
        if (!answered) return null;
        const label =
          answered.by === 'timeout'
            ? t('No answer in time')
            : answered.by === 'relay'
              ? t('{{name}} answered: {{answer}}', {
                  name: answered.name ?? t('Secretary'),
                  answer: answered.answer ?? '',
                })
              : t('Answered: {{answer}}', { answer: answered.answer ?? '' });
        return (
          <div
            key={ask.requestId}
            className="flex items-start gap-2 rounded-lg border border-dashed border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground"
          >
            <MessageCircleQuestion className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{ask.question}</span>
            <span className="shrink-0">{label}</span>
          </div>
        );
      })}
    </div>
  );
}
