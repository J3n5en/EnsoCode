/** 高亮闪一下的时长；与 shared.css 里 t-reveal-flash 的动画时长一致 */
export const REVEAL_FLASH_MS = 1000;

const FLASH_ATTRIBUTE = 'data-reveal-flash';

let flashing: { row: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;

function stopFlash(): void {
  if (!flashing) return;
  clearTimeout(flashing.timer);
  flashing.row.removeAttribute(FLASH_ATTRIBUTE);
  flashing = null;
}

/** 立刻收掉正在闪的高亮并清掉定时器（侧栏卸载时调用，避免悬空定时器） */
export function cancelRevealFlash(): void {
  stopFlash();
}

/**
 * 在侧栏滚动容器里定位会话行：滚到视口中线并闪一下高亮。
 * 同一会话也可能出现在置顶/活跃栏，此时优先项目分组里的那一行，落点才在「它所属的项目」。
 * 分节视图（状态/环境/收件箱/归档）同理优先分节列表里的那一行，而不是顶部的活跃/置顶副本。
 */
export function revealConversationRow(
  container: HTMLElement,
  conversationId: string,
  options: { reducedMotion?: boolean } = {}
): HTMLElement | null {
  const matches = Array.from(container.querySelectorAll('[data-enso="session-row"]')).filter(
    (row) => row.getAttribute('data-conversation-id') === conversationId
  ) as HTMLElement[];
  const row =
    matches.find((candidate) => candidate.closest('[data-enso="project-sessions"]')) ??
    matches.find((candidate) => candidate.closest('[data-enso="custom-sidebar-list"]')) ??
    matches[0];
  if (!row) return null;

  row.scrollIntoView?.({
    block: 'center',
    behavior: options.reducedMotion ? 'auto' : 'smooth',
  });

  // 先收掉上一行的高亮：同一行再次定位时属性重新加上，动画才会重头播
  stopFlash();
  void row.offsetWidth; // 强制重排，否则同一帧里删了再加属性浏览器不会重播动画
  row.setAttribute(FLASH_ATTRIBUTE, '');
  flashing = {
    row,
    timer: setTimeout(() => {
      row.removeAttribute(FLASH_ATTRIBUTE);
      flashing = null;
    }, REVEAL_FLASH_MS),
  };
  return row;
}
