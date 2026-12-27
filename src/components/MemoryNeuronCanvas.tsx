"use client";

import React, { useEffect, useRef, useState } from "react";
import { UserMemoryItem } from "@/lib/api";

interface NeuronNode {
  id: string;
  memory: UserMemoryItem;
  x: number;
  y: number;
  vx: number;
  vy: number;
  anchorAngle: number;
  anchorRadiusFactor: number;
  phase: number;
  baseRadius: number;
  spawnScale: number;
  degree: number;
}

interface SynapseEdge {
  a: number;
  b: number;
  curveOffset: number;
}

interface SynapticPulse {
  edgeIdx: number;
  t: number;
  speed: number;
  reverse: boolean;
}

interface MemoryNeuronCanvasProps {
  memories: UserMemoryItem[];
  isLightMode: boolean;
  selectedMemoryId: string | null;
  highlightedMemoryId: string | null;
  onSelectMemory: (memory: UserMemoryItem) => void;
  onHoverMemory?: (memory: UserMemoryItem | null) => void;
}

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

export function formatMemoryTitle(rawKey: string): string {
  if (!rawKey) return "Untitled Memory";
  return rawKey
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export default function MemoryNeuronCanvas({
  memories,
  isLightMode,
  selectedMemoryId,
  highlightedMemoryId,
  onSelectMemory,
  onHoverMemory,
}: MemoryNeuronCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const nodesRef = useRef<NeuronNode[]>([]);
  const edgesRef = useRef<SynapseEdge[]>([]);
  const pulsesRef = useRef<SynapticPulse[]>([]);
  const sizeRef = useRef<{ width: number; height: number }>({ width: 960, height: 680 });
  const cameraRef = useRef<{ scale: number; offsetX: number; offsetY: number }>({
    scale: 1,
    offsetX: 0,
    offsetY: 0,
  });

  const hoveredIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedMemoryId);
  const highlightedIdRef = useRef<string | null>(highlightedMemoryId);
  const isLightRef = useRef<boolean>(isLightMode);

  const edgeAlphasRef = useRef<Float32Array>(new Float32Array(0));
  const dragStateRef = useRef<{
    nodeIndex: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);

  const [hoveredTooltip, setHoveredTooltip] = useState<{
    memory: UserMemoryItem;
    left: number;
    top: number;
  } | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedMemoryId;
  }, [selectedMemoryId]);

  useEffect(() => {
    highlightedIdRef.current = highlightedMemoryId;
  }, [highlightedMemoryId]);

  useEffect(() => {
    isLightRef.current = isLightMode;
  }, [isLightMode]);

  // Synchronize NeuronNode physics array & synaptic edges whenever memories change
  useEffect(() => {
    const { width, height } = sizeRef.current;
    const cx = width / 2;
    const cy = height / 2;
    const prevById = new Map<string, NeuronNode>();
    for (const n of nodesRef.current) {
      prevById.set(n.id, n);
    }

    const categories = Array.from(
      new Set(memories.map((m) => (m.category || "general").toLowerCase()))
    ).sort();
    const catCount = Math.max(categories.length, 1);

    // Scale node visual size nicely for small/medium graphs and compact smoothly for huge graphs
    const count = Math.max(memories.length, 1);
    const radiusFactor = Math.max(0.45, Math.min(1.25, Math.sqrt(45 / Math.max(count, 10))));

    const nextNodes: NeuronNode[] = memories.map((mem, idx) => {
      const existing = prevById.get(mem.id);
      const cat = (mem.category || "general").toLowerCase();
      const catIdx = Math.max(0, categories.indexOf(cat));
      const h1 = hashString(mem.id || `${cat}:${mem.key}`);
      const h2 = hashString(`${mem.key}:${idx}`);
      const h3 = hashString(`${cat}:${idx}:${mem.value?.slice(0, 16) || ""}`);
      const catBaseAngle = (catIdx / catCount) * Math.PI * 2;
      const spread = (h1 - 0.5) * (Math.PI * 1.25);
      const anchorAngle = catBaseAngle + spread;
      // Uniform radial fill from center outward (sqrt distribution eliminates center donut hole)
      const anchorRadiusFactor = 0.08 + Math.sqrt(h2) * 0.9;
      const rawRadius = 6.2 + Math.min(5.2, (mem.value?.length || 0) / 70);
      const baseRadius = Math.max(3.2, rawRadius * radiusFactor);

      if (existing) {
        existing.memory = mem;
        existing.anchorAngle = anchorAngle;
        existing.anchorRadiusFactor = anchorRadiusFactor;
        existing.baseRadius = baseRadius;
        existing.degree = 0;
        return existing;
      }

      const rx = width * 0.42;
      const ry = height * 0.37;
      const startX =
        prevById.size > 0
          ? cx + (h1 - 0.5) * 60
          : cx + Math.cos(anchorAngle) * rx * anchorRadiusFactor + (h3 - 0.5) * 24;
      const startY =
        prevById.size > 0
          ? cy + (h2 - 0.5) * 60
          : cy + Math.sin(anchorAngle) * ry * anchorRadiusFactor + (h3 - 0.5) * 24;

      return {
        id: mem.id,
        memory: mem,
        x: startX,
        y: startY,
        vx: (h1 - 0.5) * 0.7,
        vy: (h2 - 0.5) * 0.7,
        anchorAngle,
        anchorRadiusFactor,
        phase: h1 * Math.PI * 2,
        baseRadius,
        spawnScale: prevById.size > 0 ? 0.12 : 1,
        degree: 0,
      };
    });

    const edges: SynapseEdge[] = [];
    const seenPairs = new Set<string>();
    const addEdge = (i: number, j: number) => {
      if (i === j || i < 0 || j < 0 || i >= nextNodes.length || j >= nextNodes.length) return;
      const lo = Math.min(i, j);
      const hi = Math.max(i, j);
      const key = `${lo}-${hi}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        const hCurve = hashString(key) - 0.5;
        edges.push({ a: lo, b: hi, curveOffset: hCurve * 0.24 });
        nextNodes[lo].degree += 1;
        nextNodes[hi].degree += 1;
      }
    };

    const byCat = new Map<string, number[]>();
    nextNodes.forEach((n, i) => {
      const cat = (n.memory.category || "general").toLowerCase();
      const arr = byCat.get(cat) || [];
      arr.push(i);
      byCat.set(cat, arr);
    });

    for (const indices of byCat.values()) {
      for (let k = 0; k < indices.length; k++) {
        const curr = indices[k];
        if (k + 1 < indices.length) addEdge(curr, indices[k + 1]);
        if (k + 2 < indices.length && k % 2 === 0) addEdge(curr, indices[k + 2]);
      }
      if (indices.length > 3) {
        addEdge(indices[0], indices[indices.length - 1]);
      }
    }

    // Bridge categories into one cohesive neural web
    const maxBridgeChecks = Math.min(nextNodes.length, 300);
    for (let i = 0; i < nextNodes.length; i++) {
      const catA = (nextNodes[i].memory.category || "general").toLowerCase();
      let bestIdx = -1;
      let bestDist = Infinity;
      const step = nextNodes.length > maxBridgeChecks ? Math.ceil(nextNodes.length / maxBridgeChecks) : 1;
      for (let j = 0; j < nextNodes.length; j += step) {
        if (i === j) continue;
        const catB = (nextNodes[j].memory.category || "general").toLowerCase();
        if (catA === catB && nextNodes.length > 4) continue;
        const dx = Math.cos(nextNodes[i].anchorAngle) - Math.cos(nextNodes[j].anchorAngle);
        const dy = Math.sin(nextNodes[i].anchorAngle) - Math.sin(nextNodes[j].anchorAngle);
        const d = dx * dx + dy * dy;
        if (d < bestDist) {
          bestDist = d;
          bestIdx = j;
        }
      }
      if (bestIdx !== -1) addEdge(i, bestIdx);
    }

    nodesRef.current = nextNodes;
    edgesRef.current = edges;
    edgeAlphasRef.current = new Float32Array(edges.length).fill(0.36);

    // Seed quiet synaptic impulse signals traveling along curved dendrites
    const pulseCount = edges.length > 0 ? Math.min(10, Math.max(3, Math.floor(edges.length / 8))) : 0;
    const pulses: SynapticPulse[] = [];
    for (let p = 0; p < pulseCount; p++) {
      const edgeIdx = Math.floor((p / pulseCount) * edges.length);
      pulses.push({
        edgeIdx,
        t: (p * 0.37) % 1,
        speed: 0.0032 + (p % 3) * 0.0011,
        reverse: p % 2 === 1,
      });
    }
    pulsesRef.current = pulses;

    if (hoveredIdRef.current && !nextNodes.some((n) => n.id === hoveredIdRef.current)) {
      hoveredIdRef.current = null;
      setHoveredTooltip(null);
    }
  }, [memories]);

  // Physics simulation & auto-fitting canvas renderer (runs strictly when mounted & visible)
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let animFrameId: number | null = null;
    let isRunning = false;

    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(260, rect.width);
      const height = Math.max(260, rect.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sizeRef.current = { width, height };
    };

    updateSize();
    const resizeObserver = new ResizeObserver(updateSize);
    resizeObserver.observe(container);

    const worldToScreen = (wx: number, wy: number) => {
      const { scale, offsetX, offsetY } = cameraRef.current;
      return {
        sx: wx * scale + offsetX,
        sy: wy * scale + offsetY,
      };
    };

    const stepAndDraw = (time: number) => {
      if (!isRunning) return;

      const { width, height } = sizeRef.current;
      const cx = width / 2;
      const cy = height / 2;

      const nodes = nodesRef.current;
      const edges = edgesRef.current;
      const pulses = pulsesRef.current;
      const edgeAlphas = edgeAlphasRef.current;
      const light = isLightRef.current;

      const nCount = nodes.length;
      // Virtual brain bounds scale smoothly: fill screen nicely now, expand world if 1000+ nodes (auto-fit camera shrinks to fit all!)
      const densityExpand = nCount > 120 ? Math.sqrt(nCount / 120) : 1;
      const rx = width * 0.43 * densityExpand;
      const ry = height * 0.38 * densityExpand;

      const focusId = hoveredIdRef.current || highlightedIdRef.current || null;
      const draggedIndex = dragStateRef.current?.nodeIndex ?? -1;

      const minSeparation = Math.max(46, Math.min(92, 680 / Math.max(Math.sqrt(nCount), 2.5)));

      // 1. Update node physics in world coordinates
      for (let i = 0; i < nCount; i++) {
        const node = nodes[i];
        if (node.spawnScale < 1) {
          node.spawnScale = Math.min(1, node.spawnScale + 0.045);
        }
        if (i === draggedIndex) continue;

        const targetX = cx + Math.cos(node.anchorAngle) * rx * node.anchorRadiusFactor;
        const targetY = cy + Math.sin(node.anchorAngle) * ry * node.anchorRadiusFactor;
        node.vx += (targetX - node.x) * 0.0042;
        node.vy += (targetY - node.y) * 0.0042;

        // Smooth organic dual-harmonic idle sway so the neural web feels genuinely alive
        node.vx += Math.sin(time * 0.00075 + node.phase) * 0.022 + Math.cos(time * 0.00035 + node.phase * 0.7) * 0.01;
        node.vy += Math.cos(time * 0.00068 + node.phase * 1.3) * 0.022 + Math.sin(time * 0.00031 + node.phase * 0.9) * 0.01;
      }

      // Spatial-bucket or direct pairwise soft repulsion (caps work for 1000+ nodes)
      if (nCount <= 260) {
        for (let i = 0; i < nCount; i++) {
          for (let j = i + 1; j < nCount; j++) {
            const a = nodes[i];
            const b = nodes[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const distSq = dx * dx + dy * dy;
            if (distSq > 0.01 && distSq < minSeparation * minSeparation) {
              const dist = Math.sqrt(distSq);
              const push = ((minSeparation - dist) / minSeparation) * 0.28;
              const nx = dx / dist;
              const ny = dy / dist;
              if (i !== draggedIndex) {
                a.vx -= nx * push;
                a.vy -= ny * push;
              }
              if (j !== draggedIndex) {
                b.vx += nx * push;
                b.vy += ny * push;
              }
            }
          }
        }
      } else {
        // Uniform grid spatial hashing keeps physics O(N) even at 1,500+ neurons
        const cellSize = minSeparation;
        const grid = new Map<string, number[]>();
        for (let i = 0; i < nCount; i++) {
          const gx = Math.floor(nodes[i].x / cellSize);
          const gy = Math.floor(nodes[i].y / cellSize);
          const key = `${gx},${gy}`;
          const bucket = grid.get(key);
          if (bucket) bucket.push(i);
          else grid.set(key, [i]);
        }
        for (let i = 0; i < nCount; i++) {
          const a = nodes[i];
          const gx = Math.floor(a.x / cellSize);
          const gy = Math.floor(a.y / cellSize);
          for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
              const bucket = grid.get(`${gx + ox},${gy + oy}`);
              if (!bucket) continue;
              for (const j of bucket) {
                if (j <= i) continue;
                const b = nodes[j];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const distSq = dx * dx + dy * dy;
                if (distSq > 0.01 && distSq < minSeparation * minSeparation) {
                  const dist = Math.sqrt(distSq);
                  const push = ((minSeparation - dist) / minSeparation) * 0.26;
                  const nx = dx / dist;
                  const ny = dy / dist;
                  if (i !== draggedIndex) {
                    a.vx -= nx * push;
                    a.vy -= ny * push;
                  }
                  if (j !== draggedIndex) {
                    b.vx += nx * push;
                    b.vy += ny * push;
                  }
                }
              }
            }
          }
        }
      }

      // Spring forces along synaptic connections
      const springLen = Math.max(78, Math.min(155, 920 / Math.max(Math.sqrt(nCount), 2.5)));
      for (let e = 0; e < edges.length; e++) {
        const edge = edges[e];
        const a = nodes[edge.a];
        const b = nodes[edge.b];
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const diff = (dist - springLen) * 0.0028;
        const fx = (dx / dist) * diff;
        const fy = (dy / dist) * diff;
        if (edge.a !== draggedIndex) {
          a.vx += fx;
          a.vy += fy;
        }
        if (edge.b !== draggedIndex) {
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      // Integrate velocity
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;

      for (let i = 0; i < nCount; i++) {
        const node = nodes[i];
        if (i !== draggedIndex) {
          node.vx *= 0.89;
          node.vy *= 0.89;
          node.x += node.vx;
          node.y += node.vy;
        }
        if (node.x < minX) minX = node.x;
        if (node.x > maxX) maxX = node.x;
        if (node.y < minY) minY = node.y;
        if (node.y > maxY) maxY = node.y;
      }

      // 2. Smooth auto-fit camera so graph fills ~80% of available space & NEVER clips out of screen
      if (nCount > 0 && draggedIndex === -1) {
        const spanW = Math.max(180, maxX - minX);
        const spanH = Math.max(140, maxY - minY);
        const availW = Math.max(200, width - 110);
        const availH = Math.max(180, height - 150);
        const fitScale = Math.min(availW / spanW, availH / spanH);
        const targetScale = Math.max(0.22, Math.min(1.28, fitScale));
        const midX = (minX + maxX) / 2;
        const midY = (minY + maxY) / 2;
        const targetOffsetX = cx - midX * targetScale;
        const targetOffsetY = cy - midY * targetScale;

        cameraRef.current.scale += (targetScale - cameraRef.current.scale) * 0.08;
        cameraRef.current.offsetX += (targetOffsetX - cameraRef.current.offsetX) * 0.08;
        cameraRef.current.offsetY += (targetOffsetY - cameraRef.current.offsetY) * 0.08;
      }

      const camScale = cameraRef.current.scale;

      // 3. Render frame
      ctx.clearRect(0, 0, width, height);

      const connectedIndices = new Set<number>();
      let focusIdx = -1;
      if (focusId) {
        focusIdx = nodes.findIndex((n) => n.id === focusId);
        if (focusIdx !== -1) {
          connectedIndices.add(focusIdx);
        }
      }

      // Draw curved organic synaptic dendrites
      for (let e = 0; e < edges.length; e++) {
        const edge = edges[e];
        const a = nodes[edge.a];
        const b = nodes[edge.b];
        if (!a || !b) continue;

        const touchesFocus = focusIdx !== -1 && (edge.a === focusIdx || edge.b === focusIdx);
        if (touchesFocus) {
          connectedIndices.add(edge.a);
          connectedIndices.add(edge.b);
        }

        const targetAlpha = focusIdx === -1 ? (light ? 0.38 : 0.32) : touchesFocus ? 0.92 : 0.025;
        const currAlpha = edgeAlphas[e] ?? 0.36;
        const nextAlpha = currAlpha + (targetAlpha - currAlpha) * 0.18;
        edgeAlphas[e] = nextAlpha;

        if (nextAlpha < 0.012) continue;

        const pA = worldToScreen(a.x, a.y);
        const pB = worldToScreen(b.x, b.y);
        const mx = (pA.sx + pB.sx) / 2 - (pB.sy - pA.sy) * edge.curveOffset;
        const my = (pA.sy + pB.sy) / 2 + (pB.sx - pA.sx) * edge.curveOffset;

        ctx.beginPath();
        ctx.moveTo(pA.sx, pA.sy);
        ctx.quadraticCurveTo(mx, my, pB.sx, pB.sy);
        ctx.strokeStyle = light
          ? `rgba(61, 61, 58, ${nextAlpha.toFixed(3)})`
          : `rgba(161, 161, 170, ${nextAlpha.toFixed(3)})`;
        ctx.lineWidth = touchesFocus ? 1.65 : 1.05;
        ctx.stroke();
      }

      // Draw quiet synaptic neural pulses flowing across edges (alive brain animation)
      for (let p = 0; p < pulses.length; p++) {
        const pulse = pulses[p];
        pulse.t += pulse.speed;
        if (pulse.t >= 1) {
          pulse.t = 0;
          if (edges.length > 0) {
            pulse.edgeIdx = (pulse.edgeIdx + 7) % edges.length;
          }
        }
        const edge = edges[pulse.edgeIdx];
        if (!edge) continue;
        const a = nodes[edge.a];
        const b = nodes[edge.b];
        if (!a || !b) continue;

        if (focusIdx !== -1 && edge.a !== focusIdx && edge.b !== focusIdx) {
          continue;
        }

        const pA = worldToScreen(a.x, a.y);
        const pB = worldToScreen(b.x, b.y);
        const mx = (pA.sx + pB.sx) / 2 - (pB.sy - pA.sy) * edge.curveOffset;
        const my = (pA.sy + pB.sy) / 2 + (pB.sx - pA.sx) * edge.curveOffset;

        const u = pulse.reverse ? 1 - pulse.t : pulse.t;
        const inv = 1 - u;
        const px = inv * inv * pA.sx + 2 * inv * u * mx + u * u * pB.sx;
        const py = inv * inv * pA.sy + 2 * inv * u * my + u * u * pB.sy;

        ctx.beginPath();
        ctx.arc(px, py, 2.3, 0, Math.PI * 2);
        ctx.fillStyle = light ? "rgba(204, 120, 92, 0.85)" : "rgba(228, 228, 231, 0.85)";
        ctx.fill();
      }

      // Track placed label rects so sparse key labels never collide visually
      const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

      // Draw refined Claude-editorial neuron pointers & labels
      for (let i = 0; i < nCount; i++) {
        const node = nodes[i];
        const isFocused = focusIdx === i;
        const isSelected = selectedIdRef.current === node.id;
        const isNeighbor = focusIdx !== -1 && connectedIndices.has(i);
        const nodeAlpha =
          focusIdx === -1 ? 1 : isFocused || isNeighbor || isSelected ? 1 : 0.2;

        const { sx, sy } = worldToScreen(node.x, node.y);
        const visualScale = Math.max(0.58, Math.min(1.18, camScale));
        const breathe = 1 + Math.sin(time * 0.002 + node.phase) * 0.05;
        const r = node.baseRadius * node.spawnScale * visualScale * breathe * (isFocused ? 1.24 : 1);

        // Delicate ambient / focus halo ring
        if (isFocused || isSelected || r >= 5.5) {
          ctx.beginPath();
          ctx.arc(sx, sy, r + (isFocused || isSelected ? 6 : 3.2), 0, Math.PI * 2);
          ctx.strokeStyle = light
            ? `rgba(61, 61, 58, ${((isFocused ? 0.65 : isSelected ? 0.5 : 0.2) * nodeAlpha).toFixed(3)})`
            : `rgba(228, 228, 231, ${((isFocused ? 0.65 : isSelected ? 0.5 : 0.16) * nodeAlpha).toFixed(3)})`;
          ctx.lineWidth = isFocused || isSelected ? 1.35 : 0.9;
          ctx.stroke();
        }

        // Warm editorial outer casing + crisp ink core
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(2.6, r), 0, Math.PI * 2);
        ctx.fillStyle = light
          ? `rgba(239, 233, 222, ${nodeAlpha.toFixed(3)})`
          : `rgba(24, 24, 28, ${nodeAlpha.toFixed(3)})`;
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = light
          ? `rgba(20, 20, 19, ${nodeAlpha.toFixed(3)})`
          : `rgba(228, 228, 231, ${nodeAlpha.toFixed(3)})`;
        ctx.stroke();

        // Inner nucleus dot
        const coreR = Math.max(1.6, r * 0.48);
        ctx.beginPath();
        ctx.arc(sx, sy, coreR, 0, Math.PI * 2);
        ctx.fillStyle =
          isFocused || isSelected
            ? light
              ? `rgba(204, 120, 92, ${nodeAlpha.toFixed(3)})`
              : `rgba(255, 255, 255, ${nodeAlpha.toFixed(3)})`
            : light
            ? `rgba(20, 20, 19, ${nodeAlpha.toFixed(3)})`
            : `rgba(228, 228, 231, ${nodeAlpha.toFixed(3)})`;
        ctx.fill();

        // Labels: always show focused/selected/neighbors; when idle show prominent hub labels without overlap
        const isPriorityLabel = isFocused || isSelected || isNeighbor;
        const allowIdleHubLabel =
          focusIdx === -1 && nCount <= 90 && (node.degree >= 3 || i % Math.max(1, Math.floor(nCount / 14)) === 0);

        if (isPriorityLabel || allowIdleHubLabel) {
          const titleText = formatMemoryTitle(node.memory.key);
          const trimmedLabel = titleText.length > 22 ? `${titleText.slice(0, 20)}…` : titleText;
          ctx.font = isFocused || isSelected
            ? "500 12px Inter, system-ui, sans-serif"
            : "400 11px Inter, system-ui, sans-serif";
          const textW = ctx.measureText(trimmedLabel).width;
          const lx = sx;
          const ly = sy + r + 8;
          const box = { x1: lx - textW / 2 - 6, y1: ly - 2, x2: lx + textW / 2 + 6, y2: ly + 15 };

          const collides = !isFocused && !isSelected && placedLabels.some(
            (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2)
          );

          if (!collides) {
            placedLabels.push(box);
            ctx.textAlign = "center";
            ctx.textBaseline = "top";
            const labelAlpha = focusIdx === -1 ? 0.78 : isFocused || isSelected ? 0.98 : 0.72;
            ctx.fillStyle = light
              ? `rgba(20, 20, 19, ${labelAlpha.toFixed(3)})`
              : `rgba(228, 228, 231, ${labelAlpha.toFixed(3)})`;
            ctx.fillText(trimmedLabel, lx, ly);
          }
        }
      }

      animFrameId = requestAnimationFrame(stepAndDraw);
    };

    const startLoop = () => {
      if (isRunning || document.hidden) return;
      isRunning = true;
      animFrameId = requestAnimationFrame(stepAndDraw);
    };

    const stopLoop = () => {
      isRunning = false;
      if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);
    startLoop();

    return () => {
      stopLoop();
      resizeObserver.disconnect();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const findHitNodeIndex = (clientX: number, clientY: number): { index: number; relX: number; relY: number } => {
    const canvas = canvasRef.current;
    if (!canvas) return { index: -1, relX: 0, relY: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const { scale, offsetX, offsetY } = cameraRef.current;
    const nodes = nodesRef.current;
    let bestIdx = -1;
    let bestDist = Infinity;

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const sx = n.x * scale + offsetX;
      const sy = n.y * scale + offsetY;
      const hitRadius = Math.max(18, n.baseRadius * scale + 11);
      const dx = x - sx;
      const dy = y - sy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= hitRadius && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return { index: bestIdx, relX: x, relY: y };
  };

  const computeTooltipCoords = (sx: number, sy: number) => {
    const { width: canvasW, height: canvasH } = sizeRef.current;
    return {
      left: Math.min(Math.max(16, sx + 16), Math.max(16, canvasW - 260)),
      top: Math.min(Math.max(16, sy - 12), Math.max(16, canvasH - 120)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { index, relX, relY } = findHitNodeIndex(e.clientX, e.clientY);
    if (index !== -1) {
      dragStateRef.current = { nodeIndex: index, startX: relX, startY: relY, moved: false };
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    const relY = e.clientY - rect.top;
    const { scale, offsetX, offsetY } = cameraRef.current;

    if (dragStateRef.current) {
      const drag = dragStateRef.current;
      const node = nodesRef.current[drag.nodeIndex];
      if (node) {
        const distMoved = Math.hypot(relX - drag.startX, relY - drag.startY);
        if (distMoved > 4) drag.moved = true;
        const clampedSx = Math.max(24, Math.min(sizeRef.current.width - 24, relX));
        const clampedSy = Math.max(36, Math.min(sizeRef.current.height - 36, relY));
        node.x = (clampedSx - offsetX) / scale;
        node.y = (clampedSy - offsetY) / scale;
        node.vx = 0;
        node.vy = 0;
        setHoveredTooltip({ memory: node.memory, ...computeTooltipCoords(clampedSx, clampedSy) });
      }
      return;
    }

    const { index } = findHitNodeIndex(e.clientX, e.clientY);
    if (index !== -1) {
      const node = nodesRef.current[index];
      const sx = node.x * scale + offsetX;
      const sy = node.y * scale + offsetY;
      canvas.style.cursor = "pointer";
      if (hoveredIdRef.current !== node.id) {
        hoveredIdRef.current = node.id;
        onHoverMemory?.(node.memory);
      }
      setHoveredTooltip({ memory: node.memory, ...computeTooltipCoords(sx, sy) });
    } else {
      canvas.style.cursor = "default";
      if (hoveredIdRef.current !== null) {
        hoveredIdRef.current = null;
        onHoverMemory?.(null);
      }
      if (hoveredTooltip) setHoveredTooltip(null);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragStateRef.current) return;
    const drag = dragStateRef.current;
    const node = nodesRef.current[drag.nodeIndex];
    dragStateRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}

    if (node && !drag.moved) {
      onSelectMemory(node.memory);
    }
  };

  const handlePointerLeave = () => {
    dragStateRef.current = null;
    hoveredIdRef.current = null;
    onHoverMemory?.(null);
    setHoveredTooltip(null);
  };

  return (
    <div ref={containerRef} className="relative w-full h-full overflow-hidden select-none">
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        className="block w-full h-full touch-none"
      />

      {memories.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
          <div className={`w-3 h-3 rounded-full mb-3 opacity-80 ${isLightMode ? "bg-[#141413]" : "bg-zinc-200"}`} />
          <p className={`text-[14px] font-sans ${isLightMode ? "text-[#3d3d3a]" : "text-zinc-400"}`}>
            No memories recorded yet. Add your first memory below to grow VoxKage&apos;s neural graph.
          </p>
        </div>
      )}

      {hoveredTooltip && (
        <div
          style={{ left: `${hoveredTooltip.left}px`, top: `${hoveredTooltip.top}px` }}
          className={`pointer-events-none absolute z-30 w-60 rounded-xl border p-3 transition-opacity duration-150 ${
            isLightMode
              ? "bg-[#EFE9DE] border-[#C3C2B7] text-[#141413]"
              : "bg-[#141418] border-zinc-800 text-zinc-100"
          }`}
        >
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className={`text-[12.5px] font-semibold truncate ${isLightMode ? "text-[#141413]" : "text-zinc-100"}`}>
              {formatMemoryTitle(hoveredTooltip.memory.key)}
            </span>
            <span className={`text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded border flex-shrink-0 ${
              isLightMode
                ? "border-[#C3C2B7] bg-[#FAF9F5] text-[#3d3d3a]"
                : "border-zinc-700 bg-zinc-900 text-zinc-400"
            }`}>
              {hoveredTooltip.memory.category}
            </span>
          </div>
          <p className={`text-[12px] leading-relaxed line-clamp-3 ${isLightMode ? "text-[#3d3d3a]" : "text-zinc-300"}`}>
            {hoveredTooltip.memory.value}
          </p>
          <span className={`block mt-1.5 text-[10.5px] ${isLightMode ? "text-[#6c6a64]" : "text-zinc-500"}`}>
            Click neuron to inspect &amp; edit
          </span>
        </div>
      )}
    </div>
  );
}
