'use client';

import { Toast } from '@base-ui/react/toast';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';

import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const toastManager = Toast.createToastManager();
const anchoredToastManager = Toast.createToastManager();

/**
 * 堆叠 toast 的内容层。收起时后面几条只露边、点不到；展开（悬停、触屏点过、键盘聚焦）后每条都要能点：
 * 只写 data-behind:pointer-events-none 的话，展开后后面那条看得见却点不到 × 和操作按钮。
 */
export const TOAST_CONTENT_CLASS =
  'pointer-events-auto relative px-3.5 py-3 text-sm transition-opacity duration-250 data-behind:not-data-expanded:pointer-events-none data-behind:opacity-0 data-expanded:opacity-100 select-text';

/** 关闭按钮：图标 16px，触屏把命中区向外扩到约 38px */
export const TOAST_CLOSE_CLASS =
  'absolute right-2 top-2 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5';

type BaseToastObject = ReturnType<typeof Toast.useToastManager>['toasts'][number];
type BaseToastAddOptions = Parameters<typeof toastManager.add>[0];

const TOAST_ICONS = {
  error: CircleAlertIcon,
  info: InfoIcon,
  loading: LoaderCircleIcon,
  success: CircleCheckIcon,
  warning: TriangleAlertIcon,
} as const;

type ToastPosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

interface ToastProviderProps extends Toast.Provider.Props {
  position?: ToastPosition;
}

function ToastProvider({ children, position = 'bottom-right', ...props }: ToastProviderProps) {
  return (
    <Toast.Provider timeout={5000} toastManager={toastManager} {...props}>
      {children}
      <Toasts position={position} />
    </Toast.Provider>
  );
}

