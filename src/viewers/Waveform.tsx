import {useEffect, useRef, useState, type KeyboardEvent, type PointerEvent} from 'react';
import {useTheme} from '@astryxdesign/core/theme';
import {engine, type Peaks} from './audio';
import {resolveTokens, withAlpha} from './colors';
import {formatClock} from './format';

type Props = {
  peaks: Peaks | null;
  duration: number | null;
  isLoading: boolean;
  label: string;
  onSeek: (sec: number) => void;
};

const TOKENS = {
  played: '--color-icon-orange',
  rest: '--color-text-secondary',
  axis: '--color-border-emphasized',
  hover: '--color-text-primary',
  skeleton: '--color-skeleton',
};

/**
 * Kształt fali z zaznaczonym odtworzonym fragmentem. Kliknięcie lub przeciągnięcie
 * przewija, strzałki przesuwają o 1 s, Home i End skaczą na początek i koniec.
 */
export function Waveform({peaks, duration, isLoading, label, onSeek}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hoverX = useRef<number | null>(null);
  const dragging = useRef(false);
  const {mode} = useTheme();
  const [now, setNow] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = resolveTokens(canvas, TOKENS);
    let raf = 0;
    let shimmer = 0;
    let lastNow = -1;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const mid = h / 2;

      ctx.fillStyle = colors.axis;
      ctx.fillRect(0, Math.round(mid), w, 1);

      const dur = duration ?? peaks?.duration ?? 0;
      const t = engine.el.currentTime || 0;
      const progress = dur > 0 ? Math.min(1, t / dur) : 0;
      const playX = progress * w;

      if (peaks) {
        const bar = 2;
        const gap = 1;
        const count = Math.max(1, Math.floor(w / (bar + gap)));
        const n = peaks.max.length;
        let norm = 0;
        for (let i = 0; i < n; i++) norm = Math.max(norm, peaks.max[i], -peaks.min[i]);
        const scale = norm > 0 ? (mid - 4) / norm : 0;
        for (let i = 0; i < count; i++) {
          const a = Math.floor((i / count) * n);
          const b = Math.max(a + 1, Math.floor(((i + 1) / count) * n));
          let hi = 0;
          let lo = 0;
          for (let j = a; j < b; j++) {
            if (peaks.max[j] > hi) hi = peaks.max[j];
            if (peaks.min[j] < lo) lo = peaks.min[j];
          }
          const x = i * (bar + gap);
          const top = mid - Math.max(1, hi * scale);
          const bottom = mid - Math.min(-1, lo * scale);
          ctx.fillStyle = x + bar <= playX ? colors.played : withAlpha(colors.rest, 0.55);
          ctx.fillRect(x, top, bar, bottom - top);
        }
      } else if (isLoading) {
        // spokojny placeholder w kształcie fali
        shimmer += 0.04;
        ctx.fillStyle = colors.skeleton;
        for (let x = 0; x < w; x += 3) {
          const amp = (Math.sin(x * 0.045 + shimmer) * 0.5 + 0.5) * (mid * 0.35) + 2;
          ctx.fillRect(x, mid - amp, 2, amp * 2);
        }
      }

      if (dur > 0) {
        ctx.fillStyle = colors.played;
        ctx.fillRect(Math.round(playX) - 1, 0, 2, h);
      }
      if (hoverX.current != null && peaks) {
        ctx.fillStyle = withAlpha(colors.hover, 0.35);
        ctx.fillRect(Math.round(hoverX.current), 0, 1, h);
      }
      if (Math.abs(t - lastNow) > 0.05) {
        lastNow = t;
        setNow(t);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [peaks, duration, isLoading, mode]);

  const dur = duration ?? peaks?.duration ?? 0;

  const seekFromPointer = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    if (dur > 0) onSeek(ratio * dur);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const t = engine.el.currentTime;
    const map: Record<string, number> = {
      ArrowLeft: t - 1,
      ArrowRight: t + 1,
      PageDown: t - 5,
      PageUp: t + 5,
      Home: 0,
      End: dur,
    };
    if (e.key in map) {
      e.preventDefault();
      e.stopPropagation();
      onSeek(map[e.key]);
    }
  };

  return (
    <canvas
      ref={canvasRef}
      style={{display: 'block', width: '100%', height: '100%', cursor: 'pointer', touchAction: 'none'}}
      role="slider"
      tabIndex={dur > 0 ? 0 : -1}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.round(dur * 100) / 100}
      aria-valuenow={Math.round(now * 100) / 100}
      aria-valuetext={`${formatClock(now)} z ${formatClock(dur)}`}
      onKeyDown={onKeyDown}
      onPointerDown={e => {
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        seekFromPointer(e);
      }}
      onPointerMove={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        hoverX.current = e.clientX - rect.left;
        if (dragging.current) seekFromPointer(e);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      onPointerLeave={() => {
        hoverX.current = null;
      }}
    />
  );
}
