/**
 * What is left of the transfers under way: how many files go each way, how many bytes are left
 * and roughly how long that takes at the speed of the last few seconds. Used by the transfers
 * bar and by the tray icon's tooltip; no DOM or Electron here.
 */

export interface TransferSample {
  id: number;
  kind: 'upload' | 'download';
  state: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  bytes: number;
  total: number;
}

export interface ProgressSummary {
  uploads: number;
  downloads: number;
  /** Bytes still to go; unknown sizes (Google exports) count as 0. */
  remaining: number;
  /** Bytes of the transfers under way, done so far and in all. */
  done: number;
  total: number;
  /** Null until there is enough to measure the speed. */
  secondsLeft: number | null;
  /** Bytes per second over the last few seconds, all transfers together; null as above. */
  speed: number | null;
}

/** Speed is measured over this long a window. */
const WINDOW_MS = 20_000;
/** No estimate before the speed was measured for this long. */
const MIN_SPAN_MS = 3_000;

export class ProgressTracker {
  private readonly active = new Map<number, TransferSample>();
  private readonly seen = new Map<number, number>();
  /** Finished transfers; the same final event may be passed in again. */
  private readonly finished = new Set<number>();
  private moved = 0;
  private samples: {at: number; moved: number}[] = [];

  update(t: TransferSample, now = Date.now()): void {
    if (this.finished.has(t.id)) return;
    const delta = t.bytes - (this.seen.get(t.id) ?? 0);
    if (delta > 0) this.moved += delta;
    if (t.state === 'queued' || t.state === 'running') {
      this.seen.set(t.id, Math.max(t.bytes, this.seen.get(t.id) ?? 0));
      this.active.set(t.id, t);
    } else {
      this.finished.add(t.id);
      this.seen.delete(t.id);
      this.active.delete(t.id);
    }
    if (this.active.size === 0) {
      this.samples = []; // the next batch is measured afresh
      return;
    }
    this.samples.push({at: now, moved: this.moved});
    while (this.samples.length > 2 && now - this.samples[1]!.at > WINDOW_MS) this.samples.shift();
  }

  summary(now = Date.now()): ProgressSummary {
    let uploads = 0;
    let downloads = 0;
    let done = 0;
    let total = 0;
    for (const t of this.active.values()) {
      if (t.kind === 'upload') uploads++;
      else downloads++;
      done += Math.min(t.bytes, t.total);
      total += t.total;
    }
    const remaining = Math.max(0, total - done);
    let secondsLeft: number | null = null;
    let speed: number | null = null;
    const first = this.samples[0];
    if (this.active.size > 0 && first) {
      // Measured up to now, so a stall makes the estimate grow instead of freezing.
      const span = now - first.at;
      const bytes = this.moved - first.moved;
      if (span >= MIN_SPAN_MS && bytes > 0) {
        speed = bytes / (span / 1000);
        secondsLeft = remaining / speed;
      }
    }
    return {uploads, downloads, remaining, done, total, secondsLeft, speed};
  }
}

function plural(n: number, one: string, few: string, many: string): string {
  if (n === 1) return `${n} ${one}`;
  const lastTwo = n % 100;
  const last = n % 10;
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return `${n} ${few}`;
  return `${n} ${many}`;
}

const fileCount = (n: number) => plural(n, 'plik', 'pliki', 'plików');

/** "ok. 3 min", "ok. 1 godz. 20 min", "mniej niż minuta". */
export function formatTimeLeft(seconds: number): string {
  if (seconds < 60) return 'mniej niż minuta';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `ok. ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `ok. ${hours} godz. ${rest} min` : `ok. ${hours} godz.`;
}

/** "Do wysłania: 5 plików · do pobrania: 2 pliki". */
export function formatCounts(s: Pick<ProgressSummary, 'uploads' | 'downloads'>): string {
  const parts: string[] = [];
  if (s.uploads) parts.push(`do wysłania: ${fileCount(s.uploads)}`);
  if (s.downloads) parts.push(`do pobrania: ${fileCount(s.downloads)}`);
  const text = parts.join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Zostało ok. 3 min" or "Liczę czas…" while the speed is not known yet. */
export function formatEstimate(s: Pick<ProgressSummary, 'secondsLeft'>): string {
  return s.secondsLeft === null ? 'liczę, ile to potrwa…' : `zostało ${formatTimeLeft(s.secondsLeft)}`;
}
