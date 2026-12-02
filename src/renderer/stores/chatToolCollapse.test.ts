import { beforeEach, describe, expect, it } from 'vitest';
import {
  forgetToolRowCollapse,
  toolRowCollapseScope,
  useChatToolCollapse,
} from './chatToolCollapse';

const collapsedOf = (conversationId: string, rowKey: string) =>
  useChatToolCollapse.getState().collapsed[toolRowCollapseScope(conversationId, rowKey)] === true;

beforeEach(() => {
  useChatToolCollapse.setState({ collapsed: {} });
});

describe('工具行收起选择', () => {
  it('记下收起、再点开就清掉', () => {
    const scope = toolRowCollapseScope('c1', '3');
    expect(collapsedOf('c1', '3')).toBe(false);
    useChatToolCollapse.getState().setRowCollapsed(scope, true);
    expect(collapsedOf('c1', '3')).toBe(true);
    useChatToolCollapse.getState().setRowCollapsed(scope, false);
    expect(collapsedOf('c1', '3')).toBe(false);
  });

  it('行 key 只在会话内唯一：同名行在不同会话里互不影响', () => {
    useChatToolCollapse.getState().setRowCollapsed(toolRowCollapseScope('c1', '3'), true);
    expect(collapsedOf('c1', '3')).toBe(true);
    expect(collapsedOf('c2', '3')).toBe(false);
  });

  it('重复设置同一个值不产生新记录', () => {
    const scope = toolRowCollapseScope('c1', '3');
    useChatToolCollapse.getState().setRowCollapsed(scope, false);
    const before = useChatToolCollapse.getState().collapsed;
    useChatToolCollapse.getState().setRowCollapsed(scope, false);
    expect(useChatToolCollapse.getState().collapsed).toBe(before);
  });

  it('会话删除时只清掉这个会话记下的行', () => {
    useChatToolCollapse.getState().setRowCollapsed(toolRowCollapseScope('c1', '3'), true);
    useChatToolCollapse.getState().setRowCollapsed(toolRowCollapseScope('c1', '7'), true);
    useChatToolCollapse.getState().setRowCollapsed(toolRowCollapseScope('c2', '3'), true);
    forgetToolRowCollapse('c1');
    expect(collapsedOf('c1', '3')).toBe(false);
    expect(collapsedOf('c1', '7')).toBe(false);
    expect(collapsedOf('c2', '3')).toBe(true);
  });
});
