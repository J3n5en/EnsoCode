import { Graph } from '@cosmos.gl/graph';
import type { MemoryV2Category } from '@shared/memory/v2';
import {
  ArrowUpRight,
  Flame,
  GitBranch,
  Globe,
  Layers,
  Minus,
  Network,
  Orbit,
  Plus,
  RotateCcw,
  Sparkles,
  Tag,
} from 'lucide-react';
import * as React from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { MemoryLayeredMap } from './MemoryLayeredMap';
import { MemoryLineageChips } from './MemoryLineageChips';
import {
  buildMemoryCosmosGraph,
  COSMOS_SPACE_SIZE,
  type ConstellationViewMode,
  type GraphLayoutMode,
  type MemoryCosmosGraphData,
} from './memoryGraphLayout';
import {
  CATEGORY_ORDER,
  CATEGORY_THEME,
  formatShortTime,
  SOURCE_META,
  type SpaceDocSummary,
} from './memoryPalette';

export interface MemoryConstellationProps {
  docs: readonly SpaceDocSummary[];
  /** 可选全部空间记忆列表，用于「当前空间 / 全部空间」联视切换 */
  allDocs?: readonly SpaceDocSummary[];
  spaceLabel: string;
  consolidatingDatedLogs?: boolean;
  onConsolidateDatedLogs?: (spaceIds: string[]) => void;
  onOpenDoc: (spaceId: string, relPath: string) => void;
  onSearchKeyword: (keyword: string) => void;
}

interface CosmosThemeTokens {
  isDark: boolean;
  bgHex: string;
  strokeHex: string;
  ringHex: string;
  labelPrimary: string;
  labelMuted: string;
  labelSubtle: string;
  labelBg: string;
  clusterPillBg: string;
  labelBorder: string;
}

