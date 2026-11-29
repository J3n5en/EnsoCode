/**
 * 快照盖着 live renderer 时（正在同步、桌面不在线），只放行「打开侧栏」。
 * 快照是不跑脚本的静态副本，点上去没有反应。壳在快照里侧栏开关、侧栏、手机左缘这几处
 * 叠透明热区；一碰到就揭开快照，并打开 live renderer 的侧栏，侧栏里的设备入口照常能用。
 * 热区放在壳的文档里：不跑脚本的 srcdoc 上挂的监听在 WebKit 里不一定会触发。
 */

/** 与 renderer 的 EDGE_SWIPE_EDGE_PX 一致：左缘这么宽内起手算拉侧栏 */
export const PASS_EDGE_PX = 20;
/** 往右划过这么远算拉侧栏，不必等手指抬起 */
export const PASS_SWIPE_PX = 10;

const DRAWER = '[data-enso="mobile-drawer"]';
const TOGGLE = '[data-enso="sidebar-toggle"]';
const SIDEBAR = '[data-enso="sidebar"]';

export interface PassRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type Box = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

/** 快照里侧栏相关、此刻露在视口里的区域；手机布局再加左缘一条 */
export function sidebarZones(
  doc: Document,
  viewport: { width: number; height: number },
  rectOf: (el: Element) => Box = (el) => el.getBoundingClientRect()
): PassRect[] {
  const zones: PassRect[] = [];
  const add = (el: Element) => {
    const r = rectOf(el);
    const left = Math.max(0, r.left);
    const top = Math.max(0, r.top);
    const right = Math.min(viewport.width, r.right);
    const bottom = Math.min(viewport.height, r.bottom);
    if (right <= left || bottom <= top) return;
    zones.push({ left, top, width: right - left, height: bottom - top });
  };
  for (const el of doc.querySelectorAll(TOGGLE)) add(el);
  for (const el of doc.querySelectorAll(DRAWER)) add(el);
  for (const el of doc.querySelectorAll(SIDEBAR)) if (!el.closest(DRAWER)) add(el);
  if (doc.querySelector(DRAWER)) {
    zones.push({ left: 0, top: 0, width: PASS_EDGE_PX, height: viewport.height });
  }
  return zones;
}

/** live renderer 已渲染出侧栏（手机抽屉里的侧栏常驻挂载），揭开快照后用户能看到它 */
export function liveSidebarReady(doc: Document | null | undefined): doc is Document {
  return Boolean(doc?.querySelector(SIDEBAR));
}

/** 手机布局下拉开 live 的侧栏抽屉；宽屏侧栏本来就显示着，揭开快照即可 */
export function openLiveSidebar(doc: Document): void {
  const drawer = doc.querySelector(DRAWER);
  if (!drawer?.hasAttribute('inert')) return;
  const toggle = [...doc.querySelectorAll<HTMLElement>(TOGGLE)].find((el) => !el.closest(DRAWER));
  toggle?.click();
}

/** 在 container 上叠热区；点一下或往右划都触发 onPass。返回撤掉热区的函数 */
export function mountSidebarPass(
  container: HTMLElement,
  zones: PassRect[],
  onPass: () => void
): () => void {
  const doc = container.ownerDocument;
  const layer = doc.createElement('div');
  layer.className = 'snapshot-pass';
  for (const zone of zones) {
    const hit = doc.createElement('div');
    hit.style.left = `${zone.left}px`;
    hit.style.top = `${zone.top}px`;
    hit.style.width = `${zone.width}px`;
    hit.style.height = `${zone.height}px`;
    let startX: number | null = null;
    // 划动已触发过的这一下，抬手时的 click 不再重复触发
    let swiped = false;
    hit.addEventListener('pointerdown', (event) => {
      startX = event.clientX;
      swiped = false;
      // 手指划出这条窄区后 move 仍要送到这里（触屏默认如此，鼠标要显式捕获）
      try {
        hit.setPointerCapture(event.pointerId);
      } catch {}
    });
    hit.addEventListener('pointermove', (event) => {
      if (startX === null || swiped || event.clientX - startX < PASS_SWIPE_PX) return;
      swiped = true;
      onPass();
    });
    hit.addEventListener('pointercancel', () => {
      startX = null;
    });
    hit.addEventListener('click', () => {
      if (!swiped) onPass();
      swiped = false;
      startX = null;
    });
    layer.append(hit);
  }
  container.append(layer);
  return () => layer.remove();
}
