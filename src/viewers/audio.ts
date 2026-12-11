import {sniffSampleRate} from './sniff';

export type Peaks = {
  /** Pary min/max na kubełek, w zakresie -1..1, kanały zmiksowane. */
  min: Float32Array;
  max: Float32Array;
  duration: number;
  sampleRate: number;
  channels: number;
};

const BUCKETS = 1600;
const PEAK_CACHE_LIMIT = 80;

/**
 * Jedno wspólne źródło dźwięku dla całej aplikacji: element <audio> podpięty
 * do AudioContext, żeby wizualizacja widmowa czytała ten sam sygnał co głośniki.
 */
class AudioEngine {
  readonly el: HTMLAudioElement;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private peakCache = new Map<string, Promise<Peaks>>();

  constructor() {
    this.el = new Audio();
    this.el.preload = 'auto';
    this.el.crossOrigin = 'anonymous';
  }

  /** AudioContext powstaje dopiero po pierwszej interakcji, inaczej Chromium go wycisza. */
  private ensureGraph() {
    if (this.ctx) return;
    this.ctx = new AudioContext();
    const src = this.ctx.createMediaElementSource(this.el);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.72;
    src.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  /** Stops playback and lets go of the file (when the preview closes). */
  unload() {
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
  }

  async load(path: string, autoplay: boolean) {
    this.ensureGraph();
    if (this.ctx?.state === 'suspended') await this.ctx.resume();
    this.el.src = path;
    this.el.currentTime = 0;
    if (autoplay) {
      try {
        await this.el.play();
      } catch (err) {
        // Przerwane szybkim przełączaniem plików: to nie jest błąd.
        if ((err as DOMException)?.name !== 'AbortError') throw err;
      }
    }
  }

  async play() {
    this.ensureGraph();
    if (this.ctx?.state === 'suspended') await this.ctx.resume();
    if (this.el.ended) this.el.currentTime = 0;
    await this.el.play();
  }

  pause() {
    this.el.pause();
  }

  stop() {
    this.el.pause();
    this.el.currentTime = 0;
  }

  seek(sec: number) {
    if (!Number.isFinite(this.el.duration)) return;
    this.el.currentTime = Math.min(Math.max(0, sec), this.el.duration);
  }

  peaks(path: string): Promise<Peaks> {
    const hit = this.peakCache.get(path);
    if (hit) {
      // odświeża pozycję w LRU
      this.peakCache.delete(path);
      this.peakCache.set(path, hit);
      return hit;
    }
    const job = computePeaks(path);
    job.catch(() => this.peakCache.delete(path));
    this.peakCache.set(path, job);
    while (this.peakCache.size > PEAK_CACHE_LIMIT) {
      const oldest = this.peakCache.keys().next().value;
      if (oldest == null) break;
      this.peakCache.delete(oldest);
    }
    return job;
  }
}

let decodeCtx: OfflineAudioContext | null = null;

async function computePeaks(path: string): Promise<Peaks> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Nie można odczytać pliku (${res.status})`);
  const data = await res.arrayBuffer();
  const fileRate = sniffSampleRate(data.slice(0, 131072));
  decodeCtx ??= new OfflineAudioContext(1, 1, 44100);
  const buf = await decodeCtx.decodeAudioData(data);

  const len = buf.length;
  const buckets = Math.min(BUCKETS, Math.max(1, len));
  const min = new Float32Array(buckets);
  const max = new Float32Array(buckets);
  const chans = Array.from({length: buf.numberOfChannels}, (_, i) => buf.getChannelData(i));
  const per = len / buckets;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * per);
    const end = Math.max(start + 1, Math.floor((b + 1) * per));
    // dla bardzo długich plików próbkujemy co n-tą próbkę, wygląd się nie zmienia
    const step = Math.max(1, Math.floor((end - start) / 512));
    let lo = 1;
    let hi = -1;
    for (let i = start; i < end; i += step) {
      let v = 0;
      for (const ch of chans) v += ch[i];
      v /= chans.length;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo === 1 ? 0 : lo;
    max[b] = hi === -1 ? 0 : hi;
  }
  return {min, max, duration: buf.duration, sampleRate: fileRate ?? 0, channels: buf.numberOfChannels};
}

export const engine = new AudioEngine();