function readCosmosTheme(): CosmosThemeTokens {
  const isDark =
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  return isDark
    ? {
        isDark: true,
        bgHex: '#0c0f14',
        strokeHex: '#0c0f14',
        ringHex: '#f4f4f5',
        labelPrimary: 'rgba(244, 244, 245, 0.95)',
        labelMuted: 'rgba(161, 161, 170, 0.84)',
        labelSubtle: 'rgba(148, 163, 184, 0.65)',
        labelBg: 'rgba(12, 15, 20, 0.86)',
        clusterPillBg: 'rgba(12, 15, 20, 0.76)',
        labelBorder: 'rgba(255, 255, 255, 0.14)',
      }
    : {
        isDark: false,
        bgHex: '#f7f8fa',
        strokeHex: '#ffffff',
        ringHex: '#0f172a',
        labelPrimary: 'rgba(15, 23, 42, 0.94)',
        labelMuted: 'rgba(71, 85, 105, 0.82)',
        labelSubtle: 'rgba(100, 116, 139, 0.68)',
        labelBg: 'rgba(255, 255, 255, 0.92)',
        clusterPillBg: 'rgba(255, 255, 255, 0.86)',
        labelBorder: 'rgba(15, 23, 42, 0.1)',
      };
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function truncateLabel(text: string, maxChars = 16): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

export function MemoryConstellation({
  docs,
  allDocs,
  spaceLabel,
  consolidatingDatedLogs,
  onConsolidateDatedLogs,
  onOpenDoc,
  onSearchKeyword,
}: MemoryConstellationProps) {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const overlayCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const graphRef = React.useRef<Graph | null>(null);

  const hasMultiSpace = Boolean(allDocs && allDocs.length > docs.length);
  const [scopeMode, setScopeMode] = React.useState<'current' | 'all'>('current');
  const [viewMode, setViewMode] = React.useState<ConstellationViewMode>('layered');
  const isCosmos = viewMode !== 'layered';
  const layoutMode: GraphLayoutMode = viewMode === 'nebula' ? 'nebula' : 'clustered';
  const [filterCat, setFilterCat] = React.useState<MemoryV2Category | 'all'>('all');
  const [showResonance, setShowResonance] = React.useState(true);
  const [showConcepts, setShowConcepts] = React.useState(true);
  const [selectedNodeId, setSelectedNodeId] = React.useState<string | null>(null);
  const [hoveredIdx, setHoveredIdx] = React.useState<number | null>(null);
  const [reheatNonce, setReheatNonce] = React.useState(0);

  const effectiveDocs = scopeMode === 'all' && allDocs ? allDocs : docs;
  const effectiveLabel = scopeMode === 'all' ? '全部空间' : spaceLabel;

  const built = React.useMemo(
    () =>
      buildMemoryCosmosGraph(effectiveDocs, {
        mode: layoutMode,
        clusterBy: scopeMode === 'all' ? 'space' : 'folder',
        filterCategory: filterCat,
        showResonance,
        showConceptSatellites: showConcepts,
      }),
    [effectiveDocs, layoutMode, scopeMode, filterCat, showResonance, showConcepts]
  );

  const selectedPointIdx = React.useMemo(() => {
    if (!selectedNodeId) return null;
    const found = built.nodes.find((n) => n.id === selectedNodeId);
    return found ? found.index : null;
  }, [built.nodes, selectedNodeId]);

  const builtRef = React.useRef<MemoryCosmosGraphData>(built);
  const layoutModeRef = React.useRef<GraphLayoutMode>(layoutMode);
  const themeRef = React.useRef<CosmosThemeTokens>(readCosmosTheme());
  const hoveredIdxRef = React.useRef<number | null>(null);
  const selectedIdxRef = React.useRef<number | null>(null);
  const lastPositionsRef = React.useRef<Float32Array>(built.pointPositions);
  const readbackBusyRef = React.useRef(false);
  const rafOverlayRef = React.useRef<number | null>(null);
  const autoFitPendingRef = React.useRef(true);
  const lastClickRef = React.useRef<{ id: string; at: number } | null>(null);
  const onOpenDocRef = React.useRef(onOpenDoc);
  const onSearchKeywordRef = React.useRef(onSearchKeyword);

  builtRef.current = built;
  layoutModeRef.current = layoutMode;
  hoveredIdxRef.current = hoveredIdx;
  selectedIdxRef.current = selectedPointIdx;
  onOpenDocRef.current = onOpenDoc;
  onSearchKeywordRef.current = onSearchKeyword;

  /**
   * Cosmograph 风格 Retina 2D 叠加层：
   * 1. 主星与焦点的柔和星晕（零闪烁，浅/深自适应）；
   * 2. 聚团模式下按真实质心绘制 Cosmograph 同款「彩色簇浮标」（取代人工枢纽假节点）；
   * 3. 悬停 / 放大后平滑展示单篇记忆与概念卫星的防碰撞高清标题。
   */
  const drawOverlay = React.useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const graph = graphRef.current;
    const host = hostRef.current;
    if (!canvas || !graph?.isReady || !host) return;

    const width = host.clientWidth;
    const height = host.clientHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const data = builtRef.current;
    const positions = lastPositionsRef.current;
    if (data.nodes.length === 0 || positions.length < data.nodes.length * 2) return;

    const theme = themeRef.current;
    const focusIdx = hoveredIdxRef.current ?? selectedIdxRef.current;
    const activeSet =
      focusIdx !== null ? new Set(data.neighborPointIndices.get(focusIdx) ?? [focusIdx]) : null;
    const zoom = graph.getZoomLevel();

    // 1. 柔和星晕层
    for (const node of data.nodes) {
      if (node.kind === 'keyword' && node.index !== focusIdx && !activeSet?.has(node.index)) {
        continue;
      }
      if (activeSet && !activeSet.has(node.index)) continue;
      const px = positions[node.index * 2];
      const py = positions[node.index * 2 + 1];
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      const [sx, sy] = graph.spaceToScreenPosition([px, py]);
      if (sx < -40 || sx > width + 40 || sy < -40 || sy > height + 40) continue;

      const isFocus = node.index === focusIdx;
      const baseR = node.size * 0.5;
      const glowR = isFocus ? baseR * 3.4 + 8 : baseR * 2.3 + 4;
      const alpha = isFocus ? (theme.isDark ? 0.28 : 0.2) : theme.isDark ? 0.14 : 0.09;
      const grad = ctx.createRadialGradient(sx, sy, baseR * 0.4, sx, sy, glowR);
      grad.addColorStop(0, hexToRgba(node.color, alpha));
      grad.addColorStop(1, hexToRgba(node.color, 0));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
      ctx.fill();
    }

    const placedBoxes: { x1: number; y1: number; x2: number; y2: number }[] = [];

    // 2. Cosmograph 同款「簇质心彩色浮标」（聚团模式且未聚焦单点时最醒目，聚焦时柔和淡出）
    if (layoutModeRef.current === 'clustered' && data.clusters.length > 0) {
      for (const cluster of data.clusters) {
        if (cluster.memberPointIndices.length === 0) continue;
        let sumX = 0;
        let sumY = 0;
        let minSy = Number.POSITIVE_INFINITY;
        let valid = 0;
        for (const mIdx of cluster.memberPointIndices) {
          const px = positions[mIdx * 2];
          const py = positions[mIdx * 2 + 1];
          if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
          const [sx, sy] = graph.spaceToScreenPosition([px, py]);
          sumX += sx;
          sumY += sy;
          if (sy < minSy) minSy = sy;
          valid += 1;
        }
        if (valid === 0) continue;
        const cx = sumX / valid;
        const cy = Math.min(sumY / valid - 14, minSy - 16);
        if (cx < -60 || cx > width + 60 || cy < 12 || cy > height - 12) continue;

        const text = `${cluster.label} · ${cluster.docCount}`;
        ctx.font =
          '600 10.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
        const tw = ctx.measureText(text).width;
        const padX = 7;
        const padY = 3;
        const boxW = tw + padX * 2;
        const boxH = 10.5 + padY * 2;
        const boxX = cx - boxW / 2;
        const boxY = cy - boxH / 2;

        const collides = placedBoxes.some(
          (b) =>
            boxX < b.x2 + 6 && boxX + boxW > b.x1 - 6 && boxY < b.y2 + 4 && boxY + boxH > b.y1 - 4
        );
        if (collides) continue;
        placedBoxes.push({ x1: boxX, y1: boxY, x2: boxX + boxW, y2: boxY + boxH });

        ctx.save();
        ctx.globalAlpha = activeSet ? 0.35 : 0.94;
        ctx.fillStyle = theme.clusterPillBg;
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, boxW, boxH, 5);
        ctx.fill();
        ctx.strokeStyle = hexToRgba(cluster.color, theme.isDark ? 0.42 : 0.32);
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = cluster.color;
        ctx.fillText(text, cx, cy + 0.5);
        ctx.restore();
      }
    }

    // 3. 单点标题层（聚焦节点优先，其次按热度与缩放动态浮现，严控拥挤）
    const priorityOf = (idx: number) => {
      if (idx === focusIdx) return 5;
      const node = data.nodes[idx];
      if (activeSet?.has(idx)) return node.kind === 'doc' ? 4 : 3.1;
      if (node.kind === 'doc') {
        return 2 + Math.min(0.9, (node.doc?.usageCount ?? 0) * 0.05 + node.degree * 0.08);
      }
      return 1 + Math.min(0.5, (node.count ?? 1) * 0.12);
    };

    const order = data.nodes.map((n) => n.index).sort((a, b) => priorityOf(b) - priorityOf(a));

    for (const idx of order) {
      const node = data.nodes[idx];
      const isFocus = idx === focusIdx;
      const isNeighbor = Boolean(activeSet?.has(idx));
      if (activeSet && !isNeighbor) continue;

      // 远离视角且节点较多时优先让簇浮标主导画面，放大或节点少时展示单篇标题
      if (!isFocus && !isNeighbor) {
        if (node.kind === 'keyword' && (node.count ?? 1) < 2 && zoom < 1.25) continue;
        if (node.kind === 'doc' && data.nodes.length > 48 && zoom < 1.05) continue;
      }

      const px = positions[idx * 2];
      const py = positions[idx * 2 + 1];
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;

      const [sx, sy] = graph.spaceToScreenPosition([px, py]);
      if (sx < -60 || sx > width + 60 || sy < -30 || sy > height + 30) continue;

      const dotHalf = node.size * 0.5;
      const text =
        node.kind === 'keyword'
          ? truncateLabel(node.label, 14)
          : truncateLabel(node.label, isFocus ? 28 : 16);

      const fontSize = isFocus ? 12 : node.kind === 'keyword' ? 9.5 : 10.5;
      ctx.font = `${isFocus ? 600 : 500} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif`;
      const tw = ctx.measureText(text).width;
      const padX = isFocus ? 6 : node.kind === 'keyword' ? 3 : 4;
      const padY = node.kind === 'keyword' ? 1.5 : 2.2;
      const boxW = tw + padX * 2;
      const boxH = fontSize + padY * 2;
      const boxX = sx - boxW / 2;
      const boxY = sy + dotHalf + (node.kind === 'keyword' ? 4 : 6);

      if (!isFocus) {
        const collides = placedBoxes.some(
          (b) =>
            boxX < b.x2 + 5 && boxX + boxW > b.x1 - 5 && boxY < b.y2 + 3 && boxY + boxH > b.y1 - 3
        );
        if (collides) continue;
      }
      placedBoxes.push({ x1: boxX, y1: boxY, x2: boxX + boxW, y2: boxY + boxH });

      if (isFocus || (isNeighbor && node.kind === 'doc')) {
        ctx.fillStyle = theme.labelBg;
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, boxW, boxH, 5);
        ctx.fill();
        if (isFocus) {
          ctx.strokeStyle = theme.labelBorder;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = isFocus
        ? theme.labelPrimary
        : node.kind === 'keyword'
          ? isNeighbor
            ? theme.labelPrimary
            : theme.labelSubtle
          : isNeighbor
            ? theme.labelPrimary
            : theme.labelMuted;
      ctx.fillText(text, sx, boxY + boxH / 2);
    }
  }, []);

  const scheduleOverlaySync = React.useCallback(
    (refreshFromGpu = false) => {
      const graph = graphRef.current;
      if (!graph?.isReady) return;
      if (refreshFromGpu && !readbackBusyRef.current) {
        readbackBusyRef.current = true;
        void graph
          .getPointPositionsAsync()
          .then((arr) => {
            if (arr.length > 0) lastPositionsRef.current = arr;
            drawOverlay();
          })
          .catch(() => {})
          .finally(() => {
            readbackBusyRef.current = false;
          });
        return;
      }
      if (rafOverlayRef.current !== null) return;
      rafOverlayRef.current = window.requestAnimationFrame(() => {
        rafOverlayRef.current = null;
        drawOverlay();
      });
    },
    [drawOverlay]
  );

  // 监听浅/深色主题变化
  React.useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    themeRef.current = readCosmosTheme();
    const mo = new MutationObserver(() => {
      const next = readCosmosTheme();
      themeRef.current = next;
      const g = graphRef.current;
      if (g?.isReady) {
        g.setConfigPartial({
          backgroundColor: next.bgHex,
          pointDefaultStrokeColor: next.strokeHex,
          hoveredPointRingColor: next.ringHex,
          focusedPointRingColor: next.ringHex,
          outlinedPointRingColor: next.ringHex,
        });
        scheduleOverlaySync(false);
      }
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
    return () => mo.disconnect();
  }, [scheduleOverlaySync]);

  const hasDocs = effectiveDocs.length > 0;

  // 创建并生命周期管理 @cosmos.gl/graph WebGL 实例（仅在力导视图挂载）
  React.useEffect(() => {
    const host = hostRef.current;
    if (!host || !hasDocs || !isCosmos) return;

    try {
      const probe = document.createElement('canvas');
      const gl = probe.getContext?.('webgl2') ?? probe.getContext?.('webgl');
      if (!gl) return;
    } catch {
      return;
    }

    const theme = readCosmosTheme();
    themeRef.current = theme;

    const config: NonNullable<ConstructorParameters<typeof Graph>[1]> = {
      spaceSize: COSMOS_SPACE_SIZE,
      backgroundColor: theme.bgHex,
      attribution: '',
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      pointOpacity: 0.96,
      pointGreyoutOpacity: 0.12,
      pointSizeScale: 1,
      scalePointsOnZoom: false,
      pointDefaultStrokeWidth: 1.1,
      pointDefaultStrokeColor: theme.strokeHex,
      renderHoveredPointRing: true,
      hoveredPointRingColor: theme.ringHex,
      focusedPointRingColor: theme.ringHex,
      outlinedPointRingColor: theme.ringHex,
      outlinedPointRingContrast: 0.35,
      renderLinks: true,
      // Cosmograph 同款克制低透明丝线，平时轻盈如星云网、悬停时点亮直连
      linkOpacity: 0.52,
      linkGreyoutOpacity: 0.04,
      linkWidthScale: 1,
      scaleLinksOnZoom: false,
      linkBlending: true,
      linkColorInterpolateFromEndpoints: true,
      curvedLinks: true,
      curvedLinkSegments: 24,
      curvedLinkWeight: 0.78,
      curvedLinkControlPointDistance: 0.48,
      linkDashLength: 4,
      linkDashGap: 4,
      linkDefaultArrows: false,
      linkVisibilityDistanceRange: [25, 2200],
      linkVisibilityMinTransparency: 0.22,
      enableSimulation: true,
      enableDrag: true,
      enableZoom: true,
      enableSimulationDuringZoom: false,
      // 遵循 @cosmos.gl/graph 物理语义：增大摩擦阻尼、开 collisionCooling 随 alpha 同步冷却、
      // 关掉叠加 center 力与随机边长抖动，彻底消除刚体碰撞与弹簧互搏引起的高频剧烈抖动
      simulationDecay: 3200,
      simulationGravity: 0.06,
      simulationCenter: 0,
      simulationRepulsion: 0.95,
      simulationLinkSpring: 0.45,
      simulationLinkDistance: 20,
      simulationLinkDistRandomVariationRange: [1, 1],
      simulationFriction: 0.65,
      simulationCluster: 0.14,
      simulationCollision: 0.35,
      simulationCollisionPadding: 3,
      simulationCollisionCooling: 1,
      fitViewOnInit: false,
      fitViewPadding: 0.16,
      fitViewDuration: 360,
      hoveredPointCursor: 'pointer',
      onSimulationTick: () => scheduleOverlaySync(true),
      onSimulationEnd: () => {
        if (autoFitPendingRef.current && graphRef.current?.isReady) {
          autoFitPendingRef.current = false;
          const isSmall = builtRef.current.nodes.length <= 45;
          graphRef.current.fitView(420, isSmall ? 0.14 : 0.18);
        }
        scheduleOverlaySync(true);
      },
      onZoomStart: (_e, userDriven) => {
        if (userDriven) autoFitPendingRef.current = false;
      },
      onZoom: () => scheduleOverlaySync(false),
      onZoomEnd: () => scheduleOverlaySync(false),
      onDragStart: () => {
        autoFitPendingRef.current = false;
      },
      onDrag: () => scheduleOverlaySync(true),
      onDragEnd: () => scheduleOverlaySync(true),
      onTransition: () => scheduleOverlaySync(false),
      onPointMouseOver: (index) => {
        setHoveredIdx(index);
      },
      onPointMouseOut: () => {
        setHoveredIdx(null);
      },
      onPointClick: (index) => {
        const node = builtRef.current.nodes[index];
        if (!node) return;
        const now = Date.now();
        if (node.kind === 'doc' && node.doc) {
          const prev = lastClickRef.current;
          if (prev && prev.id === node.id && now - prev.at < 320) {
            lastClickRef.current = null;
            onOpenDocRef.current(node.doc.spaceId, node.doc.relPath);
            return;
          }
          lastClickRef.current = { id: node.id, at: now };
          setSelectedNodeId((curr) => (curr === node.id ? null : node.id));
        } else if (node.kind === 'keyword') {
          const prev = lastClickRef.current;
          if (prev && prev.id === node.id && now - prev.at < 320 && node.keyword) {
            lastClickRef.current = null;
            onSearchKeywordRef.current(node.keyword);
            return;
          }
          lastClickRef.current = { id: node.id, at: now };
          setSelectedNodeId((curr) => (curr === node.id ? null : node.id));
        }
      },
      onBackgroundClick: () => {
        setSelectedNodeId(null);
      },
    };

    const graph = new Graph(host, config);
    graphRef.current = graph;

    const ro = new ResizeObserver(() => {
      scheduleOverlaySync(false);
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      if (rafOverlayRef.current !== null) {
        window.cancelAnimationFrame(rafOverlayRef.current);
        rafOverlayRef.current = null;
      }
      graph.destroy();
      graphRef.current = null;
    };
  }, [hasDocs, isCosmos, scheduleOverlaySync]);

  // 推送 TypedArrays 进 GPU，按规模自适应集群紧凑度
  React.useEffect(() => {
    const graph = graphRef.current;
    if (!graph || !isCosmos) return;
    void reheatNonce;
    let cancelled = false;

    void graph.ready
      .then(() => {
        if (cancelled) return;
        lastPositionsRef.current = built.pointPositions;
        const smallGraph = built.nodes.length <= 45;
        autoFitPendingRef.current = true;
        graph.setConfigPartial({
          // 小图放大星点/连线比例并拉展簇内卫星，避免少数节点在宽屏画布里显得像尘埃；大图回归精细星海
          pointSizeScale: smallGraph ? 1.55 : 1,
          linkWidthScale: smallGraph ? 1.35 : 1,
          linkOpacity: smallGraph ? 0.68 : 0.52,
          simulationCluster: layoutMode === 'clustered' ? (smallGraph ? 0.08 : 0.24) : 0,
          simulationRepulsion: smallGraph ? 1.15 : 1.0,
          simulationGravity: smallGraph ? 0.04 : 0.08,
          simulationLinkDistance: smallGraph ? 36 : 14,
          simulationCollision: 0.35,
          simulationCollisionPadding: smallGraph ? 5 : 2,
          simulationCollisionCooling: 1,
          outlinedPointIndices: built.outlinedPointIndices,
          highlightedPointIndices: undefined,
          highlightedLinkIndices: undefined,
          focusedPointIndex: undefined,
        });
        graph.setPointPositions(built.pointPositions, true);
        graph.setPointColors(built.pointColors);
        graph.setPointSizes(built.pointSizes);
        graph.setPointClusters(built.pointClusters);
        if (layoutMode === 'clustered') {
          graph.setClusterPositions(built.clusterPositions);
        }
        graph.setLinks(built.linkIndices);
        graph.setLinkColors(built.linkColors);
        graph.setLinkWidths(built.linkWidths);
        graph.setLinkStyles(built.linkStyles);
        graph.setLinkStrength(built.linkStrengths);
        // 初始坐标已由黄金角布局预设好，用温和 alpha=0.55 轻柔微调落位，避免 alpha=1 暴力炸开抖动
        graph.render(0.55, 0);
        // 先快速大致居中，待仿真聚拢稳定后由 onSimulationEnd 再精准 fitView 贴满画布（不再留外圈大片空白）
        setTimeout(() => {
          if (!cancelled && autoFitPendingRef.current && graphRef.current === graph) {
            graph.fitView(260, smallGraph ? 0.14 : 0.18);
            scheduleOverlaySync(true);
          }
        }, 180);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [built, isCosmos, layoutMode, reheatNonce, scheduleOverlaySync]);

  // GPU 原生一跳高亮
  React.useEffect(() => {
    const graph = graphRef.current;
    if (!graph?.isReady) return;
    const focusIdx = hoveredIdx ?? selectedPointIdx;
    if (focusIdx === null) {
      graph.setConfigPartial({
        focusedPointIndex: undefined,
        highlightedPointIndices: undefined,
        highlightedLinkIndices: undefined,
        linkOpacity: built.nodes.length <= 45 ? 0.68 : 0.52,
      });
    } else {
      graph.setConfigPartial({
        focusedPointIndex: selectedPointIdx ?? undefined,
        highlightedPointIndices: built.neighborPointIndices.get(focusIdx) ?? [focusIdx],
        highlightedLinkIndices: built.incidentLinkIndices.get(focusIdx) ?? [],
        linkOpacity: 0.92,
      });
    }
    scheduleOverlaySync(false);
  }, [hoveredIdx, selectedPointIdx, built, scheduleOverlaySync]);

  const selectedNode = React.useMemo(
    () => built.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [built.nodes, selectedNodeId]
  );
  const selectedDoc = selectedNode?.kind === 'doc' ? (selectedNode.doc ?? null) : null;

  const selectedNeighbors = React.useMemo(() => {
    if (!selectedNode) return [];
    const byId = new Map(effectiveDocs.map((d) => [d.id, d]));
    const seen = new Set<string>();
    const list: { doc: SpaceDocSummary; relation: string; color: string }[] = [];
    for (const l of built.links) {
      const otherId =
        l.sourceId === selectedNode.id
          ? l.targetId
          : l.targetId === selectedNode.id
            ? l.sourceId
            : null;
      if (!otherId || seen.has(otherId)) continue;
      const other = byId.get(otherId);
      if (other) {
        seen.add(otherId);
        list.push({
          doc: other,
          relation: l.relationLabel ?? '语义关联',
          color: l.color,
        });
      }
    }
    return list;
  }, [selectedNode, effectiveDocs, built.links]);

  const focusNodeById = (id: string) => {
    setSelectedNodeId(id);
    const graph = graphRef.current;
    const node = built.nodes.find((n) => n.id === id);
    if (graph?.isReady && node) {
      graph.zoomToPointByIndex(node.index, 420, 2.2, false, false);
    }
  };

  const handleZoomStep = (factor: number) => {
    const graph = graphRef.current;
    if (!graph?.isReady) return;
    const next = Math.max(0.3, Math.min(8, graph.getZoomLevel() * factor));
    graph.setZoomLevel(next, 220, false);
  };

  return (
    <div className="space-y-3" data-enso="memory-constellation">
      {/* 顶部筛选与星图模式控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {hasMultiSpace && (
            <div className="mr-1 inline-flex items-center rounded-lg bg-muted/70 p-0.5 text-[11px] ring-1 ring-inset ring-border/60">
              <button
                type="button"
                onClick={() => {
                  setScopeMode('current');
                  setSelectedNodeId(null);
                }}
                className={cn(
                  'rounded-md px-2 py-1 font-medium transition-colors',
                  scopeMode === 'current'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                当前空间 ({docs.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setScopeMode('all');
                  setSelectedNodeId(null);
                }}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors',
                  scopeMode === 'all'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <Globe className="h-3 w-3" />
                全部空间 ({allDocs?.length ?? docs.length})
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              setFilterCat('all');
              setSelectedNodeId(null);
            }}
            className={cn(
              'rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
              filterCat === 'all'
                ? 'bg-foreground text-background'
                : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
            )}
          >
            全部 ({effectiveDocs.length})
          </button>
          {CATEGORY_ORDER.map((cat) => {
            const theme = CATEGORY_THEME[cat];
            const count = effectiveDocs.filter((d) => d.category === cat).length;
            const active = filterCat === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => {
                  setFilterCat(active ? 'all' : cat);
                  setSelectedNodeId(null);
                }}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
                  active
                    ? theme.pillClass
                    : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                )}
              >
                <span className={cn('h-2 w-2 rounded-full', theme.dotClass)} />
                <span>{theme.shortLabel}</span>
                <span className="font-mono opacity-70">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* 结构分层图 / 有机聚簇 / 自由星云 切换 */}
          <div className="inline-flex items-center rounded-lg bg-muted/70 p-0.5 text-[11px] ring-1 ring-inset ring-border/60">
            <button
              type="button"
              onClick={() => setViewMode('layered')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors',
                viewMode === 'layered'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Layers className="h-3 w-3" />
              结构分层图
            </button>
            <button
              type="button"
              onClick={() => setViewMode('clustered')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors',
                viewMode === 'clustered'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Orbit className="h-3 w-3" />
              有机聚簇
            </button>
            <button
              type="button"
              onClick={() => setViewMode('nebula')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors',
                viewMode === 'nebula'
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              自由星云
            </button>
          </div>

          {isCosmos && (
            <>
              <button
                type="button"
                onClick={() => setShowConcepts((v) => !v)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition-colors',
                  showConcepts
                    ? 'bg-sky-500/12 text-sky-700 dark:text-sky-300 ring-1 ring-inset ring-sky-500/25'
                    : 'text-muted-foreground hover:bg-muted/70'
                )}
                title="把高频关键词展开为环绕主星的语义概念卫星"
              >
                <Tag className="h-3 w-3" />
                概念星点 ({built.conceptCount})
              </button>

              <button
                type="button"
                onClick={() => setShowResonance((v) => !v)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition-colors',
                  showResonance
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 ring-1 ring-inset ring-emerald-500/25'
                    : 'text-muted-foreground hover:bg-muted/70'
                )}
              >
                <Network className="h-3 w-3" />
                丝线 ({built.resonanceCount})
              </button>

              <button
                type="button"
                onClick={() => {
                  setSelectedNodeId(null);
                  setHoveredIdx(null);
                  setReheatNonce((n) => n + 1);
                }}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-muted-foreground ring-1 ring-inset ring-border/70 hover:bg-muted/70 hover:text-foreground"
                title="重新舒展 GPU 星图并居中"
              >
                <RotateCcw className="h-3 w-3" />
                复原
              </button>
            </>
          )}
        </div>
      </div>

      {/* 结构分层图（默认）或 @cosmos.gl/graph GPU 力导星图 */}
      <div className="px-4 pb-4">
        {viewMode === 'layered' ? (
          <MemoryLayeredMap
            docs={effectiveDocs}
            groupBy={scopeMode === 'all' ? 'space' : 'folder'}
            filterCategory={filterCat}
            consolidatingDatedLogs={consolidatingDatedLogs}
            onConsolidateDatedLogs={onConsolidateDatedLogs}
            onOpenDoc={onOpenDoc}
            onSearchKeyword={onSearchKeyword}
          />
        ) : (
          <div className="relative h-[540px] w-full overflow-hidden rounded-xl bg-muted/20 ring-1 ring-inset ring-border/75">
            {effectiveDocs.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-full bg-teal-500/12 ring-1 ring-inset ring-teal-500/25">
                  <Sparkles className="h-5 w-5 text-teal-600 dark:text-teal-400" />
                </div>
                <div className="text-[13px] font-medium text-foreground">当前空间暂无记忆星点</div>
                <div className="max-w-sm text-[12px] text-muted-foreground">
                  在工作台新建记忆、或完成旧版迁移 / 睡眠整理后，所有主题、概念卫星与 Wiki
                  互链将自动聚合成 GPU 实时星图。
                </div>
              </div>
            ) : (
              <>
                <div ref={hostRef} className="h-full w-full" />
                <canvas
                  ref={overlayCanvasRef}
                  className="pointer-events-none absolute inset-0 h-full w-full"
                />

                {/* 左上角克制图例胶囊 */}
                <div className="pointer-events-none absolute top-3 left-3 z-10 flex flex-wrap items-center gap-2.5 rounded-lg bg-background/88 px-2.5 py-1.5 text-[10px] text-muted-foreground backdrop-blur-md ring-1 ring-inset ring-border/75 shadow-xs">
                  <span className="font-medium text-foreground">{effectiveLabel}</span>
                  <span className="text-border">|</span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-emerald-600" />
                    记忆星点
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                    共享概念桥
                  </span>
                  <span>悬停点亮一跳丝线 · 双击直达</span>
                </div>

                {/* 左下角极简缩放与居中控件 */}
                <div className="absolute bottom-3 left-3 z-10 inline-flex items-center overflow-hidden rounded-lg bg-background/90 backdrop-blur-md ring-1 ring-inset ring-border/75 shadow-xs">
                  <button
                    type="button"
                    onClick={() => handleZoomStep(1.4)}
                    className="p-1.5 text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                    title="放大"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleZoomStep(0.72)}
                    className="border-x border-border/60 p-1.5 text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                    title="缩小"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      graphRef.current?.fitView(320, built.nodes.length <= 45 ? 0.12 : 0.2)
                    }
                    className="px-2 py-1.5 text-[10.5px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                    title="适配画布居中"
                  >
                    适配
                  </button>
                </div>

                {/* 右侧焦点抽屉 */}
                {selectedNode && (selectedDoc || selectedNode.kind === 'keyword') && (
                  <div className="absolute top-3 right-3 bottom-3 z-10 flex w-[280px] flex-col overflow-hidden rounded-xl bg-background/95 text-foreground backdrop-blur-md ring-1 ring-inset ring-border shadow-lg">
                    <div className="flex items-start justify-between gap-2 border-b border-border/70 px-3.5 py-3">
                      <div className="min-w-0">
                        {selectedDoc ? (
                          <>
                            <div className="flex items-center gap-1.5">
                              <span
                                className={cn(
                                  'rounded-full px-2 py-0.5 text-[10px] font-medium',
                                  CATEGORY_THEME[selectedDoc.category].pillClass
                                )}
                              >
                                {CATEGORY_THEME[selectedDoc.category].shortLabel}
                              </span>
                              <span
                                className={cn(
                                  'rounded-full px-2 py-0.5 text-[10px]',
                                  SOURCE_META[selectedDoc.source].className
                                )}
                              >
                                {SOURCE_META[selectedDoc.source].label}
                              </span>
                            </div>
                            <h4 className="mt-1.5 text-[13px] font-semibold leading-snug text-foreground">
                              {selectedDoc.title}
                            </h4>
                            <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                              {selectedDoc.spaceLabel} · {selectedDoc.relPath}
                            </div>
                          </>
                        ) : (
                          <>
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                              <Tag className="h-2.5 w-2.5" />
                              概念实体
                            </span>
                            <h4 className="mt-1.5 text-[13px] font-semibold leading-snug text-foreground">
                              {selectedNode.label}
                            </h4>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              关联 {selectedNeighbors.length} 篇记忆
                            </div>
                          </>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedNodeId(null)}
                        className="rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        ✕
                      </button>
                    </div>

                    <div className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3 text-[12px]">
                      {selectedDoc && (
                        <>
                          <p className="leading-relaxed text-muted-foreground">
                            {selectedDoc.abstract}
                          </p>

                          <div className="grid grid-cols-2 gap-2">
                            <div className="rounded-lg bg-muted/45 px-2.5 py-2 ring-1 ring-inset ring-border/60">
                              <div className="text-[10px] text-muted-foreground">精读 / 曝光</div>
                              <div className="mt-0.5 flex items-center gap-1 text-[12.5px] font-semibold text-amber-600 dark:text-amber-400">
                                <Flame className="h-3.5 w-3.5 shrink-0" />
                                <span>{selectedDoc.usageCount}</span>
                                <span className="font-normal text-[10.5px] text-muted-foreground">
                                  / {selectedDoc.appearances ?? 0}
                                </span>
                              </div>
                            </div>
                            <div className="rounded-lg bg-muted/45 px-2.5 py-2 ring-1 ring-inset ring-border/60">
                              <div className="text-[10px] text-muted-foreground">最近更新</div>
                              <div className="mt-0.5 font-mono text-[11px] text-foreground">
                                {formatShortTime(selectedDoc.updatedAt)}
                              </div>
                            </div>
                          </div>

                          {(selectedDoc.keywords?.length ?? 0) > 0 && (
                            <div>
                              <div className="mb-1.5 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                                <Tag className="h-3 w-3" />
                                关键词（点击检索）
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {selectedDoc.keywords!.map((kw) => (
                                  <button
                                    key={kw}
                                    type="button"
                                    onClick={() => onSearchKeyword(kw)}
                                    className="rounded-full bg-teal-500/10 px-2 py-0.5 text-[10px] text-teal-700 dark:text-teal-300 ring-1 ring-inset ring-teal-500/25 hover:bg-teal-500/20"
                                  >
                                    #{kw}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {(selectedDoc.derivedFrom?.length ?? 0) > 0 && (
                            <div>
                              <div className="mb-1.5 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                                <GitBranch className="h-3 w-3" />
                                血缘来源会话
                              </div>
                              <div className="flex flex-wrap gap-1">
                                <MemoryLineageChips
                                  sessionIds={selectedDoc.derivedFrom!}
                                  maxItems={4}
                                  variant="inspector"
                                />
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      {selectedNeighbors.length > 0 && (
                        <div>
                          <div className="mb-1.5 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                            <Layers className="h-3 w-3" />
                            关联记忆 ({selectedNeighbors.length})
                          </div>
                          <div className="space-y-1">
                            {selectedNeighbors.map(({ doc: nb, relation, color }) => (
                              <button
                                key={nb.id}
                                type="button"
                                onClick={() => focusNodeById(nb.id)}
                                className="flex w-full items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 text-left hover:bg-muted/80"
                              >
                                <span className="truncate text-[11px] text-foreground">
                                  {nb.title}
                                </span>
                                <span
                                  className="shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-medium"
                                  style={{ color, backgroundColor: `${color}18` }}
                                >
                                  {relation}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="border-t border-border/70 p-3">
                      {selectedDoc ? (
                        <Button
                          size="sm"
                          className="w-full gap-1.5 text-[12px]"
                          onClick={() => onOpenDoc(selectedDoc.spaceId, selectedDoc.relPath)}
                        >
                          <span>在工作台打开编辑</span>
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </Button>
                      ) : selectedNode.keyword ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="w-full gap-1.5 text-[12px]"
                          onClick={() => onSearchKeyword(selectedNode.keyword!)}
                        >
                          <span>在工作台按此概念检索</span>
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
