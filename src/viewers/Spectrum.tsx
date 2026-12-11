import {useEffect, useRef} from 'react';
import {useTheme} from '@astryxdesign/core/theme';
import {engine} from './audio';
import {resolveTokens, withAlpha} from './colors';

const BARS = 48;

/** Widmo na żywo z tego samego sygnału, który słychać. Po pauzie słupki opadają do zera. */
export function Spectrum({isPlaying}: {isPlaying: boolean}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const {mode} = useTheme();

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const colors = resolveTokens(canvas, {bar: '--color-text-secondary', base: '--color-border-emphasized'});
    const levels = new Float32Array(BARS);
    let data: Uint8Array<ArrayBuffer> | null = null;
    let raf = 0;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
      if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const analyser = engine.getAnalyser();
      if (analyser && isPlaying) {
        data ??= new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(data);
        const bins = data.length;
        for (let i = 0; i < BARS; i++) {
          // skala logarytmiczna: więcej słupków dla niskich częstotliwości
          const a = Math.floor(Math.pow(bins, i / BARS));
          const b = Math.max(a + 1, Math.floor(Math.pow(bins, (i + 1) / BARS)));
          let peak = 0;
          for (let j = a; j < b && j < bins; j++) peak = Math.max(peak, data[j]);
          const target = peak / 255;
          levels[i] = reduceMotion ? target : Math.max(target, levels[i] * 0.86);
        }
      } else {
        for (let i = 0; i < BARS; i++) levels[i] = reduceMotion ? 0 : levels[i] * 0.86;
      }

      const gap = 3;
      const bw = (w - gap * (BARS - 1)) / BARS;
      ctx.fillStyle = colors.base;
      ctx.fillRect(0, h - 1, w, 1);
      for (let i = 0; i < BARS; i++) {
        if (levels[i] <= 0.01) continue;
        const x = i * (bw + gap);
        const bh = Math.max(1, levels[i] * (h - 2));
        ctx.fillStyle = withAlpha(colors.bar, 0.25 + levels[i] * 0.6);
        ctx.fillRect(x, h - bh, bw, bh);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, mode]);

  return <canvas ref={ref} style={{display: 'block', width: '100%', height: '100%'}} aria-hidden="true" />;
}