function Toasts({ position = 'bottom-right' }: { position: ToastPosition }) {
  const { toasts } = Toast.useToastManager();
  const isTop = position.startsWith('top');

  return (
    <Toast.Portal data-slot="toast-portal">
      <Toast.Viewport
        className={cn(
          'fixed z-[9999] mx-auto flex w-[calc(100%-var(--toast-inset)*2)] max-w-[480px] [--toast-inset:--spacing(4)] sm:[--toast-inset:--spacing(8)]',
          // 垂直定位
          'data-[position*=top]:top-(--toast-inset)',
          'data-[position*=bottom]:bottom-[calc(var(--toast-inset)+var(--toast-clear-bottom,0px))]',
          // 水平定位
          'data-[position*=left]:left-(--toast-inset)',
          'data-[position*=right]:right-[calc(var(--toast-inset)+var(--toast-clear-right,0px))]',
          'data-[position*=center]:-translate-x-1/2 data-[position*=center]:left-1/2'
        )}
        data-position={position}
        data-slot="toast-viewport"
      >
        {toasts.map((toast) => {
          const Icon = toast.type ? TOAST_ICONS[toast.type as keyof typeof TOAST_ICONS] : null;
          const actions = getToastActions(toast);

          return (
            <Toast.Root
              className={cn(
                'absolute z-[calc(9999-var(--toast-index))] h-(--toast-calc-height) w-full rounded-lg border bg-popover bg-clip-padding text-popover-foreground shadow-lg [transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s,height_.15s] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:bg-clip-border dark:before:shadow-[0_-1px_--theme(--color-white/8%)]',
                // 基于 data-position 的基础定位
                'data-[position*=right]:right-0 data-[position*=right]:left-auto',
                'data-[position*=left]:right-auto data-[position*=left]:left-0',
                'data-[position*=center]:right-0 data-[position*=center]:left-0',
                'data-[position*=top]:top-0 data-[position*=top]:bottom-auto data-[position*=top]:origin-top',
                'data-[position*=bottom]:top-auto data-[position*=bottom]:bottom-0 data-[position*=bottom]:origin-bottom',
                // 为悬停填补间隙
                'after:absolute after:left-0 after:h-[calc(var(--toast-gap)+1px)] after:w-full',
                'data-[position*=top]:after:top-full',
                'data-[position*=bottom]:after:bottom-full',
                // 定义一些变量
                '[--toast-calc-height:var(--toast-frontmost-height,var(--toast-height))] [--toast-gap:--spacing(3)] [--toast-peek:--spacing(3)] [--toast-scale:calc(max(0,1-(var(--toast-index)*.1)))] [--toast-shrink:calc(1-var(--toast-scale))]',
                // 定义 offset-y 变量
                'data-[position*=top]:[--toast-calc-offset-y:calc(var(--toast-offset-y)+var(--toast-index)*var(--toast-gap)+var(--toast-swipe-movement-y))]',
                'data-[position*=bottom]:[--toast-calc-offset-y:calc(var(--toast-offset-y)*-1+var(--toast-index)*var(--toast-gap)*-1+var(--toast-swipe-movement-y))]',
                // 默认状态的 transform
                'data-[position*=top]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--toast-peek))+(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]',
                'data-[position*=bottom]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--toast-peek))-(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]',
                // limited 状态
                'data-limited:opacity-0',
                // 展开状态
                'data-expanded:h-(--toast-height)',
                'data-position:data-expanded:transform-[translateX(var(--toast-swipe-movement-x))_translateY(var(--toast-calc-offset-y))]',
                // 入场与退场动画
                'data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--toast-inset)))]',
                'data-[position*=bottom]:data-starting-style:transform-[translateY(calc(100%+var(--toast-inset)))]',
                'data-ending-style:opacity-0',
                // 退场动画（区分方向）
                'data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateY(calc(100%+var(--toast-inset)))]',
                'data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]',
                'data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]',
                'data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]',
                'data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]',
                // 退场动画（展开状态）
                'data-expanded:data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]',
                'data-expanded:data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]',
                'data-expanded:data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]',
                'data-expanded:data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]'
              )}
              data-position={position}
              key={toast.id}
              swipeDirection={
                position.includes('center')
                  ? [isTop ? 'up' : 'down']
                  : position.includes('left')
                    ? ['left', isTop ? 'up' : 'down']
                    : ['right', isTop ? 'up' : 'down']
              }
              toast={toast}
            >
              <Toast.Content className={TOAST_CONTENT_CLASS}>
                {/* 关闭按钮 - 右上角 */}
                <Toast.Close
                  aria-label="Close notification"
                  className={TOAST_CLOSE_CLASS}
                  data-slot="toast-close"
                >
                  <XIcon className="h-4 w-4" />
                </Toast.Close>

                {/* 主体内容 */}
                <div className="flex min-w-0 gap-2">
                  {Icon && (
                    <div
                      className="shrink-0 [&>svg]:h-lh [&>svg]:w-4 [&_svg]:pointer-events-none [&_svg]:shrink-0"
                      data-slot="toast-icon"
                    >
                      <Icon className="in-data-[type=loading]:animate-spin in-data-[type=error]:text-destructive in-data-[type=info]:text-info in-data-[type=success]:text-success in-data-[type=warning]:text-warning in-data-[type=loading]:opacity-80" />
                    </div>
                  )}

                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Toast.Title className="pr-3.5 font-medium" data-slot="toast-title" />
                    <Toast.Description
                      className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words pr-3.5 text-muted-foreground"
                      data-slot="toast-description"
                    />
                  </div>
                </div>

                {/* 底部操作 */}
                {(actions.length > 0 || toast.actionProps || toast.type === 'error') && (
                  <div
                    className="mt-2 flex items-center justify-end gap-1"
                    data-slot="toast-actions"
                  >
                    {actions.length > 0 &&
                      actions.map((action) => (
                        <Toast.Action
                          key={action.label?.toString() ?? Math.random()}
                          className={buttonVariants({
                            size: 'xs',
                            variant: action.variant ?? 'default',
                          })}
                          data-slot="toast-action"
                          onClick={() => {
                            action.onClick?.();
                            toastManager.close(toast.id);
                          }}
                        >
                          {action.label}
                        </Toast.Action>
                      ))}

                    {toast.actionProps && (
                      <Toast.Action
                        className={buttonVariants({ size: 'xs' })}
                        data-slot="toast-action"
                      >
                        {toast.actionProps.children}
                      </Toast.Action>
                    )}
                  </div>
                )}
              </Toast.Content>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

function AnchoredToastProvider({ children, ...props }: Toast.Provider.Props) {
  return (
    <Toast.Provider toastManager={anchoredToastManager} {...props}>
      {children}
      <AnchoredToasts />
    </Toast.Provider>
  );
}

function AnchoredToasts() {
  const { toasts } = Toast.useToastManager();

  return (
    <Toast.Portal data-slot="toast-portal-anchored">
      <Toast.Viewport className="outline-none" data-slot="toast-viewport-anchored">
        {toasts.map((toast) => {
          const Icon = toast.type ? TOAST_ICONS[toast.type as keyof typeof TOAST_ICONS] : null;
          const tooltipStyle = (toast.data as { tooltipStyle?: boolean })?.tooltipStyle ?? false;
          const positionerProps = toast.positionerProps;
          const actions = getToastActions(toast);
          const actionProps = toast.actionProps;

          if (!positionerProps?.anchor) {
            return null;
          }

          return (
            <Toast.Positioner
              className="z-50 max-w-[min(--spacing(64),var(--available-width))]"
              data-slot="toast-positioner"
              key={toast.id}
              sideOffset={positionerProps.sideOffset ?? 4}
              toast={toast}
            >
              <Toast.Root
                className={cn(
                  'relative select-text text-balance border bg-popover bg-clip-padding text-popover-foreground text-xs transition-[scale,opacity] before:pointer-events-none before:absolute before:inset-0 before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-clip-border dark:before:shadow-[0_-1px_--theme(--color-white/8%)]',
                  tooltipStyle
                    ? 'rounded-md shadow-black/5 shadow-md before:rounded-[calc(var(--radius-md)-1px)]'
                    : 'rounded-lg shadow-lg before:rounded-[calc(var(--radius-lg)-1px)]'
                )}
                data-slot="toast-popup"
                toast={toast}
              >
                {tooltipStyle ? (
                  <Toast.Content className="pointer-events-auto px-2 py-1">
                    <Toast.Title data-slot="toast-title" />
                  </Toast.Content>
                ) : (
                  <Toast.Content className="pointer-events-auto flex items-center justify-between gap-1.5 overflow-hidden px-3.5 py-3 text-sm">
                    <div className="flex gap-2">
                      {Icon && (
                        <div
                          className="[&>svg]:h-lh [&>svg]:w-4 [&_svg]:pointer-events-none [&_svg]:shrink-0"
                          data-slot="toast-icon"
                        >
                          <Icon className="in-data-[type=loading]:animate-spin in-data-[type=error]:text-destructive in-data-[type=info]:text-info in-data-[type=success]:text-success in-data-[type=warning]:text-warning in-data-[type=loading]:opacity-80" />
                        </div>
                      )}

                      <div className="flex flex-col gap-0.5">
                        <Toast.Title className="font-medium" data-slot="toast-title" />
                        <Toast.Description
                          className="text-muted-foreground"
                          data-slot="toast-description"
                        />
                      </div>
                    </div>
                    {actions.length > 0 && (
                      <div className="flex items-center gap-1" data-slot="toast-actions">
                        {actions.map((action, index) => (
                          <Toast.Action
                            // biome-ignore lint/suspicious/noArrayIndexKey: actions 为静态配置，顺序稳定
                            key={`${toast.id}-action-${index}`}
                            className={buttonVariants({
                              size: 'xs',
                              variant: action.variant ?? 'default',
                            })}
                            data-slot="toast-action"
                            onClick={() => {
                              action.onClick?.();
                              anchoredToastManager.close(toast.id);
                            }}
                          >
                            {action.label}
                          </Toast.Action>
                        ))}
                      </div>
                    )}

                    {actionProps && (
                      <Toast.Action
                        {...actionProps}
                        className={cn(buttonVariants({ size: 'xs' }), actionProps.className)}
                        data-slot="toast-action"
                      />
                    )}
                  </Toast.Content>
                )}
              </Toast.Root>
            </Toast.Positioner>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

type ToastType = 'error' | 'warning' | 'success' | 'info' | 'loading';

type ToastAction = {
  label: ReactNode;
  onClick?: () => void;
  variant?: 'default' | 'outline' | 'ghost';
};

type ToastActionsData = {
  actions?: ToastAction[];
};

function getToastActions(toast: BaseToastObject): ToastAction[] {
  const data = toast.data as ToastActionsData | undefined;
  return data?.actions ?? [];
}

type ToastOptions = Omit<BaseToastAddOptions, 'data'> & {
  /**
   * 确保 toast 类型属于用于超时/图标的受限联合类型。
   */
  type?: ToastType;
  /**
   * 多个操作按钮。
   * Base UI Toast 只支持单个 `actionProps`；有多个操作时存放在 `data.actions` 中。
   */
  actions?: ToastAction[];
  data?: BaseToastAddOptions['data'] & ToastActionsData;
};

/**
 * 添加 toast，并按类型自动选择超时时间。
 * - error/warning：10s（重要消息停留更久）
 * - success/info：5s（默认）
 * - loading：不自动关闭
 */
function addToast(options: ToastOptions) {
  const defaultTimeouts: Record<ToastType, number> = {
    error: 10000,
    warning: 10000,
    loading: 0,
    success: 5000,
    info: 5000,
  };

  const type = options.type;
  const timeout = options.timeout ?? (type ? defaultTimeouts[type] : 5000);

  const { actions, data, ...rest } = options;
  const mergedData = actions ? { ...(data as object | undefined), actions } : data;

  return toastManager.add({
    ...(rest as BaseToastAddOptions),
    data: mergedData,
    timeout,
  });
}

export {
  AnchoredToastProvider,
  addToast,
  anchoredToastManager,
  type ToastPosition,
  ToastProvider,
  toastManager,
};
