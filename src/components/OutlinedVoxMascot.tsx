"use client";

import React, { useEffect, useRef, useState } from "react";

interface OutlinedVoxMascotProps {
  className?: string;
  strokeWidth?: number;
  eyeStrokeWidth?: number;
  trackCursor?: boolean;
  blink?: boolean;
  "aria-hidden"?: boolean;
}

/**
 * Pure monochrome outlined VoxKage mascot.
 * Shares the exact silhouette and eye geometry of LoginCreature without gradient fills,
 * and optionally tracks the pointer and blinks when displayed as a desktop centerpiece.
 */
export function OutlinedVoxMascot({
  className = "w-[18px] h-[18px]",
  strokeWidth = 7.2,
  eyeStrokeWidth,
  trackCursor = false,
  blink = false,
  "aria-hidden": ariaHidden = true,
}: OutlinedVoxMascotProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const eyesGroupRef = useRef<SVGGElement>(null);
  const [isBlinking, setIsBlinking] = useState(false);

  // Subtle randomized blink loop (disabled by default for static sidebar/avatar icons)
  useEffect(() => {
    if (!blink) return;

    let cancelled = false;
    let closeTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let scheduleTimeoutId: ReturnType<typeof setTimeout> | null = null;

    const triggerBlink = () => {
      if (cancelled) return;
      setIsBlinking(true);
      closeTimeoutId = setTimeout(() => {
        if (cancelled) return;
        setIsBlinking(false);
        const nextInterval = 2600 + Math.random() * 3400;
        scheduleTimeoutId = setTimeout(triggerBlink, nextInterval);
      }, 135);
    };

    scheduleTimeoutId = setTimeout(triggerBlink, 1600 + Math.random() * 2200);

    return () => {
      cancelled = true;
      if (closeTimeoutId) clearTimeout(closeTimeoutId);
      if (scheduleTimeoutId) clearTimeout(scheduleTimeoutId);
    };
  }, [blink]);

  // Smooth spring-lerped pointer tracking for desktop empty-state mascot
  useEffect(() => {
    if (!trackCursor) return;
    if (
      typeof window !== "undefined" &&
      window.matchMedia("(pointer: coarse), (max-width: 768px)").matches
    ) {
      return;
    }

    let targetX = 0;
    let targetY = 0;
    let currentX = 0;
    let currentY = 0;
    let rafId = 0;

    const handleMouseMove = (e: MouseEvent) => {
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const dx = e.clientX - centerX;
      const dy = e.clientY - centerY;
      const dist = Math.hypot(dx, dy);

      // Gentle magnetic falloff across the workspace right pane
      const maxOffset = 7;
      const normDist = Math.min(dist / 360, 1);

      if (dist > 0) {
        targetX = (dx / dist) * maxOffset * normDist;
        targetY = (dy / dist) * maxOffset * normDist;
      } else {
        targetX = 0;
        targetY = 0;
      }
    };

    const handleMouseLeave = () => {
      targetX = 0;
      targetY = 0;
    };

    const updateFrame = () => {
      currentX += (targetX - currentX) * 0.12;
      currentY += (targetY - currentY) * 0.12;

      if (eyesGroupRef.current) {
        eyesGroupRef.current.style.transform = `translate(${currentX.toFixed(2)}px, ${currentY.toFixed(2)}px)`;
      }

      rafId = window.requestAnimationFrame(updateFrame);
    };

    window.addEventListener("mousemove", handleMouseMove, { passive: true });
    document.addEventListener("mouseleave", handleMouseLeave);
    rafId = window.requestAnimationFrame(updateFrame);

    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseleave", handleMouseLeave);
      window.cancelAnimationFrame(rafId);
    };
  }, [trackCursor]);

  const resolvedEyeStroke = eyeStrokeWidth ?? strokeWidth;

  return (
    <svg
      ref={svgRef}
      viewBox="0 0 100 100"
      fill="none"
      aria-hidden={ariaHidden}
      className={className}
    >
      {/* Pure Monochrome Outlined Egg Body */}
      <path
        d="M 50 10 C 74 10, 90 28, 90 53 C 90 76, 72 90, 50 90 C 28 90, 10 76, 10 53 C 10 28, 26 10, 50 10 Z"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      {/* Eyes Group (Outer translates toward cursor, Inner handles natural blink scaleY) */}
      <g ref={eyesGroupRef}>
        <g
          style={{
            transform: isBlinking ? "scaleY(0.08)" : "scaleY(1)",
            transformOrigin: "50px 48px",
            transition: "transform 85ms ease-out",
          }}
        >
          <ellipse
            cx="35"
            cy="48"
            rx="5.8"
            ry="9.5"
            fill="none"
            stroke="currentColor"
            strokeWidth={resolvedEyeStroke}
          />
          <ellipse
            cx="65"
            cy="48"
            rx="5.8"
            ry="9.5"
            fill="none"
            stroke="currentColor"
            strokeWidth={resolvedEyeStroke}
          />
        </g>
      </g>
    </svg>
  );
}
