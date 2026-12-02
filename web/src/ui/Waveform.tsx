// SPDX-License-Identifier: AGPL-3.0-only
// Live scrolling microphone waveform canvas for in-place composer dictation.
import { useEffect, useRef } from "react";
import type { MicLevelMonitor } from "./voice.ts";

const BAR_W = 3;
const BAR_GAP = 3;
const STEP = BAR_W + BAR_GAP;
const FRAME_MS = 33; // ~30 fps
const REDUCED_FRAME_MS = 600;

function drawRoundedBar(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, rad);
  } else {
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }
  ctx.fill();
}

export function WaveformCanvas({ monitor, active }: { monitor: MicLevelMonitor | null; active: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!active) return;
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let width = Math.max(80, wrap.clientWidth || 180);
    let height = Math.max(24, wrap.clientHeight || 32);
    let count = Math.max(12, Math.floor(width / STEP));
    let bars: number[] = new Array(count).fill(0.08);

    const seedFromHook = () => {
      const preset = (window as any).__shotWaveBars;
      if (Array.isArray(preset) && preset.length > 0) {
        bars = new Array(count).fill(0.08).map((_, idx) => {
          const v = Number(preset[idx % preset.length]);
          return Number.isFinite(v) ? Math.min(1, Math.max(0.05, v)) : 0.08;
        });
      }
    };
    seedFromHook();

    const resize = () => {
      const nextW = Math.max(80, wrap.clientWidth || 180);
      const nextH = Math.max(24, wrap.clientHeight || 32);
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      width = nextW;
      height = nextH;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const nextCount = Math.max(12, Math.floor(width / STEP));
      if (nextCount !== count) {
        const nextBars = new Array(nextCount).fill(0.08);
        const keep = Math.min(bars.length, nextCount);
        for (let i = 0; i < keep; i++) {
          nextBars[nextCount - 1 - i] = bars[bars.length - 1 - i];
        }
        bars = nextBars;
        count = nextCount;
        seedFromHook();
      }
    };

    const draw = () => {
      ctx.clearRect(0, 0, width, height);
      const totalW = count * STEP - BAR_GAP;
      const offsetX = Math.max(0, width - totalW);
      const maxBarH = Math.max(6, height - 4);
      const minBarH = 4;

      for (let i = 0; i < count; i++) {
        const lvl = bars[i] ?? 0.08;
        const h = minBarH + lvl * (maxBarH - minBarH);
        const x = offsetX + i * STEP;
        const y = (height - h) / 2;
        // Subtle gradient in strength so older left-edge bars gently soften into the right-to-left stream.
        const recency = count > 1 ? i / (count - 1) : 1;
        const alpha = 0.24 + recency * 0.30;
        ctx.fillStyle = `rgba(23, 24, 31, ${alpha.toFixed(3)})`;
        drawRoundedBar(ctx, x, y, BAR_W, h, BAR_W / 2);
      }
    };

    resize();
    draw();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
      resize();
      draw();
    }) : null;
    ro?.observe(wrap);

    let rafId = 0;
    let lastSample = 0;
    let cancelled = false;

    const tick = (ts: number) => {
      if (cancelled) return;
      const interval = reducedMotion ? REDUCED_FRAME_MS : FRAME_MS;
      if (ts - lastSample >= interval) {
        lastSample = ts;
        const preset = (window as any).__shotWaveBars;
        if (Array.isArray(preset) && preset.length > 0) {
          seedFromHook();
        } else {
          const level = monitor ? monitor.readLevel(Date.now()) : 0.14;
          if (reducedMotion) {
            // Static bar positions that gently breathe in height rather than scrolling.
            for (let i = 0; i < count; i++) {
              const shape = 0.35 + 0.65 * Math.abs(Math.sin(i * 0.45 + 0.7));
              bars[i] = Math.min(1, Math.max(0.08, level * shape));
            }
          } else {
            bars.shift();
            bars.push(Math.min(1, Math.max(0.06, level)));
          }
        }
        draw();
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [monitor, active]);

  return (
    <div ref={wrapRef} className="voice-wave-wrap" aria-hidden="true">
      <canvas ref={canvasRef} className="voice-wave-canvas" />
    </div>
  );
}
