import {
  type ComposerToolbarActionId,
  type ComposerToolbarItemId,
  isComposerToolbarPinned,
  isPluginToolbarKey,
  isSpacerKey,
  resolveComposerToolbarOrder,
} from '@shared/composerToolbar';
import { type ReactNode, useContext, useLayoutEffect, useMemo } from 'react';
import { ComposerPluginSlotsContext, usePluginComposerToolbarItems } from '@/plugins/slots';
import { useSettingsStore } from '@/stores/settings';
import { ComposerToolbarOverflow } from './ComposerToolbarOverflow';

/**
 * 工具行按钮编排：pinned 的按 order 顺序直接渲染在工具行，其余折叠进「更多」popover。
 * 内置按钮由调用方按 id 建好传入；插件的 composer.left / composer.right 挂点经上下文自动并入编排。
 */
export function ComposerToolbarItems({
  items,
}: {
  items: Record<ComposerToolbarItemId, ReactNode>;
}) {
  const composerToolbar = useSettingsStore((state) => state.composerToolbar);
  const pluginHost = useContext(ComposerPluginSlotsContext);
  const claimPlugins = pluginHost?.claim;

  useLayoutEffect(() => {
    return claimPlugins?.();
  }, [claimPlugins]);

  const {
    leftKeys,
    rightKeys,
    nodes: pluginNodes,
  } = usePluginComposerToolbarItems(pluginHost?.props ?? null);
  const pluginExtras = useMemo(() => ({ left: leftKeys, right: rightKeys }), [leftKeys, rightKeys]);
  const effectiveOrder = resolveComposerToolbarOrder(composerToolbar, pluginExtras);

  const renderItem = (id: ComposerToolbarActionId): ReactNode =>
    isPluginToolbarKey(id) ? (pluginNodes[id] ?? null) : items[id];

  return (
    <>
      {effectiveOrder.map((entry) =>
        isSpacerKey(entry) ? (
          <span
            key={entry}
            className="min-w-2 flex-1"
            aria-hidden
            data-composer-toolbar-spacer=""
          />
        ) : isComposerToolbarPinned(composerToolbar, entry) ? (
          <span key={entry} className="contents" data-composer-toolbar-item={entry}>
            {renderItem(entry)}
          </span>
        ) : null
      )}
      <ComposerToolbarOverflow renderItem={renderItem} pluginExtras={pluginExtras} />
    </>
  );
}
